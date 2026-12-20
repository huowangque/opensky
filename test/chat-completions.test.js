const test = require("node:test");
const assert = require("node:assert/strict");
const { CustomGateway } = require("../app/vercel");
const { translate } = require("../app/i18n");

function makeClient(request, errors) {
  return new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "vision/model",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      done: assert.fail,
      error: (message) => errors.push(message),
    },
    request,
  );
}

test("null or non-JSON gateway responses report clean provider errors", async () => {
  const errors = [];
  await makeClient(
    async () => new Response("null", { status: 200 }),
    errors,
  ).ask("What is on screen?");
  await makeClient(
    async () => new Response("<html>proxy error</html>", { status: 200 }),
    errors,
  ).ask("What is on screen?");
  assert.equal(errors[0], "No response from Custom gateway.");
  assert.equal(errors[1], "Invalid response from Custom gateway.");
});

test("truncated JSON text never reaches the final answer or history", async () => {
  const errors = [],
    answers = [];
  const client = makeClient(
    async () =>
      Response.json({
        choices: [{ finish_reason: "length", message: { content: "Cut off" } }],
      }),
    errors,
  );
  client.done = (text) => answers.push(text);
  await client.ask("Summarize this page");
  assert.deepEqual(answers, []);
  assert.deepEqual(client.history, []);
  assert.deepEqual(errors, ["The model sent an invalid response."]);
});

function toolResponse(args, finish_reason, id = "call-1") {
  return Response.json({
    choices: [
      {
        finish_reason,
        message: {
          role: "assistant",
          tool_calls: [
            {
              id,
              type: "function",
              function: { name: "desktop", arguments: args },
            },
          ],
        },
      },
    ],
  });
}

test("malformed tool call arguments report clean errors instead of raw TypeError or SyntaxError", async () => {
  const errors = [];
  await makeClient(async () => toolResponse("{truncated"), errors).ask(
    "Scroll down",
  );
  await makeClient(async () => toolResponse("null"), errors).ask("Scroll down");
  assert.equal(errors[0], "Invalid tool arguments from Custom gateway.");
  assert.match(errors[1], /Expected 1–8 actions/);
});

test("a rejected tool batch returns a local reason and reuses its frame for correction", async () => {
  const requests = [],
    actions = [],
    answers = [],
    errors = [];
  let frames = 0;
  const client = makeClient(async (_, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "press", text: "shift" }] }),
        "tool_calls",
        "bad-1",
      );
    if (requests.length === 2)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "scroll", dy: 240 }] }),
        "tool_calls",
        "good-1",
      );
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "Reached it." } }],
    });
  }, errors);
  client.frame = async () => "data:image/jpeg;base64,FRAME" + ++frames;
  client.act = async (steps) => {
    actions.push(steps);
    return "The page moved";
  };
  client.done = (answer) => answers.push(answer);
  await client.ask("Scroll to the right section");
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["Reached it."]);
  assert.deepEqual(actions, [[{ action: "scroll", dy: 240 }]]);
  assert.equal(frames, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].messages.at(-2).role, "tool");
  assert.match(
    requests[1].messages.at(-2).content,
    /Rejected before running any step: Unsupported shortcut\. No input was sent\./,
  );
  assert.equal(requests[2].messages.at(-2).content, "The page moved");
  assert(!requests[2].messages[0].content.includes("Local task ledger"));
});

test("an already executed click is never repeated and the model gets a fresh context", async () => {
  const requests = [],
    actions = [],
    errors = [];
  let frames = 0;
  const client = makeClient(async (_, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "click", x: 100, y: 200 }] }),
        "tool_calls",
        "click-1",
      );
    if (requests.length === 2)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "click", x: 110, y: 205 }] }),
        "tool_calls",
        "click-2",
      );
    if (requests.length === 3)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "scroll", dy: 300 }] }),
        "tool_calls",
        "scroll-1",
      );
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "Finished." } }],
    });
  }, errors);
  client.frame = async () => "data:image/jpeg;base64,FRAME" + ++frames;
  client.act = async (steps) => actions.push(steps);
  client.done = assert.ok;
  await client.ask("Move through the steps");
  assert.deepEqual(errors, []);
  assert.deepEqual(actions, [
    [{ action: "click", x: 100, y: 200 }],
    [{ action: "scroll", dy: 300 }],
  ]);
  assert.equal(frames, 4);
  assert.match(
    requests[2].messages.at(-2).content,
    /click@110,205.*already ran\. Nothing was sent\./,
  );
  assert.match(requests[2].messages.at(-2).content, /press\("enter"\)/);
  assert.match(
    requests[2].messages.at(-1).content.at(-1).image_url.url,
    /FRAME3$/,
  );
  assert.match(JSON.stringify(requests[3].messages), /never repeats a click/);
});

test("repeated-input checkpoint names the blocked redacted step", async () => {
  const errors = [],
    answers = [];
  let requests = 0;
  const client = makeClient(async () => {
    requests++;
    return toolResponse(
      JSON.stringify({
        steps: [{ action: "type", text: "private-repeat-value" }],
      }),
      "tool_calls",
      "type-" + requests,
    );
  }, errors);
  client.act = async () => "Done";
  client.done = (answer) => answers.push(answer);
  await client.ask("Fill the field");
  assert.deepEqual(errors, []);
  assert.equal(requests, 4);
  assert.equal(answers.length, 1);
  assert.match(
    answers[0],
    /Paused after 4 rounds and 1 actions \(repeated-input guard: type\(20 chars\)\)/,
  );
  assert(!answers[0].includes("private-repeat-value"));
});

test("a changed-target pause returns to the model with a fresh screen and no automatic replay", async () => {
  const requests = [],
    errors = [];
  const actions = [];
  let frames = 0;
  const client = makeClient(async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "click", x: 100, y: 200 }] }),
        "tool_calls",
        "first-click",
      );
    if (requests.length === 2)
      return toolResponse(
        JSON.stringify({ steps: [{ action: "press", text: "tab" }] }),
        "tool_calls",
        "different-action",
      );
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "Replanned." } }],
    });
  }, errors);
  client.frame = async () => "data:image/jpeg;base64,FRAME" + ++frames;
  client.act = async (steps) => {
    actions.push(steps);
    if (actions.length === 1)
      throw Error("Paused · The target changed. Ask again.");
  };
  client.done = () => {};
  await client.ask("Finish the form");
  assert.deepEqual(errors, []);
  assert.deepEqual(actions, [
    [{ action: "click", x: 100, y: 200 }],
    [{ action: "press", text: "tab" }],
  ]);
  assert.equal(frames, 3);
  const tool = requests[1].messages.at(-2);
  assert.equal(tool.role, "tool");
  assert.match(tool.content, /target changed/i);
  assert.match(tool.content, /may already have run/i);
  assert.match(tool.content, /Do not repeat/i);
  assert.match(
    requests[1].messages.at(-1).content.at(-1).image_url.url,
    /FRAME2$/,
  );
});

test("target interruptions are bounded and end with a resumable checkpoint", async () => {
  const errors = [],
    answers = [];
  let requests = 0,
    actions = 0;
  const client = makeClient(async () => {
    requests++;
    return toolResponse(
      JSON.stringify({
        steps: [{ action: "click", x: 100 + requests * 50, y: 200 }],
      }),
      "tool_calls",
      "unstable-" + requests,
    );
  }, errors);
  client.act = async () => {
    actions++;
    throw Object.assign(Error("Paused · The target changed. Ask again."), {
      detail: "paint-pixel-mismatch",
    });
  };
  client.done = (answer) => answers.push(answer);
  await client.ask("Finish the form");
  assert.deepEqual(errors, []);
  assert.equal(requests, 3);
  assert.equal(actions, 3);
  assert.equal(answers.length, 1);
  assert.match(answers[0], /Paused after 3 rounds and 0 actions/);
  assert.match(answers[0], /target kept changing \(paint-pixel-mismatch\)/);
});

test("a real user takeover still stops the task instead of replanning", async () => {
  const errors = [];
  let actions = 0;
  const client = makeClient(
    async () =>
      toolResponse(
        JSON.stringify({ steps: [{ action: "click", x: 100, y: 200 }] }),
        "tool_calls",
        "click-1",
      ),
    errors,
  );
  client.act = async () => {
    actions++;
    throw Object.assign(Error("Paused · The target changed. Ask again."), {
      reason: "user",
    });
  };
  await client.ask("Finish the form");
  assert.equal(actions, 1);
  assert.deepEqual(errors, ["Paused · The target changed. Ask again."]);
});

test("long tool tasks compact old exchanges and keep only a bounded progress note", async () => {
  const requests = [],
    errors = [];
  let actions = 0,
    frames = 0;
  const client = makeClient(async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length <= 24)
      return toolResponse(
        JSON.stringify({
          steps: [{ action: "type", text: "private-value-" + requests.length }],
        }),
        "tool_calls",
        "type-" + requests.length,
      );
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "All done." } }],
    });
  }, errors);
  client.frame = async () => "data:image/jpeg;base64,FRAME" + ++frames;
  client.act = async () => {
    actions++;
    return "Feedback " + actions;
  };
  client.done = () => {};
  await client.ask("Complete the long form");
  assert.deepEqual(errors, []);
  assert.equal(actions, 24);
  assert.equal(frames, 25);
  assert(requests.every((body) => body.messages.length <= 18));
  const last = JSON.stringify(requests.at(-1).messages);
  assert(!last.includes("private-value-1"));
  assert(!last.includes("FRAME1"));
  assert.match(requests.at(-1).messages[0].content, /Local task ledger/);
  assert.match(
    requests.at(-1).messages[0].content,
    /Round 22\/48; actions sent: 22/,
  );
  assert.match(JSON.stringify(requests.at(-1).messages), /Feedback 24/);
});

test("a long task pauses with a resumable checkpoint instead of failing at twenty rounds", async () => {
  const errors = [],
    answers = [];
  let requests = 0,
    actions = 0;
  const client = makeClient(async () => {
    requests++;
    return toolResponse(
      JSON.stringify({ steps: [{ action: "scroll", dy: 300 }] }),
      "tool_calls",
      "scroll-" + requests,
    );
  }, errors);
  client.act = async () => actions++;
  client.done = (answer) => answers.push(answer);
  await client.ask("Keep going through every item");
  assert.deepEqual(errors, []);
  assert.equal(requests, 48);
  assert.equal(actions, 48);
  assert.equal(answers.length, 1);
  assert.match(answers[0], /Paused after 48 rounds and 48 actions/);
  assert.match(answers[0], /Reply "continue" to resume/);
  assert.match(client.history.at(-1).content, /Paused after 48 rounds/);
});

test("a truncated JSON tool reply cannot dispatch actions or capture a follow-up frame", async () => {
  const errors = [],
    actions = [];
  let frames = 0;
  const args = JSON.stringify({ steps: [{ action: "scroll", dy: 90 }] });
  const client = makeClient(async () => toolResponse(args, "length"), errors);
  client.frame = async () => "screen-" + ++frames;
  client.act = async (steps) => actions.push(steps);
  await client.ask("Show more of this article");
  assert.deepEqual(actions, []);
  assert.equal(frames, 1);
  assert.deepEqual(errors, ["The model sent an invalid response."]);
});

test("closed ChatCompletions client ignores late ask() and duplicate fail()", async () => {
  let requests = 0;
  const errors = [];
  const client = makeClient(async () => {
    requests++;
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  }, errors);
  client.close();
  client.fail("late error");
  await client.ask("Hello");
  assert.equal(requests, 0);
  assert.deepEqual(errors, []);
});

test("closed ChatCompletions client ignores late audio() frames", async () => {
  let cancels = 0,
    prepares = 0,
    requests = 0;
  const statuses = [];
  const client = makeClient(async () => {
    requests++;
    return Response.json({ text: "late" });
  }, []);
  client.cancel = () => cancels++;
  client.status = (text) => statuses.push(text);
  client.prepare = () => prepares++;
  client.close();
  const loud = Buffer.alloc(640);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(12000, i);
  const quiet = Buffer.alloc(640);
  for (let i = 0; i < 4; i++) client.audio(loud);
  for (let i = 0; i < 6; i++) client.audio(quiet);
  assert.equal(cancels, 0);
  assert.deepEqual(statuses, []);
  assert.equal(prepares, 0);
  assert.equal(requests, 0);
});

const steps = '{"steps":[{"action":"click","x":125,"y":250}]}';

test("a desktop call written as text gets a local hint and never acts", async () => {
  for (const content of [
    steps,
    steps + "}\n</tool_call>",
    "<tool_call>" + steps + "</tool_call>",
  ]) {
    const errors = [],
      answers = [];
    let actions = 0,
      frames = 0;
    const client = makeClient(
      async () => Response.json({ choices: [{ message: { content } }] }),
      errors,
    );
    client.frame = async () => "image-" + ++frames;
    client.act = () => actions++;
    client.done = (answer) => answers.push(answer);
    await client.ask("Click the sample button");
    assert.equal(actions, 0);
    assert.equal(frames, 1);
    assert.deepEqual(errors, []);
    assert.equal(answers.length, 1);
    assert.ok(answers[0].startsWith(content + "\n\n"));
    assert.match(answers[0], /native tool calls/);
    assert.equal(client.history.at(-1).content, content);
  }
});

test("only a standalone desktop plan on a tool-enabled turn gets the hint", async () => {
  const errors = [],
    answers = [];
  let content;
  const client = makeClient(
    async () => Response.json({ choices: [{ message: { content } }] }),
    errors,
  );
  client.done = (answer) => answers.push(answer);
  client.tr = (text) => translate("zh-Hans", text);
  for (content of [
    "For example, " + steps,
    "```json\n" + steps + "\n```",
    '{"steps":[{"action":"mix"}]}',
    '{"steps":[{"action":"click"}],"description":"example"}',
    '{"steps":[',
  ]) {
    await client.ask("Explain this snippet");
    assert.equal(answers.at(-1), content);
  }
  content = steps;
  await client.ask("What did I just ask?");
  assert.equal(answers.at(-1), content);
  await client.ask("Click the sample button");
  assert.match(answers.at(-1), /工具调用/);
  assert.deepEqual(errors, []);
});

test("request failures use fixed messages without the key or upstream text", async () => {
  const { OpenRouter } = require("../app/openrouter");
  const { Vercel } = require("../app/vercel");
  const { DeepSeek } = require("../app/deepseek");
  const options = (errors, tr) => ({
    model: "vision/model",
    preferences: "",
    tr,
    arm() {},
    cancel() {},
    status() {},
    frame: async () => "data:image/jpeg;base64,AA==",
    act: assert.fail,
    done: assert.fail,
    error: (message) => errors.push(message),
  });

  // The real fetch rejects this header before connecting and quotes it.
  const key = "sk-or-v1-sample\nsecret";
  const errors = [];
  await new OpenRouter(key, options(errors)).ask("What is on screen?");
  assert.deepEqual(errors, [
    "OpenRouter request failed. Check your network and API key.",
  ]);

  const failed = (code) =>
    Object.assign(TypeError("fetch failed"), {
      cause: Object.assign(Error("connect " + code + " " + key), { code }),
    });
  for (const [Client, label] of [
    [Vercel, "Vercel AI Gateway"],
    [DeepSeek, "DeepSeek"],
  ]) {
    for (const [error, message] of [
      [
        failed("ENOTFOUND"),
        "Could not resolve {provider}. Check your network and DNS.",
      ],
      [
        failed("ECONNREFUSED"),
        "The {provider} connection was refused. Check your network or proxy settings.",
      ],
      [
        failed("UND_ERR_CONNECT_TIMEOUT"),
        "Could not reach {provider}. Check your network or proxy settings.",
      ],
      [
        failed("CERT_HAS_EXPIRED"),
        "Could not verify the {provider} server certificate. Check your device clock or contact your network administrator.",
      ],
      [
        failed("UNKNOWN"),
        "{provider} request failed. Check your network and API key.",
      ],
      [
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
        "{provider} timed out. Try again.",
      ],
    ]) {
      for (const locale of ["en", "ko", "zh-Hans"]) {
        const tr = (text, values) => translate(locale, text, values);
        const errors = [];
        await new Client("sample", options(errors, tr), async () =>
          Promise.reject(error),
        ).ask("What is on screen?");
        const expected = translate(locale, message, { provider: label });
        assert.deepEqual(errors, [expected]);
        assert.ok(expected.includes(label));
        if (locale !== "en") assert.notEqual(expected, message);
      }
    }
  }
});

test("an interrupted gateway stream reports an incomplete reply and discards the draft", async () => {
  const message =
    "The response from {provider} ended early. Check your connection.";
  const values = { provider: "Custom gateway" };
  for (const abrupt of [true, false]) {
    for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
      const errors = [];
      let stream, preview;
      const body = new ReadableStream({
        start(controller) {
          stream = controller;
        },
      });
      const response = new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
      const client = makeClient(async () => response, errors);
      client.tr = (text, data) => translate(locale, text, data);
      client.status = (text) => (preview = text);
      const turn = client.ask("Describe this page");
      stream.enqueue(
        Buffer.from('data: {"choices":[{"delta":{"content":"Draft"}}]}\n\n'),
      );
      await new Promise(setImmediate);
      assert.equal(preview, "Draft");
      if (abrupt) stream.error(new TypeError("terminated"));
      else stream.close();
      await turn;

      const expected = translate(locale, message, values);
      assert.deepEqual(errors, [expected]);
      assert.ok(expected.includes(values.provider));
      if (locale !== "en")
        assert.notEqual(expected, translate("en", message, values));
      assert.equal(response.body.locked, false);
      assert.deepEqual(client.history, []);
    }
  }
});

test("a stream that outlasts the request deadline reports a timeout", async () => {
  const errors = [];
  const client = makeClient(async () => {
    // The 90-second request signal aborts the body read with this reason.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": waiting\n\n"));
      },
      pull(controller) {
        controller.error(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          ),
        );
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }, errors);
  client.tr = (text, values) => translate("zh-Hans", text, values);
  await client.ask("What is on screen?");
  assert.deepEqual(errors, ["Custom gateway 响应超时。请重试。"]);
});

test("history keeps up to 16 messages and appends redacted action summaries", async () => {
  const errors = [],
    answers = [];
  let turn = 0;
  const client = makeClient(async () => {
    turn++;
    if (turn === 1)
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: {
                    name: "desktop",
                    arguments: JSON.stringify({
                      steps: [
                        { action: "open", text: "doubao", effect: "none" },
                        { action: "type", text: "secret-text", effect: "none" },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
    return Response.json({
      choices: [{ message: { content: "已打开并输入" } }],
    });
  }, errors);
  client.act = async () => "ok";
  client.done = (answer) => answers.push(answer);
  await client.ask("打开豆包并输入你好");
  assert.deepEqual(errors, []);
  assert.equal(answers[0], "已打开并输入");
  const saved = client.history.at(-1).content;
  assert.match(saved, /open\(doubao\)/);
  assert.match(saved, /type\(11 chars\)/);
  assert.doesNotMatch(saved, /secret-text/);

  for (let i = 0; i < 10; i++) await client.ask("Question " + i);
  assert.equal(client.history.length, 16);
});

test("a no-visible-effect guard pause returns feedback instead of crashing immediately", async () => {
  const errors = [],
    answers = [],
    requests = [];
  let frames = 0,
    calls = 0;
  const client = makeClient(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    calls++;
    if (calls <= 2)
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "call-" + calls,
                  type: "function",
                  function: {
                    name: "desktop",
                    arguments: JSON.stringify({
                      steps: [
                        {
                          action: "drag",
                          x: 100,
                          y: 100,
                          x2: 200,
                          y2: 200,
                          effect: "none",
                        },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
      });
    return Response.json({ choices: [{ message: { content: "已换方案" } }] });
  }, errors);
  client.frame = async () => "image-" + ++frames;
  client.act = async () => {
    if (calls === 1) throw Error("Paused · That action had no visible effect.");
    return "ok";
  };
  client.done = (answer) => answers.push(answer);
  await client.ask("画一条线");
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["已换方案"]);
  assert.equal(frames, 3);
  assert.match(
    requests[1].messages.at(-2).content,
    /no visible effect earlier.*No input was sent/i,
  );
});

test("ChatCompletions records effective and ineffective patterns into action memory and injects hints on the next turn", async () => {
  const { ActionMemory } = require("../app/action-memory");
  const memory = new ActionMemory();
  const requests = [],
    errors = [],
    answers = [];
  let turn = 0;
  const client = makeClient(async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    turn++;
    if (turn === 1)
      return toolResponse(
        JSON.stringify({
          steps: [{ action: "click", x: 900, y: 900, effect: "none" }],
        }),
        "tool_calls",
        "c-1",
      );
    if (turn === 2)
      return toolResponse(
        JSON.stringify({
          steps: [
            { action: "type", text: "super-secret-body", effect: "none" },
            { action: "press", text: "enter", effect: "none" },
          ],
        }),
        "tool_calls",
        "c-2",
      );
    return Response.json({ choices: [{ message: { content: "Sent" } }] });
  }, errors);
  client.memory = memory;
  client.activeApp = () => "Doubao.exe";
  client.act = async () => {
    if (turn === 1) return "No visible change. Inspect the next image.";
    return "The screen changed.";
  };
  client.done = (answer) => answers.push(answer);
  await client.ask("发送消息");
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["Sent"]);
  await client.ask("再发送一条消息");
  const sys = requests.at(-1).messages[0].content;
  assert.match(sys, /Local action memory/);
  assert.match(sys, /type\(text\) -> press\(enter\)/);
  assert.match(sys, /Avoid doubao \[send\]: click -> no visible change/);
  assert(!sys.includes("super-secret-body"));
});
