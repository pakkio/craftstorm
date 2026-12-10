// Quest-style controllers -> what the viewer does with them. Pure logic (no THREE, no DOM), so it is
// tested in node: feed it the session's inputSources once a frame.
//
//   left stick   forward/back = W/S (pushed all the way: run), left/right = A/D (turn)
//   right stick  left/right = turn 30 degrees per push; up/down = fly up/down
//   A  jump / fly up      B  fly on or off
//   X  menu               Y  chat
//   trigger      press a panel button, or touch what the beam points at
//   right grip   sit on what the beam points at / stand up
//
// Button indexes are the "xr-standard" gamepad mapping: 0 trigger, 1 grip, 4 A or X, 5 B or Y; axes 2, 3.

const STICK_ON = 0.45, STICK_OFF = 0.25;     // hysteresis, so a stick near the edge doesn't chatter
const RUN_ON = 0.95, RUN_OFF = 0.8;
const SNAP_ON = 0.7, SNAP_OFF = 0.35;
const TRIGGER_ON = 0.75, TRIGGER_OFF = 0.4;

const latch = (was, value, on, off) => (was ? value > off : value > on);

export function createXRInput() {
  const held = { w: false, s: false, a: false, d: false, run: false, up: false, down: false,
    snapLeft: false, snapRight: false };
  const buttons = {};

  // Returns true on the frame the button goes down.
  function edge(name, down) {
    const pressed = down && !buttons[name];
    buttons[name] = down;
    return pressed;
  }

  return {
    update(inputSources) {
      let left = null, right = null;
      for (const source of inputSources || []) {
        if (!source.gamepad) continue;
        if (source.handedness === 'left') left = source.gamepad;
        else if (source.handedness === 'right') right = source.gamepad;
      }
      const axis = (pad, i) => pad?.axes?.[i] ?? 0;
      const down = (pad, i) => !!pad?.buttons?.[i]?.pressed;
      const value = (pad, i) => pad?.buttons?.[i]?.value ?? 0;

      const lx = axis(left, 2), ly = axis(left, 3);
      const rx = axis(right, 2), ry = axis(right, 3);
      // One axis at a time per stick: whichever is pushed further wins, so walking doesn't drift into turning.
      const walking = Math.abs(ly) >= Math.abs(lx);
      held.w = latch(held.w, walking ? -ly : 0, STICK_ON, STICK_OFF);
      held.s = latch(held.s, walking ? ly : 0, STICK_ON, STICK_OFF);
      held.a = latch(held.a, walking ? 0 : -lx, STICK_ON, STICK_OFF);
      held.d = latch(held.d, walking ? 0 : lx, STICK_ON, STICK_OFF);
      held.run = latch(held.run, walking ? Math.abs(ly) : 0, RUN_ON, RUN_OFF);

      const turning = Math.abs(rx) >= Math.abs(ry);
      held.up = latch(held.up, turning ? 0 : -ry, SNAP_ON, STICK_OFF);
      held.down = latch(held.down, turning ? 0 : ry, SNAP_ON, STICK_OFF);
      const wasLeft = held.snapLeft, wasRight = held.snapRight;
      held.snapLeft = latch(held.snapLeft, turning ? -rx : 0, SNAP_ON, SNAP_OFF);
      held.snapRight = latch(held.snapRight, turning ? rx : 0, SNAP_ON, SNAP_OFF);

      const trigger = (name, pad) => {
        const now = latch(buttons[name], value(pad, 0), TRIGGER_ON, TRIGGER_OFF);
        return edge(name, now);
      };

      return {
        w: held.w, s: held.s, a: held.a, d: held.d, run: held.run, up: held.up, down: held.down,
        // +1 = turn left (yaw grows), -1 = turn right
        snap: (held.snapLeft && !wasLeft ? 1 : 0) - (held.snapRight && !wasRight ? 1 : 0),
        jumpHeld: down(right, 4),
        jump: edge('a', down(right, 4)),
        fly: edge('b', down(right, 5)),
        menu: edge('x', down(left, 4)),
        chat: edge('y', down(left, 5)),
        sit: edge('grip', down(right, 1)),
        leftTrigger: trigger('lt', left),
        rightTrigger: trigger('rt', right),
      };
    },
  };
}
