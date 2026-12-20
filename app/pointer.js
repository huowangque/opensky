// Opensky shows its own pointer and leaves the person's mouse alone. macOS and
// Windows have one real pointer and send a click to whatever is under it. So
// Opensky borrows it for a few hundredths of a second and puts it back where
// the hand would have left it.
const { setTimeout: wait } = require("node:timers/promises");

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
  async drag(from, to, check, { seconds = 0.35, steps = 12 } = {}) {
    await this.free(check);
    const home = this.cursor();
    const start = this.toScreen(from);
    await this.driver.move(start);
    let last = start;
    let down = false;
    try {
      await this.delay(30);
      await check();
      await this.driver.mouseButton("left", true, start);
      down = true;
      const totalMs = Math.max(100, Math.round(seconds * 1000));
      if (from.x === to.x && from.y === to.y) {
        await this.delay(totalMs);
      } else {
        const count = Math.max(1, steps);
        const stepMs = Math.max(10, Math.round(totalMs / count));
        for (let i = 1; i <= count; i++) {
          await this.delay(stepMs);
          await check();
          const next = {
            x: Math.round(from.x + ((to.x - from.x) * i) / count),
            y: Math.round(from.y + ((to.y - from.y) * i) / count),
          };
          last = this.toScreen(next);
          await this.driver.move(last);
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

module.exports = { Pointer, Unseen };
