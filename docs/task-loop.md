# Faster task loops and bounded task memory

This fork changes the OpenAI-compatible tool loop used by DeepSeek, OpenRouter, Vercel, TrustedRouter and custom gateways. The work is an independent implementation. It does not copy or redistribute the official Skydive client.

## What the public analyses establish

An independent static-analysis report describes Skydive as a macOS client that captures screen video and audio, receives commands over a real-time session, executes input locally and returns command results with a fresh frame. It also describes a frame fence for stale video, latency timestamps, and per-task note files. See the [reverse-engineering report](https://github.com/aezizhu/skydive-reverse-engineering/blob/main/docs/ANALYSIS.md).

A separate team that inspected the public bundle reached a narrower conclusion: the artifacts show capture and action components, but they do not establish OpenAI's internal model, protocol, timings or safety classifiers. Its [evidence and choices](https://github.com/Valen-Team/open-skydive/blob/main/docs/observations.md) distinguish observed facts from the behavior its own alternative implements.

The useful design ideas for this fork are therefore:

- Execute locally, return a compact result, and observe again before the next input.
- Drop stale context instead of resending screenshots and old tool exchanges.
- Keep a low-token task note that records progress without copying typed secrets.
- Bound autonomy by a round and time budget, and stop at a resumable checkpoint.
- Recover from a rejected plan only when no input was sent.

These ideas improve the loop without requiring OpenAI's private models or protocol.

## What this fork implements

### Correct without another screenshot when nothing ran

`app/chat-completions.js` validates all proposed steps before calling the desktop. If validation rejects the batch, the error is returned as the tool result, the user receives no input, and the next model call reuses the same frame and local control hints. After any batch actually runs, the cache is cleared and the next request captures the updated screen. This saves one capture and one local observation pass during correction while preserving the fresh-frame rule after input.

### Re-observe after a target-change pause

Sometimes a focused control moves, a page repaints, or Windows reports a different control while a model batch is starting. The desktop guard correctly stops that batch, but ending the whole model connection leaves the user to type the request again. The compatible API loop now returns the local target-change result to the model as a tool message, discards every cached frame, and captures a fresh screen before asking for a new plan.

The result states that earlier steps in the batch may already have run and that remaining steps were skipped. The interrupted batch is stored as a digest-based plan, so the same click or key chord cannot be sent again automatically; this differs from a validation failure where no input ran. A real user click or keystroke detected by the Windows input counter is labelled takeover rather than target change and still ends the task immediately. After three consecutive target interruptions, Opensky pauses with a resumable checkpoint instead of looping.

### Never repeat executed input

The loop remembers the last executed batch. A consecutive batch with the same actions, text, scroll amount and pointer position within 12 normalized units (keeping cursor-only clicks distinct from `(0, 0)`) is not sent again. The model receives a local result naming the blocked redacted step and a newly captured screen so it can choose another step. Pure scrolling, `wait`, and single navigation keys (`tab`, `shift+tab`, `up`, `down`, `left`, `right`, `pageup`, `pagedown`, `backspace`) may repeat when the previous batch was not interrupted. After two consecutive repeat warnings, the task pauses with a checkpoint that names the blocked step. A tool-call ID is consumed only when a batch actually runs, so a corrected call may replace a batch rejected before input.

### Bounded context and a small task ledger

When a long task has more than 18 messages, the loop keeps the system message and the latest six messages. It removes older screenshots, repeated tool payloads and raw typed arguments from the active request. A `TaskRun` ledger in `app/task-run.js` records the goal, round count, action types, click coordinates, app names, shortcuts, scroll amounts and local feedback. Typed text and labels are recorded as character counts only. The ledger is bounded and omits middle entries when it grows, keeping the first notes and the latest progress.

The ledger lives only in process memory. It is added to the system message sent to the same model provider that already receives the task. It is not written to disk and creates no new network destination. The full privacy boundary is in [SECURITY.md](../SECURITY.md#long-running-tool-tasks).

### Longer bounded runs with a resumable pause

An OpenAI-compatible task may use 48 tool rounds or four minutes, whichever comes first. Before, it stopped with an error after 20 rounds and closed the client. Now the loop ends with a normal checkpoint reply, keeps the original goal and checkpoint in the existing in-memory conversation history, and accepts `continue` on the same open connection. The client still closes after the existing 90-second idle period, and the checkpoint is not restored after the process exits.

Live voice, local-vision models and the ChatGPT subscription path retain their existing 20-round limits in this change.

## What is not implemented yet

- Opensky still uses provider tool calls and screenshots. It does not expose or impersonate Skydive's private WebRTC session, proprietary model or command channel.
- Audio and screen video are not H.264/Opus streams inside this loop. Gemini Live keeps its existing real-time path.
- The task ledger is not persisted across app restarts. Durable encrypted notes would be a separate privacy and storage change.
- This change has offline latency and payload-size checks only. It makes no claim that Opensky matches Skydive's end-to-end speed.

## Verification

`test/task-run.test.js` covers redaction, bounded reminders, repeat classification and both budgets. `test/chat-completions.test.js` covers rejection recovery with frame reuse, executed-input repeat protection, bounded 24-round context, and the 48-round resumable checkpoint. The repository's full check runs these with the existing provider, security and desktop suites.
