import assert from "node:assert/strict";
import { test } from "node:test";
import type { SimulatedClockOptions } from "../src/server/simulated-clock.ts";
import { createSimulatedClock } from "../src/server/simulated-clock.ts";

function setup(options: Partial<SimulatedClockOptions> = {}) {
  const real = { now: 5000 };
  const clock = createSimulatedClock({
    startAt: 100_000,
    min: 0,
    max: 1_000_000,
    realNow: () => real.now,
    ...options,
  });
  return { real, clock };
}

test("advances with real time multiplied by speed", () => {
  const { real, clock } = setup({ speed: 60 });
  assert.equal(clock.now(), 100_000);
  real.now += 1000;
  assert.equal(clock.now(), 160_000);
});

test("changing speed keeps the time already elapsed", () => {
  const { real, clock } = setup();
  real.now += 1000;
  clock.setSpeed(300);
  assert.equal(clock.now(), 101_000);
  real.now += 1000;
  assert.equal(clock.now(), 401_000);
});

test("pause freezes time and resume does not catch up", () => {
  const { real, clock } = setup();
  real.now += 1000;
  clock.pause();
  clock.pause();
  real.now += 50_000;
  assert.equal(clock.now(), 101_000);
  clock.setSpeed(60);
  assert.equal(clock.now(), 101_000);
  clock.resume();
  assert.equal(clock.now(), 101_000);
  real.now += 1000;
  assert.equal(clock.now(), 161_000);
  clock.resume();
  assert.equal(clock.now(), 161_000);
});

test("jump works while running and while paused", () => {
  const { real, clock } = setup();
  clock.jump(500_000);
  real.now += 1000;
  assert.equal(clock.now(), 501_000);
  clock.pause();
  clock.jump(200_000);
  real.now += 1000;
  assert.deepEqual(clock.state(), { now: 200_000, paused: true, speed: 1, min: 0, max: 1_000_000 });
});

test("time is clamped to the range and can leave its end", () => {
  const { real, clock } = setup({ speed: 900 });
  real.now += 60_000;
  assert.equal(clock.now(), 1_000_000);
  clock.jump(-5);
  assert.equal(clock.now(), 0);
  clock.jump(2_000_000);
  assert.equal(clock.now(), 1_000_000);
  assert.equal(setup({ startAt: -1 }).clock.now(), 0);
});

test("a real time source going backwards does not move the clock back", () => {
  const { real, clock } = setup();
  real.now -= 1000;
  assert.equal(clock.now(), 100_000);
});

test("invalid values are rejected without changing the clock", () => {
  const { clock } = setup();
  for (const speed of [0, 2, -1, NaN]) assert.throws(() => clock.setSpeed(speed), /Invalid clock speed/);
  assert.throws(() => clock.jump(NaN), /Invalid clock instant/);
  assert.deepEqual(clock.state(), { now: 100_000, paused: false, speed: 1, min: 0, max: 1_000_000 });
  assert.throws(() => setup({ speed: 5 }), /Invalid clock speed/);
  assert.throws(() => setup({ min: 10, max: 5 }), /Invalid clock range/);
});
