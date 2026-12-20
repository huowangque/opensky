const { test } = require("node:test");
const assert = require("node:assert/strict");
const TaskRun = require("../app/task-run");

test("task notes redact typed text and bound the reminder sent to the model", () => {
  let now = 1000;
  const run = new TaskRun("  Finish the  long form  ", { now: () => now });
  for (let i = 1; i <= 24; i++) {
    run.begin();
    run.ran(
      [{ action: "type", text: "private-value-" + i }],
      i === 24 ? "The field accepted the value" : "",
    );
    now += 100;
  }
  const note = run.snapshot();
  assert.match(note, /Goal: Finish the long form/);
  assert.match(note, /Round 24\/48; actions sent: 24/);
  assert.match(note, /type\(\d+ chars\)/);
  assert.match(note, /earlier notes omitted/);
  assert.match(note, /The field accepted the value/);
  assert(!note.includes("private-value-"));
  assert(!JSON.stringify(run.lastPlan).includes("private-value-"));
  assert(note.length < 3500);
});

test("task notes distinguish safe scrolling from repeated input", () => {
  const run = new TaskRun("Move through the list");
  run.begin();
  run.ran([{ action: "click", x: 100, y: 200, text: undefined }]);
  assert.equal(run.isRepeat([{ action: "click", x: 112, y: 207 }]), true);
  assert.equal(run.isRepeat([{ action: "click", x: 115, y: 200 }]), false);
  assert.equal(run.isRepeat([{ action: "click", x: 150, y: 200 }]), false);
  assert.equal(run.isRepeat([{ action: "click" }]), false);
  run.begin();
  run.ran([{ action: "click" }]);
  assert.equal(run.isRepeat([{ action: "click", x: 0, y: 0 }]), false);
  assert.equal(run.isRepeat([{ action: "click" }]), true);
  assert.equal(run.mayRepeat([{ action: "scroll", dy: 600 }]), true);
  assert.equal(run.mayRepeat([{ action: "wait" }]), true);
  for (const key of [
    "tab",
    "shift+tab",
    "up",
    "down",
    "left",
    "right",
    "pageup",
    "pagedown",
    "backspace",
  ])
    assert.equal(run.mayRepeat([{ action: "press", text: key }]), true, key);
  for (const key of ["enter", "space", "delete", "escape", "primary+enter"])
    assert.equal(run.mayRepeat([{ action: "press", text: key }]), false, key);
  assert.equal(run.mayRepeat([{ action: "click", x: 100, y: 200 }]), false);
  assert.equal(
    run.mayRepeat([{ action: "scroll", dy: 600 }, { action: "click" }]),
    false,
  );
  assert.equal(
    TaskRun.describe([{ action: "type", text: "secret" }]),
    "type(6 chars)",
  );
});

test("task limits stop after the round or time budget and keep a resumable checkpoint", () => {
  let now = 0;
  const byRounds = new TaskRun("Long job", { now: () => now, maxRounds: 2 });
  byRounds.begin();
  byRounds.ran([{ action: "scroll", dy: 300 }]);
  now += 1000;
  byRounds.begin();
  byRounds.ran([{ action: "scroll", dy: 300 }]);
  assert.equal(byRounds.expired(), true);
  assert.match(byRounds.checkpoint(), /Paused after 2 rounds and 2 actions/);

  now = 0;
  const byTime = new TaskRun("Long job", {
    now: () => now,
    maxRounds: 98,
    maxMilliseconds: 5000,
  });
  byTime.begin();
  now = 4999;
  assert.equal(byTime.expired(), false);
  now = 5000;
  assert.equal(byTime.expired(), true);
  assert.match(byTime.checkpoint("time budget reached"), /time budget reached/);
});

test("a rejected or stalled round is recorded without counting an action", () => {
  const run = new TaskRun("Open the right page");
  run.begin();
  run.rejected("Unsupported shortcut");
  run.stalled("The same click already ran. Nothing was sent.");
  assert.equal(run.actions, 0);
  assert.equal(run.rejections, 1);
  assert.equal(run.stalls, 1);
  assert.match(run.snapshot(), /rejected before input: Unsupported shortcut/);
  assert.match(run.snapshot(), /not sent: The same click already ran/);
  assert.match(run.checkpoint("stopped"), /; 1 rejected/);
});

test("an interrupted batch stays recorded so a possibly sent input is not replayed", () => {
  const run = new TaskRun("Finish the form");
  run.begin();
  run.interrupted(
    [
      { action: "click", x: 120, y: 340 },
      { action: "type", text: "private answer" },
    ],
    "Paused · The target changed. Ask again.",
  );
  assert.equal(run.interruptions, 1);
  assert.equal(run.actions, 0);
  assert.equal(run.isRepeat([{ action: "click", x: 128, y: 345 }]), false);
  assert.equal(
    run.isRepeat([
      { action: "click", x: 125, y: 342 },
      { action: "type", text: "private answer" },
    ]),
    true,
  );
  assert.match(run.snapshot(), /interrupted click@120,340, type\(14 chars\)/);
  assert(!run.snapshot().includes("private answer"));
  run.begin();
  run.ran([{ action: "scroll", dy: 200 }]);
  assert.equal(run.interruptions, 0);
});

test("interrupted scrolling is not classified as a harmless repeat", () => {
  const run = new TaskRun("Move through the list");
  run.begin();
  run.interrupted(
    [{ action: "scroll", dy: 300 }],
    "Paused · The target changed. Ask again.",
  );
  assert.equal(run.isRepeat([{ action: "scroll", dy: 300 }]), true);
  assert.equal(run.mayRepeat([{ action: "scroll", dy: 300 }]), false);
});

test("task notes summarize curved drags and distinguish them from straight drags", () => {
  const run = new TaskRun("Draw an arc");
  const curved = {
    action: "drag",
    x: 100,
    y: 500,
    x2: 500,
    y2: 500,
    points: [
      { x: 300, y: 200 },
      { x: 500, y: 500 },
    ],
    curve: true,
  };
  run.begin();
  run.ran([curved]);
  assert.equal(TaskRun.describe([curved]), "drag@100,500->500,500(2pts,curve)");
  assert.equal(run.isRepeat([curved]), true);
  assert.equal(
    run.isRepeat([{ action: "drag", x: 100, y: 500, x2: 500, y2: 500 }]),
    false,
  );
  assert.equal(run.isRepeat([{ ...curved, curve: false }]), false);
});
