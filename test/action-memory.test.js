const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ActionMemory, isMemoryCommand } = require("../app/action-memory");

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mem-"));
  return { dir, file: path.join(dir, "action-memory.json") };
}

test("action memory remembers effective patterns and redacts private content on disk", () => {
  const { dir, file } = tempFile();
  try {
    const memory = new ActionMemory({ file, now: () => 1000 });
    memory.recordEffective(
      "Doubao.exe",
      ["send"],
      [
        { action: "type", text: "secret message 12345" },
        { action: "press", text: "enter" },
      ],
    );
    memory.recordEffective(
      "Doubao.exe",
      ["send"],
      [
        { action: "type", text: "another private note" },
        { action: "press", text: "enter" },
      ],
    );
    memory.recordEffective(
      "Doubao.exe",
      ["open"],
      [{ action: "open_file", text: "private-thesis.docx" }],
    );
    memory.recordEffective(
      "mspaint.exe",
      ["draw", "curve"],
      [
        {
          action: "drag",
          x: 123,
          y: 456,
          points: [
            { x: 300, y: 200 },
            { x: 500, y: 456 },
          ],
          curve: true,
        },
      ],
    );
    memory.recordAvoid(
      "mspaint.exe",
      ["draw"],
      [{ action: "line", x: 10, y: 20, w: 50, h: 60 }],
      "no visible effect",
    );

    const raw = fs.readFileSync(file, "utf8");
    assert(!raw.includes("secret message"));
    assert(!raw.includes("private note"));
    assert(!raw.includes("private-thesis"));
    assert(!raw.includes("123"));
    assert(!raw.includes("456"));

    const reloaded = new ActionMemory({ file, now: () => 2000 });
    const doubaoHint = reloaded.hint("Doubao.exe", "帮我发送消息");
    assert.match(doubaoHint, /type\(text\) -> press\(enter\)/);
    assert.match(doubaoHint, /ok x2/);

    const desktopHint = reloaded.hint("explorer.exe", "在豆包发一条消息");
    assert.match(desktopHint, /type\(text\) -> press\(enter\)/);

    const paintHint = reloaded.hint("mspaint.exe", "画一条弧线");
    assert.match(paintHint, /drag\(curve,2pts\)/);
    assert.match(paintHint, /Avoid.*line -> no visible effect/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("action memory clears conflicting avoid entries once a pattern succeeds twice", () => {
  const { dir, file } = tempFile();
  try {
    const memory = new ActionMemory({ file, now: () => 1000 });
    const step = [{ action: "press", text: "enter" }];
    memory.recordAvoid("doubao", ["send"], step, "no visible effect");
    assert.match(memory.hint("doubao", "发送"), /Avoid.*press\(enter\)/);
    memory.recordEffective("doubao", ["send"], step);
    assert.match(memory.hint("doubao", "发送"), /Avoid.*press\(enter\)/);
    memory.recordEffective("doubao", ["send"], step);
    const hint = memory.hint("doubao", "发送");
    assert.match(hint, /press\(enter\).*ok x2/);
    assert(!/Avoid.*press\(enter\)/.test(hint));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("action memory sanitizes reasons, bounds growth, and supports list/clear commands", () => {
  const { dir, file } = tempFile();
  try {
    let t = 1;
    const memory = new ActionMemory({
      file,
      now: () => t++,
      maxApps: 3,
      maxEffective: 2,
      maxAvoid: 2,
    });
    memory.recordAvoid(
      "notepad.exe",
      ["type"],
      [{ action: "type", text: "password-xyz" }],
      "Error leaking password-xyz secret",
    );
    const raw = fs.readFileSync(file, "utf8");
    assert(!raw.includes("password-xyz"));
    assert.match(raw, /failed/);

    for (const app of ["app1", "app2", "app3", "app4"])
      memory.recordEffective(app, ["open"], [{ action: "open", text: app }]);
    assert.equal(Object.keys(memory.data.apps).length, 3);
    assert(!Object.hasOwn(memory.data.apps, "notepad"));

    assert.equal(isMemoryCommand("list memory"), true);
    assert.equal(isMemoryCommand("clear memory"), true);
    assert.equal(isMemoryCommand("查看记忆"), true);
    assert.equal(isMemoryCommand("清空记忆"), true);
    assert.equal(isMemoryCommand("remember my password"), false);
    assert.match(memory.command("list memory"), /app4/);
    assert.match(memory.command("clear memory"), /cleared/i);
    assert.equal(fs.existsSync(file), false);
    assert.equal(memory.hint("app4", "open"), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
