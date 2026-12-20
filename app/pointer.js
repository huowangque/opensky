// Opensky shows its own pointer and leaves the person's mouse alone. macOS and
// Windows have one real pointer and send a click to whatever is under it. So
// Opensky borrows it for a few hundredths of a second and puts it back where
// the hand would have left it.
const { setTimeout: wait } = require("node:timers/promises");

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
function samplePath(waypoints, { curve = false, steps, bounds } = {}) {
  const segments = waypoints.length - 1;
  if (segments <= 0) return [];
  const defaultSteps =
    curve || waypoints.length > 2
      ? Math.min(96, Math.max(12, segments * 8))
      : 12;
  const total = Math.max(segments, Math.round(steps ?? defaultSteps));
  const closed =
    waypoints.length >= 4 &&
    waypoints[0].x === waypoints.at(-1).x &&
    waypoints[0].y === waypoints.at(-1).y;
  const useCurve = curve && waypoints.length >= 3;
  const at = (i) =>
    closed
      ? waypoints[(i + segments) % segments]
      : waypoints[clamp(i, 0, segments)];
  const catmull = (p0, p1, p2, p3, u) => {
    const u2 = u * u;
    const u3 = u2 * u;
    return (
      0.5 *
      (2 * p1 +
        (-p0 + p2) * u +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * u3)
    );
  };
  const out = [];
  for (let k = 1; k <= total; k++) {
    const t = k / total;
    const s = Math.min(segments - 1, Math.floor(t * segments));
    const u = k === total ? 1 : t * segments - s;
    const p1 = waypoints[s];
    const p2 = waypoints[s + 1];
    let x, y;
    if (useCurve) {
      const p0 = at(s - 1);
      const p3 = at(s + 2);
      x = catmull(p0.x, p1.x, p2.x, p3.x, u);
      y = catmull(p0.y, p1.y, p2.y, p3.y, u);
    } else {
      x = p1.x + (p2.x - p1.x) * u;
      y = p1.y + (p2.y - p1.y) * u;
    }
    x = Math.round(x);
    y = Math.round(y);
    if (bounds) {
      x = clamp(x, bounds.x, bounds.x + bounds.width - 1);
      y = clamp(y, bounds.y, bounds.y + bounds.height - 1);
    }
    const prev = out.at(-1);
    if (!prev || prev.x !== x || prev.y !== y) out.push({ x, y });
  }
  const end = waypoints.at(-1);
  const prev = out.at(-1);
  if (!prev || prev.x !== end.x || prev.y !== end.y) out.push({ ...end });
  return out;
}

class Pointer {
  constructor({ driver, cursor, toScreen = (p) => p, delay = wait }) {
    Object.assign(this, { driver, cursor, toScreen, delay });
  }
  // Never click in the middle of somebody's drag.
  async free(check) {
    for (let i = 0; i < 100; i++) {
      await check();
      if (!this.driver.pressing?.()) return;
      await this.delay(50);
    }
    throw Error("Paused · You took control");
  }
  // `act` sends the input. It runs at most once, right after the last check.
  async borrow(target, check, act) {
    await this.free(check);
    const home = this.cursor();
    const place = this.toScreen(target);
    await this.driver.move(place);
    try {
      // Windows can keep it there, whatever the hand does.
      this.driver.pin?.(place);
      // Apps need a moment to notice what is under the pointer.
      await this.delay(30);
      await check();
      // A hand on the mouse may have moved it meanwhile. Moving again is safe.
      // The click itself says where it belongs.
      const now = this.cursor();
      if (Math.abs(now.x - target.x) > 1 || Math.abs(now.y - target.y) > 1)
        await this.driver.move(place);
      await act(place);
      await this.delay(45);
    } finally {
      this.driver.unpin?.();
      const now = this.cursor();
      const hand = { x: now.x - target.x, y: now.y - target.y };
      // No hand gets that far in this time, or exactly back to where it
      // started. The position wasn't up to date.
      if (
        Math.hypot(hand.x, hand.y) > 200 ||
        (now.x === home.x && now.y === home.y)
      )
        hand.x = hand.y = 0;
      await this.driver.move(
        this.toScreen({
          x: Math.round(home.x + hand.x),
          y: Math.round(home.y + hand.y),
        }),
      );
    }
  }
  async drag(
    from,
    to,
    check,
    {
      seconds = 0.35,
      steps,
      points,
      curve = false,
      bounds,
      duringCheck = check,
    } = {},
  ) {
    await this.free(check);
    const home = this.cursor();
    const start = this.toScreen(from);
    const dragMove = (p) =>
      this.driver.dragMove ? this.driver.dragMove(p) : this.driver.move(p);
    await dragMove(start);
    let last = start;
    let down = false;
    try {
      await this.delay(30);
      await check();
      await this.driver.mouseButton("left", true, start);
      down = true;
      const totalMs = Math.max(100, Math.round(seconds * 1000));
      const waypoints = [from];
      if (points?.length) {
        waypoints.push(...points);
        const tail = waypoints.at(-1);
        if (tail.x !== to.x || tail.y !== to.y) waypoints.push(to);
      } else {
        waypoints.push(to);
      }
      if (waypoints.every((pt) => pt.x === from.x && pt.y === from.y)) {
        await this.delay(totalMs);
      } else {
        const path = samplePath(waypoints, { curve, steps, bounds });
        const stepMs = Math.max(10, Math.round(totalMs / path.length));
        for (const next of path) {
          await this.delay(stepMs);
          await duringCheck();
          last = this.toScreen(next);
          await dragMove(last);
        }
        await this.delay(45);
      }
    } finally {
      try {
        if (down) await this.driver.mouseButton("left", false, last);
      } finally {
        await this.driver.move(this.toScreen(home));
      }
    }
  }
}

// Opensky checks that nothing changed at a target before it clicks, and its own
// pointer is right there. macOS and Windows 11 leave it out of pictures of the
// screen. Windows 10 can't do that for a see-through window, so it fades there
// until the picture is taken.
class Unseen {
  constructor({ win, needed, showing, delay = wait }) {
    Object.assign(this, { win, needed, showing, delay, reading: 0 });
  }
  async read(picture) {
    if (!this.needed || !this.showing() || this.win.isDestroyed())
      return picture();
    if (!this.reading++) this.win.setOpacity(0);
    try {
      // A shared screen sends 24 pictures a second. Wait for a fresh one.
      await this.delay(120);
      return await picture();
    } finally {
      if (!--this.reading && !this.win.isDestroyed()) this.win.setOpacity(1);
    }
  }
}

module.exports = { Pointer, Unseen, samplePath };
