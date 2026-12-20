const { conversation } = require("./conversation");
const { Speech, noTranscript } = require("./speech");
const { readMessage, IncompleteResponseError } = require("./chat-stream");
const { instructions } = require("./realtime");
const { tool, validate, LocalCommands } = require("./commands");
const TaskRun = require("./task-run");
const { taskTags } = require("./action-memory");

const contextLimit = 18;
const recentMessages = 6;
const historyLimit = 16;
const targetChanged =
  /^Paused · The target changed(?: after a click)?\. Ask again\.$/;
const noVisibleEffect = /^Paused · That action had no visible effect\.$/;

function compactContext(messages, system, base, task) {
  messages.splice(
    0,
    messages.length,
    { ...system, content: base + "\n\n" + task.snapshot() },
    ...messages.slice(-recentMessages),
  );
}

// This check only adds a hint to the displayed answer. Some gateways leave
// a closing tool tag and an extra brace after the JSON. Never dispatch it.
function desktopAsText(content) {
  const text = content.trim();
  if (!text.startsWith("{") && !text.startsWith("<tool_call>")) return false;
  try {
    const plan = JSON.parse(
      text.replace(/^<tool_call>/, "").replace(/}}?\s*<\/tool_call>$/, "}"),
    );
    if (Object.keys(plan).length !== 1) return false;
    validate(plan.steps);
    return true;
  } catch {
    return false;
  }
}

// A rejected request can quote the Authorization header, for example when the
// key contains a line break. Match only known causes. Never show the raw error.
function requestFailure(error) {
  if (error?.name === "TimeoutError") return "{provider} timed out. Try again.";
  if (error instanceof IncompleteResponseError)
    return "The response from {provider} ended early. Check your connection.";
  switch (error?.cause?.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Could not resolve {provider}. Check your network and DNS.";
    case "ECONNREFUSED":
      return "The {provider} connection was refused. Check your network or proxy settings.";
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ENETDOWN":
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Could not reach {provider}. Check your network or proxy settings.";
    case "CERT_NOT_YET_VALID":
    case "CERT_HAS_EXPIRED":
    case "CERT_REVOKED":
    case "CERT_UNTRUSTED":
    case "CERT_REJECTED":
    case "CERT_SIGNATURE_FAILURE":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "Could not verify the {provider} server certificate. Check your device clock or contact your network administrator.";
    default:
      return "{provider} request failed. Check your network and API key.";
  }
}

class ChatCompletions {
  constructor(key, callbacks, request = fetch) {
    Object.assign(this, callbacks);
    this.shortcuts ??= new LocalCommands();
    this.key = key;
    this.request = request;
    this.history = [];
    this.rate = this.constructor.rate;
    this.speech = new Speech(
      () => {
        this.interrupt();
        this.status("Listening…");
      },
      (audio, pending) => this.ask(null, audio, pending),
      this.prepare,
      this.rate,
    );
  }
  audio(data) {
    if (this.closed) return;
    this.speech.push(data);
  }
  async ask(text, audio, pending) {
    if (this.closed) return;
    this.turn?.abort();
    const { label } = this.constructor;
    const endpoint = this.constructor.endpoint ?? this.endpoint;
    const turn = pending?.controller ?? new AbortController();
    this.turn = turn;
    try {
      if (audio && this.speech.recognize) {
        this.arm();
        this.status("Transcribing locally…");
        text = await this.speech.transcript(audio, turn.signal, pending);
        if (turn.signal.aborted) return;
        if (!text) return noTranscript(this);
        this.partial?.(text);
        const workflow = this.workflow?.(text);
        if (workflow) {
          const result = await workflow;
          if (!turn.signal.aborted) this.done(result);
          return;
        }
        const step = this.shortcuts.match(text, this.language);
        const numbered = this.numbers?.(text);
        if (numbered) {
          const result = await numbered;
          if (!turn.signal.aborted) this.done(result);
          return;
        }
        if (step) {
          const result = await this.act(validate([step]), true);
          if (turn.signal.aborted) return;
          this.shortcuts.completed(step);
          this.done(result || "Done · " + text);
          return;
        }
        if (this.point && (await this.point(text))) {
          if (!turn.signal.aborted) this.done("Marked");
          return;
        }
        if (turn.signal.aborted) return;
        audio = null;
      }
      const dialogue =
        !audio && conversation(text, this.history, this.preferences);
      const memoryApp = () =>
        (typeof this.activeApp === "function" ? this.activeApp() : "") || "";
      const initialApp = dialogue ? "" : memoryApp();
      const tags = dialogue ? [] : taskTags(text || "");
      const memoryHint =
        !dialogue && this.memory
          ? this.memory.hint(initialApp, text || "")
          : "";
      const messages = dialogue || [
        {
          role: "system",
          content:
            instructions +
            (memoryHint ? "\n\n" + memoryHint : "") +
            "\n" +
            this.preferences,
        },
        ...this.history,
      ];
      let currentApp = initialApp;
      let noEffectLast = false;
      let effectiveBatches = 0;
      const effectiveSteps = [];
      const prompt = audio
        ? {
            type: "input_audio",
            input_audio: { format: "wav", data: audio.split(",")[1] },
          }
        : { type: "text", text };
      const seen = new Set();
      const prior = this.history.at(-2);
      const resume =
        !dialogue &&
        prior?.role === "user" &&
        typeof prior.content === "string" &&
        this.history.at(-1)?.content?.includes("task checkpoint");
      const task = dialogue
        ? null
        : new TaskRun(
            resume
              ? prior.content + "\nContinue: " + (text || "")
              : text || "Continue the previous request",
          );
      const system = dialogue ? null : messages[0];
      const baseSystem = system?.content;
      let cachedFrame = null,
        cachedHint = null;
      for (let i = 0; i < TaskRun.defaults.maxRounds; i++) {
        if (task?.expired())
          return this.pauseTask(
            text,
            task,
            task.round >= task.maxRounds
              ? "round budget reached"
              : "time budget reached",
          );
        task?.begin();
        this.arm();
        let url, hint;
        if (!dialogue) {
          this.status("Looking…");
          url = cachedFrame || (await this.frame());
          hint =
            cachedFrame && url === cachedFrame
              ? cachedHint
              : this.observe && (await this.observe(url));
          cachedFrame = cachedHint = null;
          if (turn.signal.aborted) return;
          const content = [
            i
              ? { type: "text", text: "Updated screen after your actions." }
              : prompt,
            ...(hint ? [{ type: "text", text: hint }] : []),
            { type: "image_url", image_url: { url } },
          ];
          messages.push({ role: "user", content });
        }
        this.status("Thinking…");
        const requestSignal = AbortSignal.any([
          turn.signal,
          AbortSignal.timeout(90000),
        ]);
        const res = await this.request(endpoint, {
          method: "POST",
          redirect: "error",
          signal: requestSignal,
          headers: {
            ...(this.key ? { Authorization: "Bearer " + this.key } : {}),
            "Content-Type": "application/json",
            ...this.constructor.headers,
          },
          body: JSON.stringify(this.payload(messages, dialogue)),
        }).catch((e) => {
          throw Error(this.failure(e));
        });
        if (!res.ok)
          throw Error(
            {
              401: "Check your " + label + " API key.",
              402: label + " needs more credits.",
              429: label + " rate limit reached. Try again shortly.",
            }[res.status] ||
              label + " returned " + res.status + ". Check model availability.",
          );
        const message = await this.read(
          res,
          requestSignal,
          (partial) => {
            if (!turn.signal.aborted) this.status(partial);
          },
          label,
        );
        if (turn.signal.aborted) return;
        if (!message) throw Error("No response from " + label + ".");
        if (!message.tool_calls?.length) {
          if (typeof message.content !== "string" || !message.content.trim())
            throw Error("No answer from this model.");
          if (
            !dialogue &&
            task &&
            task.actions > 0 &&
            !noEffectLast &&
            effectiveBatches >= 2 &&
            effectiveSteps.length >= 2
          )
            this.memory?.recordSequence(
              currentApp || memoryApp(),
              tags,
              effectiveSteps.slice(-6),
            );
          const summary =
            task && (task.actions > 0 || task.totalInterruptions > 0)
              ? task.brief()
              : "";
          this.history = [
            ...this.history,
            { role: "user", content: text || "Previous spoken request" },
            {
              role: "assistant",
              content: summary
                ? message.content + "\n\n[Task context: " + summary + "]"
                : message.content,
            },
          ].slice(-historyLimit);
          let answer = message.content;
          if (!dialogue && desktopAsText(answer)) {
            const hint =
              "These steps came back as text and didn’t run. Choose a model that supports native tool calls.";
            answer += "\n\n" + (this.tr?.(hint) ?? hint);
          }
          this.done(answer);
          return;
        }
        if (
          dialogue ||
          message.tool_calls.length !== 1 ||
          !message.tool_calls[0]?.id ||
          message.tool_calls[0].function?.name !== tool.name
        )
          throw Error("Unsupported tool request.");
        const call = message.tool_calls[0];
        if (typeof call.id !== "string" || seen.has(call.id))
          throw Error("Paused · Duplicate tool request.");
        let parsed;
        try {
          parsed = JSON.parse(call.function.arguments);
        } catch {
          throw Error("Invalid tool arguments from " + label + ".");
        }
        let checked;
        try {
          checked = validate(parsed?.steps);
        } catch (e) {
          this.memory?.recordAvoid(
            memoryApp() || currentApp,
            tags,
            parsed?.steps,
            e.message,
          );
          if (!task || task.rejections >= task.maxRejections) throw e;
          task.rejected(e.message);
          messages.at(-1).content.splice(1);
          messages.push(message, {
            role: "tool",
            tool_call_id: call.id,
            content:
              "Rejected before running any step: " +
              e.message +
              ". No input was sent. Inspect the attached current screen and return a corrected desktop call for the same user request, or explain why it cannot be done.",
          });
          cachedFrame = url;
          cachedHint = hint;
          if (messages.length > contextLimit)
            compactContext(messages, system, baseSystem, task);
          continue;
        }
        if (task.isRepeat(checked) && !task.mayRepeat(checked)) {
          const blocked = TaskRun.describe(checked);
          if (task.stalls >= task.maxRejections)
            return this.pauseTask(
              text,
              task,
              blocked
                ? "repeated-input guard: " + blocked
                : "repeated-input guard",
            );
          task.stalled(
            `Repeated input (${blocked}) already ran. Nothing was sent by the guard.`,
          );
          messages.at(-1).content.splice(1);
          const hasClick = checked.some((step) =>
            step.action.includes("click"),
          );
          const alternative = hasClick
            ? ' Do not click near that coordinate again. If submitting a chat message or form, check whether it was already sent before trying press("enter"), or stop and ask the user.'
            : "";
          messages.push(message, {
            role: "tool",
            tool_call_id: call.id,
            content:
              `That exact input (${blocked}) already ran. Nothing was sent. Opensky never repeats a click or keystroke automatically. Inspect the fresh screen and choose a different next step, or finish only if the goal is visibly complete.` +
              alternative,
          });
          if (messages.length > contextLimit)
            compactContext(messages, system, baseSystem, task);
          continue;
        }
        seen.add(call.id);
        currentApp = memoryApp() || currentApp;
        let result;
        try {
          result = await this.act(checked);
        } catch (e) {
          if (turn.signal.aborted) return;
          if (!task || e?.reason === "user") throw e;
          if (noVisibleEffect.test(e?.message)) {
            noEffectLast = true;
            this.memory?.recordAvoid(
              currentApp,
              tags,
              checked,
              "no visible effect",
            );
            const blocked = TaskRun.describe(checked);
            if (task.stalls >= task.maxRejections)
              return this.pauseTask(
                text,
                task,
                blocked ? "no visible effect: " + blocked : "no visible effect",
              );
            task.stalled(
              `Blocked repeat (${blocked}) because the same action had no visible effect earlier.`,
            );
            messages.at(-1).content.splice(1);
            messages.push(message, {
              role: "tool",
              tool_call_id: call.id,
              content: `Blocked (${blocked}): the same action had no visible effect earlier. No input was sent. Inspect the attached fresh screen and choose a different step or tool, or stop and explain what is blocking progress.`,
            });
            if (messages.length > contextLimit)
              compactContext(messages, system, baseSystem, task);
            continue;
          }
          if (!targetChanged.test(e?.message)) throw e;
          noEffectLast = true;
          this.memory?.recordAvoid(
            currentApp,
            tags,
            checked,
            e?.detail ? `target changed [${e.detail}]` : "target changed",
          );
          const detail = e?.detail ? ` [${e.detail}]` : "";
          const note = e.message + detail;
          task.interrupted(checked, note);
          if (task.interruptions >= task.maxInterruptions)
            return this.pauseTask(
              text,
              task,
              e?.detail
                ? `target kept changing (${e.detail})`
                : "target kept changing",
            );
          messages.at(-1).content.splice(1);
          messages.push(message, {
            role: "tool",
            tool_call_id: call.id,
            content:
              "Opensky stopped this batch because the target changed: " +
              note +
              " Some earlier steps may already have run; remaining steps were skipped. Do not repeat any input that may have run. Inspect the attached fresh screen and choose the next safe step, or explain what the user must do.",
          });
          if (messages.length > contextLimit)
            compactContext(messages, system, baseSystem, task);
          continue;
        }
        if (turn.signal.aborted) return;
        const postApp = memoryApp() || currentApp;
        const stepApp = checked.every(
          (s) => s.action === "open" || s.action === "open_file",
        )
          ? postApp
          : currentApp || postApp;
        currentApp = postApp;
        if (/^No visible change\b/i.test(result || "")) {
          noEffectLast = true;
          this.memory?.recordAvoid(stepApp, tags, checked, "no visible change");
        } else {
          noEffectLast = false;
          effectiveBatches++;
          this.memory?.recordEffective(stepApp, tags, checked);
          effectiveSteps.push(...checked);
        }
        task.ran(checked, result || "");
        messages.at(-1).content.splice(1);
        messages.push(message, {
          role: "tool",
          tool_call_id: call.id,
          content: result || "Executed",
        });
        if (messages.length > contextLimit)
          compactContext(messages, system, baseSystem, task);
      }
      if (task) return this.pauseTask(text, task);
      throw Error("Paused after 48 steps.");
    } catch (e) {
      if (turn.signal.aborted) return;
      this.fail(
        e?.name === "TimeoutError" || e instanceof IncompleteResponseError
          ? this.failure(e)
          : e.message,
      );
    }
  }
  pauseTask(text, task, reason) {
    const note = task.checkpoint(reason);
    this.history = [
      ...this.history,
      { role: "user", content: text || "Previous spoken request" },
      { role: "assistant", content: note },
    ].slice(-historyLimit);
    this.done(note);
  }
  // Services with another request format replace these two.
  payload(messages, dialogue) {
    const { name, description, parameters } = tool;
    return {
      model: this.model,
      ...(this.constructor.stream ? { stream: true } : {}),
      messages,
      tools: dialogue
        ? undefined
        : [{ type: "function", function: { name, description, parameters } }],
      ...this.options?.(),
    };
  }
  read(...args) {
    return readMessage(...args);
  }
  failure(error) {
    const text = requestFailure(error);
    const values = { provider: this.constructor.label };
    return (
      this.tr?.(text, values) ?? text.replace("{provider}", values.provider)
    );
  }
  interrupt() {
    this.turn?.abort();
    this.speech.reset();
    this.cancel();
  }
  close() {
    this.closed = true;
    this.turn?.abort();
    this.speech.reset();
    this.history = [];
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = ChatCompletions;
