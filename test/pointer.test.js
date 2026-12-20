const test = require("node:test");
const assert = require("node:assert/strict");
const { Pointer, Unseen } = require("../app/pointer");

// One real pointer, moved by Opensky and by a hand. No desktop.
function desk({ hand = () => {}, pressing = () => false } = {}) {
  const state = { at: { x: 10, y: 20 }, log: [], waits: 0 };
  const driver = {
    move(p) {
      state.at = { ...p };
      state.log.push(["move", p.x, p.y]);
    },
    pressing: () => pressing(state),
  };
  const pointer = new Pointer({
    driver,
    cursor: () => ({ ...state.at }),
    delay: async () => hand(state, ++state.waits),
  });
  return Object.assign(state, { pointer });
}
const target = { x: 500, y: 300 };
const fine = async () => {};

test("a click borrows the mouse and puts it back", async () => {
  const d = desk();
  await d.pointer.borrow(target, fine, (p) => d.log.push(["click", p.x, p.y]));
  assert.deepEqual(d.log, [
    ["move", 500, 300],
    ["click", 500, 300],
    ["move", 10, 20],
  ]);
});

test("a moving hand doesn't stop the click, and keeps its movement", async () => {
  const d = desk({
    hand: (state) => (state.at = { x: state.at.x + 40, y: state.at.y - 5 }),
  });
  const clicks = [];
  await d.pointer.borrow(target, fine, (p) => clicks.push([p.x, p.y, d.at.x]));
  // It went back on target first, and the click happened once.
  assert.deepEqual(clicks, [[500, 300, 500]]);
  assert.deepEqual(d.at, { x: 50, y: 15 });
});

test("Stop while the mouse is borrowed sends no click and gives it back", async () => {
  const d = desk();
  let checks = 0;
  const check = async () => {
    if (++checks === 2) throw Error("Cancelled");
  };
  await assert.rejects(
    d.pointer.borrow(target, check, () => assert.fail("clicked")),
    /Cancelled/,
  );
  assert.deepEqual(d.at, { x: 10, y: 20 });
});

test("a failed click isn't repeated, and the mouse still goes back", async () => {
  const d = desk();
  let clicks = 0;
  await assert.rejects(
    d.pointer.borrow(target, fine, () => {
      clicks++;
      throw Error("blocked");
    }),
    /blocked/,
  );
  assert.equal(clicks, 1);
  assert.deepEqual(d.at, { x: 10, y: 20 });
});

test("Windows holds it on the target and always lets go", async () => {
  for (const fails of [false, true]) {
    const d = desk();
    const { driver } = d.pointer;
    driver.pin = (p) => d.log.push(["pin", p.x, p.y]);
    driver.unpin = () => d.log.push(["unpin"]);
    await d.pointer
      .borrow(target, fine, () => {
        d.log.push(["click"]);
        if (fails) throw Error("blocked");
      })
      .catch(() => {});
    assert.deepEqual(
      d.log.map(([name]) => name),
      ["move", "pin", "click", "unpin", "move"],
    );
  }
});

test("a late position never throws the mouse across the screen", async () => {
  const d = desk();
  const moves = [];
  // macOS can report the old position just after a move.
  d.pointer.cursor = () => ({ x: 10, y: 20 });
  d.pointer.driver.move = (p) => moves.push([p.x, p.y]);
  await d.pointer.borrow(target, fine, () => {});
  assert.deepEqual(moves.at(-1), [10, 20]);
});

test("a late position near the target leaves the mouse where it was", async () => {
  const d = desk();
  const moves = [];
  // The target is close, so the distance alone can't show that it's late.
  d.pointer.cursor = () => ({ x: 10, y: 20 });
  d.pointer.driver.move = (p) => moves.push([p.x, p.y]);
  await d.pointer.borrow({ x: 90, y: 60 }, fine, () => {});
  assert.deepEqual(moves.at(-1), [10, 20]);
});

test("it waits for a drag to end, and gives up without touching the mouse", async () => {
  const d = desk({ pressing: (state) => state.waits < 3 });
  await d.pointer.borrow(target, fine, () => d.log.push(["click"]));
  assert.equal(d.waits, 5);
  const stuck = desk({ pressing: () => true });
  await assert.rejects(
    stuck.pointer.borrow(target, fine, () => assert.fail("clicked")),
    /You took control/,
  );
  assert.deepEqual(stuck.log, []);
});

test("it fades its pointer for a picture where Windows can't leave it out", async () => {
  const log = [];
  const win = {
    isDestroyed: () => false,
    setOpacity: (value) => log.push(value),
  };
  const delay = async () => log.push("wait");
  const read = async () => (log.push("read"), "picture");
  // Windows 11 and macOS leave the window out, so nothing flickers.
  let unseen = new Unseen({ win, needed: false, showing: () => true, delay });
  assert.equal(await unseen.read(read), "picture");
  unseen = new Unseen({ win, needed: true, showing: () => false, delay });
  assert.equal(await unseen.read(read), "picture");
  assert.deepEqual(log.splice(0), ["read", "read"]);

  unseen = new Unseen({ win, needed: true, showing: () => true, delay });
  assert.equal(await unseen.read(read), "picture");
  assert.deepEqual(log.splice(0), [0, "wait", "read", 1]);
  // It comes back after a failure, and only after the last of two pictures.
  const failed = unseen.read(() => Promise.reject(Error("no screen")));
  const other = unseen.read(read);
  await assert.rejects(failed, /no screen/);
  await other;
  assert.deepEqual(
    log.filter((entry) => typeof entry === "number"),
    [0, 1],
  );
});

test("drag holds left button across path, supports in-place hold, and always releases", async () => {
  const d = desk();
  d.pointer.driver.mouseButton = (button, down, p) =>
    d.log.push([down ? "down" : "up", button, p.x, p.y]);
  await d.pointer.drag({ x: 100, y: 200 }, { x: 400, y: 200 }, fine, {
    seconds: 0.2,
    steps: 3,
  });
  assert.deepEqual(d.log[0], ["move", 100, 200]);
  assert.deepEqual(d.log[1], ["down", "left", 100, 200]);
  assert.deepEqual(d.log.slice(2, 5), [
    ["move", 200, 200],
    ["move", 300, 200],
    ["move", 400, 200],
  ]);
  assert.deepEqual(d.log[5], ["up", "left", 400, 200]);
  assert.deepEqual(d.log[6], ["move", 10, 20]);

  d.log.length = 0;
  let checks = 0;
  await assert.rejects(
    d.pointer.drag(
      { x: 100, y: 200 },
      { x: 400, y: 200 },
      async () => {
        if (++checks === 4) throw Error("Cancelled");
      },
      { seconds: 0.2, steps: 3 },
    ),
    /Cancelled/,
  );
  assert.deepEqual(d.log.slice(-2), [
    ["up", "left", 200, 200],
    ["move", 10, 20],
  ]);

  d.log.length = 0;
  await d.pointer.drag({ x: 250, y: 250 }, { x: 250, y: 250 }, fine, {
    seconds: 0.5,
  });
  assert.deepEqual(d.log, [
    ["move", 250, 250],
    ["down", "left", 250, 250],
    ["up", "left", 250, 250],
    ["move", 10, 20],
  ]);
});

test("drag uses SendInput dragMove, curves through waypoints, and switches to duringCheck after DOWN", async () => {
  const d = desk();
  let down = false;
  let duringCalls = 0;
  d.pointer.driver.dragMove = (p) => {
    d.at = { ...p };
    d.log.push(["dragMove", p.x, p.y]);
  };
  d.pointer.driver.mouseButton = (button, isDown, p) => {
    down = isDown;
    d.log.push([isDown ? "down" : "up", button, p.x, p.y]);
  };
  await d.pointer.drag(
    { x: 100, y: 500 },
    { x: 500, y: 500 },
    async () => {
      if (down) throw Error("pre-click check ran after mouse down");
    },
    {
      points: [
        { x: 300, y: 200 },
        { x: 500, y: 500 },
      ],
      curve: true,
      seconds: 0.3,
      steps: 12,
      duringCheck: async () => {
        duringCalls++;
      },
    },
  );
  assert.ok(duringCalls >= 6);
  const moves = d.log.filter(([kind]) => kind === "dragMove");
  assert.ok(moves.length >= 6);
  assert.ok(moves.some(([, , y]) => y <= 210));
  assert.deepEqual(moves.at(-1), ["dragMove", 500, 500]);
  assert.deepEqual(d.log.at(-2), ["up", "left", 500, 500]);
  assert.deepEqual(d.log.at(-1), ["move", 10, 20]);
});

test("drag traces closed curved loops instead of treating them as in-place holds", async () => {
  const d = desk();
  d.pointer.driver.mouseButton = (button, isDown, p) =>
    d.log.push([isDown ? "down" : "up", button, p.x, p.y]);
  await d.pointer.drag({ x: 300, y: 300 }, { x: 300, y: 300 }, fine, {
    points: [
      { x: 400, y: 200 },
      { x: 500, y: 300 },
      { x: 400, y: 400 },
      { x: 300, y: 300 },
    ],
    curve: true,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
  });
  const moves = d.log.filter(([kind]) => kind === "move").slice(1, -1);
  assert.ok(moves.length >= 12);
  assert.ok(moves.some(([, x, y]) => x >= 490 && Math.abs(y - 300) <= 10));
  assert.ok(moves.every(([, x, y]) => x >= 0 && x < 800 && y >= 0 && y < 600));
  assert.deepEqual(moves.at(-1), ["move", 300, 300]);
});
