export const CLOCK_SPEEDS: readonly number[] = [1, 60, 300, 900];

export type ClockState = { now: number; paused: boolean; speed: number; min: number; max: number };

/** All instants are epoch milliseconds. */
export type SimulatedClock = {
  now: () => number;
  state: () => ClockState;
  pause: () => void;
  resume: () => void;
  setSpeed: (speed: number) => void;
  /** Instants outside the range are clamped to it. */
  jump: (instant: number) => void;
};

export type SimulatedClockOptions = {
  startAt: number;
  min: number;
  max: number;
  speed?: number;
  paused?: boolean;
  /** Real elapsed time in milliseconds; only differences matter. */
  realNow: () => number;
};

export function createSimulatedClock(options: SimulatedClockOptions): SimulatedClock {
  const { min, max, realNow } = options;
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) throw new RangeError("Invalid clock range");

  const clamp = (instant: number): number => {
    if (!Number.isFinite(instant)) throw new RangeError("Invalid clock instant");
    return Math.min(max, Math.max(min, instant));
  };
  const requireSpeed = (speed: number): number => {
    if (!CLOCK_SPEEDS.includes(speed)) {
      throw new RangeError(`Invalid clock speed: expected one of ${CLOCK_SPEEDS.join(", ")}`);
    }
    return speed;
  };

  let speed = requireSpeed(options.speed ?? 1);
  let paused = options.paused ?? false;
  let anchor = clamp(options.startAt);
  let realAnchor = realNow();

  const now = (): number =>
    paused ? anchor : clamp(anchor + Math.floor(Math.max(0, realNow() - realAnchor) * speed));

  const moveAnchor = (instant: number): void => {
    anchor = instant;
    realAnchor = realNow();
  };

  return {
    now,
    state: () => ({ now: now(), paused, speed, min, max }),
    pause: () => {
      moveAnchor(now());
      paused = true;
    },
    resume: () => {
      moveAnchor(now());
      paused = false;
    },
    setSpeed: (value) => {
      requireSpeed(value);
      moveAnchor(now());
      speed = value;
    },
    jump: (instant) => moveAnchor(clamp(instant)),
  };
}
