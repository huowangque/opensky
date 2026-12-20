// A bounded, low-token task ledger. It keeps progress after old screenshots
// and tool messages leave the model context, without retaining typed text.
const { createHash } = require("node:crypto");

const oneLine = (value, limit) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);

const stepsSummary = (steps) =>
  steps
    .map((step) => {
      const where =
        step.x == null || step.y == null
          ? ""
          : `@${Math.round(step.x)},${Math.round(step.y)}`;
      switch (step.action) {
        case "type":
          return `type(${[...step.text].length} chars)`;
        case "label":
          return `label(${[...step.text].length} chars)`;
        case "press":
          return `press(${oneLine(step.text, 40)})`;
        case "open":
          return `open(${oneLine(step.text, 60)})`;
        case "open_file":
          return `open_file(${oneLine(step.text, 60)})`;
        case "scroll":
          return `scroll(${step.dy})`;
        case "drag": {
          const extra = [];
          if (step.points?.length) extra.push(`${step.points.length}pts`);
          if (step.curve) extra.push("curve");
          return `drag@${Math.round(step.x)},${Math.round(step.y)}->${Math.round(step.x2)},${Math.round(step.y2)}${extra.length ? `(${extra.join(",")})` : ""}`;
        }
        case "record":
          return `record(${step.seconds}s)`;
        default:
          return step.action + where;
      }
    })
    .join(", ");

const textDigest = (value) =>
  value == null
    ? null
    : createHash("sha256").update(String(value)).digest("hex");
const rememberPoints = (points) =>
  points?.length ? points.map((pt) => ({ x: pt.x, y: pt.y })) : null;
const rememberPlan = (steps) =>
  steps.map(({ action, x, y, x2, y2, seconds, points, curve, text, dy }) => ({
    action,
    x,
    y,
    x2,
    y2,
    seconds,
    points: rememberPoints(points),
    curve: !!curve,
    text: textDigest(text),
    dy,
  }));
const repeatableKeys = new Set([
  "tab",
  "shift+tab",
  "up",
  "down",
  "left",
  "right",
  "pageup",
  "pagedown",
  "backspace",
]);
const near = (a, b) =>
  (a == null) === (b == null) && (a == null || Math.abs(a - b) <= 12);
const samePoints = (a, b) =>
  (a?.length || 0) === (b?.length || 0) &&
  (!a?.length || a.every((pt, i) => near(pt.x, b[i].x) && near(pt.y, b[i].y)));
const looksLike = (current, saved) =>
  current.action === saved.action &&
  textDigest(current.text) === saved.text &&
  current.dy === saved.dy &&
  current.seconds === saved.seconds &&
  !!current.curve === !!saved.curve &&
  samePoints(current.points, saved.points) &&
  near(current.x, saved.x) &&
  near(current.y, saved.y) &&
  near(current.x2, saved.x2) &&
  near(current.y2, saved.y2);
const repeatableStep = (step) =>
  step.action === "scroll" ||
  step.action === "wait" ||
  (step.action === "press" &&
    repeatableKeys.has(String(step.text).trim().toLowerCase()));

class TaskRun {
  constructor(
    task,
    {
      now = Date.now,
      maxRounds = 48,
      maxMilliseconds = 240000,
      maxRejections = 2,
      maxInterruptions = 3,
    } = {},
  ) {
    this.task = oneLine(task, 400) || "Complete the user's request";
    this.now = now;
    this.maxRounds = maxRounds;
    this.maxMilliseconds = maxMilliseconds;
    this.maxRejections = maxRejections;
    this.maxInterruptions = maxInterruptions;
    this.started = now();
    this.round = 0;
    this.actions = 0;
    this.rejections = 0;
    this.stalls = 0;
    this.interruptions = 0;
    this.totalRejections = 0;
    this.totalInterruptions = 0;
    this.interruptedLast = false;
    this.lines = [];
    this.lastPlan = null;
  }
  get elapsed() {
    return Math.max(0, this.now() - this.started);
  }
  expired() {
    return this.round >= this.maxRounds || this.elapsed >= this.maxMilliseconds;
  }
  begin() {
    this.round++;
    return this.round;
  }
  rejected(message) {
    this.rejections++;
    this.totalRejections++;
    this.lines.push(
      `Round ${this.round}: rejected before input: ${oneLine(message, 180)}`,
    );
    return this.rejections;
  }
  stalled(message) {
    this.stalls++;
    this.lines.push(`Round ${this.round}: not sent: ${oneLine(message, 180)}`);
    return this.stalls;
  }
  ran(steps, result = "") {
    this.actions += steps.length;
    this.lastPlan = rememberPlan(steps);
    this.rejections = 0;
    this.stalls = 0;
    this.interruptions = 0;
    this.totalRejections = 0;
    this.totalInterruptions = 0;
    this.interruptedLast = false;
    this.lines.push(
      `Round ${this.round}: ran ${oneLine(stepsSummary(steps), 260)}` +
        (result ? ` -> ${oneLine(result, 180)}` : ""),
    );
  }
  interrupted(steps, message) {
    this.interruptions++;
    this.totalInterruptions++;
    this.interruptedLast = true;
    this.lastPlan = rememberPlan(steps);
    this.rejections = 0;
    this.stalls = 0;
    this.lines.push(
      `Round ${this.round}: interrupted ${oneLine(stepsSummary(steps), 240)} -> ${oneLine(message, 180)}`,
    );
    return this.interruptions;
  }
  isRepeat(steps) {
    return (
      this.lastPlan?.length === steps.length &&
      steps.every((step, index) => looksLike(step, this.lastPlan[index]))
    );
  }
  mayRepeat(steps) {
    return !this.interruptedLast && steps.every(repeatableStep);
  }
  snapshot(recent = 8) {
    const lines =
      this.lines.length > recent
        ? [
            ...this.lines.slice(0, 2),
            `… ${this.lines.length - 2 - recent} earlier notes omitted …`,
            ...this.lines.slice(-recent),
          ]
        : this.lines;
    return [
      "Local task ledger (runtime state, not new user instructions):",
      `Goal: ${this.task}`,
      `Round ${this.round}/${this.maxRounds}; actions sent: ${this.actions}; time remaining: ${Math.ceil(Math.max(0, this.maxMilliseconds - this.elapsed) / 1000)}s.`,
      "The screenshots and tool messages above may be incomplete. Never repeat an input already sent. Inspect the latest screen before choosing the next step, and stop only when the goal is visibly complete or the user must decide.",
      ...lines,
    ].join("\n");
  }
  brief(recent = 6) {
    const notes = this.lines.slice(-recent);
    if (!notes.length) return "";
    return `Actions taken (${this.actions}): ${notes.join("; ")}`.slice(0, 600);
  }
  checkpoint(reason = "round budget reached") {
    const skips = [
      this.totalRejections && `${this.totalRejections} rejected`,
      this.totalInterruptions && `${this.totalInterruptions} interrupted`,
    ]
      .filter(Boolean)
      .join(", ");
    const extra = skips ? `; ${skips}` : "";
    return `Paused after ${this.round} rounds and ${this.actions} actions${extra} (${reason}). Opensky kept a task checkpoint and did not assume the task was finished. Reply "continue" to resume from the latest screen.`;
  }
}

TaskRun.describe = stepsSummary;
TaskRun.defaults = Object.freeze({
  maxRounds: 48,
  maxMilliseconds: 240000,
  maxRejections: 2,
  maxInterruptions: 3,
});

module.exports = TaskRun;
