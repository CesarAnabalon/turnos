import assert from "node:assert/strict";
import type { OutgoingHttpHeaders } from "node:http";
import { test } from "node:test";
import type { SimulatedClock } from "../src/server/simulated-clock.ts";
import { getInitialInstant, getPlannedRange, getStartInstant } from "../src/server/plan-range.ts";
import type { StoredDataset } from "../src/storage/repository.ts";
import {
  NOW,
  PINS,
  WRONG_PIN,
  dataset,
  employee,
  employeeHashes,
  openMemoryRepository,
} from "./fixtures.ts";
import { cookieOf, startApp as start } from "./app-helper.ts";

const MINUTE = 60_000;

const punchIn = { type: "IN" };

test("GET /api/snapshot returns the state, clock, offset and past entries only", async (t) => {
  const { boss } = await start(t);
  const { status, body } = await boss.send("/api/snapshot");
  assert.equal(status, 200);
  assert.equal(body.snapshot.asOf, NOW);
  assert.equal(body.snapshot.sectors[0].people[0].state, "not-arrived");
  assert.equal(body.utcOffsetMinutes, -180);
  assert.deepEqual(body.plannedDates, { first: "2026-03-02", last: "2026-03-02" });
  assert.deepEqual(body.recentEntries, []);
  assert.deepEqual(body.clock, {
    now: NOW,
    min: "2026-03-02T09:00:00.000Z",
    max: "2026-03-02T16:59:00.000Z",
    paused: true,
    speed: 1,
    speeds: [1, 60, 300, 900],
  });
});

test("GET /api/employees is sorted by name", async (t) => {
  const { send } = await start(t);
  const { status, body } = await send("/api/employees");
  assert.equal(status, 200);
  assert.deepEqual(body, [
    { id: "E1", name: "Ana", sectorName: "Warehouse" },
    { id: "E2", name: "Bruno", sectorName: "Warehouse" },
    { id: "E3", name: "Carla", sectorName: "Warehouse" },
  ]);
});

test("a manual punch gets server values and changes the snapshot", async (t) => {
  const { post, boss } = await (await start(t)).as("E1");
  const created = await post("/api/time-entries", punchIn);
  assert.equal(created.status, 201);
  const { id, ...entry } = created.body.entry;
  assert.deepEqual(entry, { employeeId: "E1", type: "IN", occurredAt: NOW, source: "manual" });
  assert.equal(created.body.matched, true);

  const { body } = await boss.send("/api/snapshot");
  assert.deepEqual([body.snapshot.totals.present, body.snapshot.totals.notArrived], [1, 0]);
  assert.equal(body.snapshot.sectors[0].people[0].state, "present");
  assert.deepEqual(body.recentEntries, [{ id, ...entry, employeeName: "Ana", matched: true }]);
  assert.equal(dataset.timeEntries.length, 1, "the source dataset is not modified");
});

test("a punch without a shift is recorded and reported as unmatched", async (t) => {
  const { post, boss } = await (await start(t)).as("E2");
  const created = await post("/api/time-entries", punchIn);
  assert.deepEqual([created.status, created.body.matched], [201, false]);
  assert.equal((await boss.send("/api/snapshot")).body.recentEntries[0].matched, false);
});

test("recent entries are limited to 15, newest first", async (t) => {
  const { post, boss } = await (await start(t)).as("E1");
  for (let index = 0; index < 16; index++) await post("/api/time-entries", punchIn);
  await boss.post("/api/clock", { action: "jump", to: "2026-03-02T11:00:00Z" });
  await post("/api/time-entries", { type: "OUT" });
  const { recentEntries } = (await boss.send("/api/snapshot")).body;
  assert.equal(recentEntries.length, 15);
  assert.equal(recentEntries[0].type, "OUT");
});

test("POST /api/clock changes the clock and clamps jumps", async (t) => {
  const { boss } = await start(t);
  const change = async (value: unknown) => (await boss.post("/api/clock", value)).body.clock;
  assert.equal((await change({ action: "speed", speed: 300 })).speed, 300);
  assert.equal((await change({ action: "resume" })).paused, false);
  assert.equal((await change({ action: "pause" })).paused, true);
  assert.equal((await change({ action: "jump", to: "2026-03-02T12:00:00Z" })).now, "2026-03-02T12:00:00.000Z");
  assert.equal((await change({ action: "jump", to: "2030-01-01T00:00:00Z" })).now, "2026-03-02T16:59:00.000Z");
});

test("invalid values are rejected with 400 and record nothing", async (t) => {
  const { post, boss } = await (await start(t)).as("E1");
  const cases: [string, unknown, RegExp][] = [
    ["/api/time-entries", {}, /tipo de fichaje/],
    ["/api/time-entries", { type: "BREAK" }, /tipo de fichaje/],
    ["/api/time-entries", { ...punchIn, employeeId: "E2" }, /no permitido: "employeeId"/],
    ["/api/time-entries", { ...punchIn, occurredAt: NOW }, /no permitido: "occurredAt"/],
    ["/api/time-entries", "{", /JSON no es válido/],
    ["/api/time-entries", "", /JSON no es válido/],
    ["/api/time-entries", "[]", /objeto JSON/],
    ["/api/time-entries", "null", /objeto JSON/],
    ["/api/sessions", { pin: WRONG_PIN }, /Falta indicar la persona/],
    ["/api/sessions", { employeeId: ["E1"], pin: WRONG_PIN }, /Falta indicar la persona/],
    ["/api/sessions", { employeeId: "E1" }, /4 dígitos/],
    ["/api/sessions", { employeeId: "E1", pin: 1111 }, /4 dígitos/],
    ["/api/sessions", { employeeId: "E1", pin: "11111" }, /4 dígitos/],
    ["/api/clock", { action: "rewind" }, /acción debe ser/],
    ["/api/clock", { action: "speed", speed: 2 }, /velocidad debe ser/],
    ["/api/clock", { action: "speed", speed: "60" }, /velocidad debe ser/],
    ["/api/clock", { action: "pause", speed: 60 }, /no corresponde/],
    ["/api/clock", { action: "jump", to: "tomorrow" }, /no son válidas/],
    ["/api/clock", { action: "jump", to: "2026-03-02T12:00:00" }, /no son válidas/],
    ["/api/clock", { action: "jump", to: "2026-02-30T12:00:00Z" }, /no son válidas/],
  ];
  for (const [path, value, message] of cases) {
    const { status, body } = await (path === "/api/clock" ? boss : { post }).post(path, value);
    assert.equal(status, 400, JSON.stringify(value));
    assert.match(body.error, message);
  }
  const { body } = await boss.send("/api/snapshot");
  assert.deepEqual([body.recentEntries, body.clock.now], [[], NOW]);
});

test("a body that is not JSON is rejected with 415", async (t) => {
  const { send, post } = await (await start(t)).as("E1");
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/jsonp"]) {
    assert.equal((await post("/api/time-entries", punchIn, { "Content-Type": type })).status, 415);
  }
  const untyped = await send("/api/time-entries", { method: "POST", body: JSON.stringify(punchIn) });
  assert.equal(untyped.status, 415);
  const withCharset = { "Content-Type": "application/json; charset=utf-8" };
  assert.equal((await post("/api/time-entries", punchIn, withCharset)).status, 201);
});

test("a body over 10 KB is rejected with 413, with or without a declared length", async (t) => {
  const { send, post, boss } = await (await start(t)).as("E1");
  const padded = (size: number) => JSON.stringify(punchIn).padEnd(size, " ");
  assert.equal((await post("/api/time-entries", padded(10 * 1024))).status, 201);
  assert.equal((await post("/api/time-entries", padded(10 * 1024 + 1))).status, 413);
  const chunked = await send("/api/time-entries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: [padded(6 * 1024), " ".repeat(6 * 1024)],
  });
  assert.equal(chunked.status, 413);
  assert.equal((await boss.send("/api/snapshot")).body.recentEntries.length, 1);
});

// Two planned days, seen from the first one, after its only shift has started.
const planned: StoredDataset = {
  ...dataset,
  assignments: [
    ...dataset.assignments,
    {
      ...dataset.assignments[0],
      id: "A2",
      date: "2026-03-03",
      startsAt: "2026-03-03T09:00:00.000Z",
      endsAt: "2026-03-03T17:00:00.000Z",
    },
  ],
};
const tomorrow = "2026-03-03";

test("a simulation projects the plan and changes nothing", async (t) => {
  const { post, boss } = await (await start(t, { data: planned })).as("E1");
  await post("/api/time-entries", punchIn);
  const before = (await boss.send("/api/snapshot")).text;

  const baseline = await boss.post("/api/simulations", { date: tomorrow, absentEmployeeIds: [] });
  assert.equal(baseline.status, 200);
  assert.equal(baseline.body.asOf, NOW);
  assert.deepEqual(baseline.body.slots[0].people, [{ employeeId: "E1", name: "Ana", absent: false }]);
  assert.equal(baseline.body.slots[0].outcome, "covered");

  const { body } = await boss.post("/api/simulations", { date: tomorrow, absentEmployeeIds: ["E1", "E2"] });
  assert.deepEqual(body.totals, { newlyUncovered: 1, alreadyUncovered: 0, atLimit: 0, absencesApplied: 1 });
  assert.deepEqual(body.absencesWithoutEffect, [{ employeeId: "E2", name: "Bruno", reason: "not-planned" }]);

  const today = await boss.post("/api/simulations", { date: "2026-03-02", absentEmployeeIds: [] });
  assert.deepEqual([today.body.slots, today.body.excludedShifts.length], [[], 1]);

  assert.equal((await boss.send("/api/snapshot")).text, before);
  const again = await boss.post("/api/simulations", { date: tomorrow, absentEmployeeIds: [] });
  assert.equal(again.text, baseline.text);
});

test("invalid simulations are rejected", async (t) => {
  const { port, boss } = await start(t, { data: planned });
  const valid = { date: tomorrow, absentEmployeeIds: [] };
  const cases: [unknown, RegExp][] = [
    [{ absentEmployeeIds: [] }, /fecha válida/],
    [{ ...valid, date: 20260303 }, /fecha válida/],
    [{ ...valid, date: "03-03-2026" }, /fecha válida/],
    [{ ...valid, date: "2026-02-30" }, /fecha válida/],
    [{ ...valid, date: "2026-03-01" }, /debe estar entre/],
    [{ ...valid, date: "2026-03-04" }, /debe estar entre/],
    [{ date: tomorrow }, /deben ser una lista/],
    [{ ...valid, absentEmployeeIds: "E1" }, /deben ser una lista/],
    [{ ...valid, absentEmployeeIds: ["E1", "E1", "E1", "E1"] }, /más ausencias/],
    [{ ...valid, absentEmployeeIds: ["E9"] }, /Persona desconocida/],
    [{ ...valid, absentEmployeeIds: [1] }, /Persona desconocida/],
    [{ ...valid, asOf: NOW }, /no permitido: "asOf"/],
    ["{", /JSON no es válido/],
  ];
  for (const [value, message] of cases) {
    const { status, body } = await boss.post("/api/simulations", value);
    assert.equal(status, 400, JSON.stringify(value));
    assert.match(body.error, message);
  }
  const statusWith = async (headers: OutgoingHttpHeaders) =>
    (await boss.post("/api/simulations", valid, headers)).status;
  assert.equal(await statusWith({ "Content-Type": "text/plain" }), 415);
  assert.equal(await statusWith({ Origin: "http://evil.example" }), 403);
  assert.equal(await statusWith({ Host: `evil.example:${port}` }), 403);
  assert.equal((await boss.post("/api/simulations", JSON.stringify(valid).padEnd(10 * 1024 + 1, " "))).status, 413);
  assert.equal((await boss.send("/api/simulations", { method: "DELETE" })).status, 405);
});

test("an overview shows the person signed in and changes when they punch", async (t) => {
  const app = await start(t);
  const ana = await app.as("E1");
  const before = await ana.send("/api/me/overview");
  assert.equal(before.status, 200);
  assert.equal(before.body.utcOffsetMinutes, -180);
  assert.deepEqual(before.body.overview.employee, { id: "E1", name: "Ana", sectorName: "Warehouse" });
  assert.equal(before.body.overview.asOf, NOW);
  assert.equal(before.body.overview.suggestedPunch, "IN");
  assert.doesNotMatch(before.text, /Bruno|E2/);
  // The dataset already holds an OUT at 17:00, still in the future.
  assert.equal(before.body.overview.current.clockOutAt, null);

  await ana.post("/api/time-entries", punchIn);
  const { overview } = (await ana.send("/api/me/overview")).body;
  assert.deepEqual(
    [overview.suggestedPunch, overview.current.state, overview.current.clockInAt, overview.current.lateMinutes],
    ["OUT", "present", NOW, 60],
  );

  const bruno = await app.as("E2");
  const other = (await bruno.send("/api/me/overview")).body.overview;
  assert.deepEqual([other.employee.id, other.current, other.suggestedPunch], ["E2", null, null]);
});

test("nobody can punch for, or read the overview of, someone else", async (t) => {
  const { as, boss } = await start(t);
  const bruno = await as("E2");
  assert.equal((await bruno.post("/api/time-entries", { ...punchIn, employeeId: "E1" })).status, 400);
  assert.equal((await bruno.post("/api/time-entries?employeeId=E1", punchIn)).body.entry.employeeId, "E2");
  assert.equal((await bruno.send("/api/me/overview?employeeId=E1")).body.overview.employee.id, "E2");
  assert.equal((await bruno.send("/api/employees/E1/overview")).status, 404);
  const { recentEntries } = (await boss.send("/api/snapshot")).body;
  assert.deepEqual(recentEntries.map((entry: { employeeId: string }) => entry.employeeId), ["E2"]);
});

test("without a valid session there is no punch and no overview", async (t) => {
  const { send, post, boss } = await start(t);
  for (const headers of [{}, { Cookie: "turnos_session=" }, { Cookie: "turnos_session=made-up" }, { Cookie: "other=1" }]) {
    assert.equal((await send("/api/me/overview", { headers })).status, 401);
    assert.equal((await post("/api/time-entries", punchIn, headers)).status, 401);
  }
  assert.deepEqual((await boss.send("/api/snapshot")).body.recentEntries, []);
});

test("the session cookie is not readable by scripts and hides nothing", async (t) => {
  const { signIn } = await start(t);
  const [first, second] = [await signIn("E1"), await signIn("E1")];
  assert.match(
    first.headers["set-cookie"]?.[0] ?? "",
    /^turnos_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/$/,
  );
  assert.notEqual(cookieOf(first), cookieOf(second));
  assert.deepEqual(first.body, { employeeId: "E1" });
});

test("a wrong PIN, an unknown employee and one without a PIN look the same", async (t) => {
  const { signIn } = await start(t);
  const results = [await signIn("E1", WRONG_PIN), await signIn("E9", WRONG_PIN), await signIn("E3", WRONG_PIN)];
  for (const { status, text, headers } of results) {
    assert.deepEqual([status, text], [401, results[0].text]);
    assert.equal(headers["set-cookie"], undefined);
  }
});

test("five failures lock the person for five real minutes, also after a restart", async (t) => {
  const { signIn, real, repository, boss } = await start(t);
  for (let index = 0; index < 4; index++) assert.equal((await signIn("E1", WRONG_PIN)).status, 401);
  const fifth = await signIn("E1", WRONG_PIN);
  assert.deepEqual([fifth.status, fifth.headers["retry-after"]], [429, "300"]);
  assert.equal((await signIn("E1")).status, 429);
  assert.equal((await signIn("E2")).status, 201, "others are not affected");

  await boss.post("/api/clock", { action: "jump", to: "2026-03-02T16:00:00Z" });
  assert.equal((await signIn("E1")).status, 429, "simulated time does not count");

  const restarted = await start(t, { repository, real });
  real.now += 5 * MINUTE - 1;
  const almost = await restarted.signIn("E1");
  assert.deepEqual([almost.status, almost.headers["retry-after"]], [429, "1"]);
  real.now += 1;
  assert.equal((await restarted.signIn("E1", WRONG_PIN)).status, 401, "the count starts again");
  assert.equal((await restarted.signIn("E1")).status, 201);
});

test("a correct PIN clears earlier failures", async (t) => {
  const { signIn } = await start(t);
  for (let round = 0; round < 2; round++) {
    for (let index = 0; index < 4; index++) assert.equal((await signIn("E1", WRONG_PIN)).status, 401);
    assert.equal((await signIn("E1")).status, 201);
  }
});

test("parallel attempts cannot exceed the limit", async (t) => {
  const { signIn } = await start(t);
  const statuses = await Promise.all(Array.from({ length: 12 }, async () => (await signIn("E1", WRONG_PIN)).status));
  assert.equal(statuses.filter((status) => status === 401).length, 4);
  assert.equal(statuses.filter((status) => status === 429).length, 8);
  assert.equal((await signIn("E1")).status, 429);
});

test("a session lasts five real minutes from sign-in or the last punch", async (t) => {
  const { as, real } = await start(t);
  const ana = await as("E1");
  const status = async () => (await ana.send("/api/me/overview")).status;
  real.now += 4 * MINUTE;
  assert.equal(await status(), 200);
  assert.equal((await ana.post("/api/time-entries", punchIn)).status, 201);
  real.now += 5 * MINUTE - 1;
  assert.equal(await status(), 200, "the punch extended it");
  real.now += 1;
  assert.equal(await status(), 401, "reading did not");
  assert.equal((await ana.post("/api/time-entries", punchIn)).status, 401);
});

test("signing out ends the session and clears the cookie", async (t) => {
  const { as, send } = await start(t);
  const ana = await as("E1");
  const foreign = { Origin: "http://evil.example" };
  assert.equal((await ana.send("/api/sessions/current", { method: "DELETE", headers: foreign })).status, 403);
  assert.equal((await ana.send("/api/me/overview")).status, 200);
  const { status, headers } = await ana.send("/api/sessions/current", { method: "DELETE" });
  assert.equal(status, 200);
  assert.match(headers["set-cookie"]?.[0] ?? "", /^turnos_session=; Max-Age=0; HttpOnly/);
  assert.equal((await ana.send("/api/me/overview")).status, 401);
  assert.equal((await send("/api/sessions/current", { method: "DELETE" })).status, 200);
});

test("signing in replaces the previous session of that browser only", async (t) => {
  const { as, signIn, send } = await start(t);
  const [ana, elsewhere] = [await as("E1"), await as("E1")];
  assert.equal((await signIn("E2", WRONG_PIN, { Cookie: ana.cookie })).status, 401);
  assert.equal((await ana.send("/api/me/overview")).status, 200, "a failed sign-in replaces nothing");

  const replaced = await signIn("E2", PINS.E2, { Cookie: ana.cookie });
  assert.equal((await ana.send("/api/me/overview")).status, 401);
  assert.equal((await elsewhere.send("/api/me/overview")).status, 200);
  const { body } = await send("/api/me/overview", { headers: { Cookie: cookieOf(replaced) } });
  assert.equal(body.overview.employee.id, "E2");
});

test("replacing a PIN closes the sessions opened with the old one", async (t) => {
  const { as, repository } = await start(t);
  const [ana, bruno] = [await as("E1"), await as("E2")];
  const [, [, other]] = employeeHashes;
  repository.savePinHashes([[employee("E1"), other]]);
  assert.equal((await ana.send("/api/me/overview")).status, 401);
  assert.equal((await bruno.send("/api/me/overview")).status, 200);
});

test("manual punches are still there after a restart", async (t) => {
  const { as, repository, boss } = await start(t);
  await (await as("E1")).post("/api/time-entries", punchIn);
  const { send } = await start(t, { repository });
  const { recentEntries, snapshot } = (await boss.send("/api/snapshot")).body;
  assert.deepEqual([recentEntries.length, snapshot.totals.present], [1, 1]);
});

test("no response or log contains a PIN or a hash", async (t) => {
  const logs = (["log", "info", "warn", "error"] as const).map((name) => t.mock.method(console, name, () => {}));
  const { signIn, as, send, boss } = await start(t);
  const ana = await as("E1");
  const results = [
    await signIn("E1"),
    await signIn("E1", WRONG_PIN),
    await ana.post("/api/time-entries", punchIn),
    await ana.post("/api/sessions", { employeeId: "E1", pin: PINS.E1, extra: 1 }),
    await ana.send("/api/me/overview"),
    await send("/api/employees"),
    await boss.send("/api/snapshot"),
    await ana.send("/api/sessions/current", { method: "DELETE" }),
  ];
  for (const { text } of results) {
    assert.doesNotMatch(text, /"(pin|hash|salt|token|credential|failures|lockedUntil)"/i);
    assert.equal(text.includes(PINS.E1), false);
  }
  assert.equal(logs.reduce((total, log) => total + log.mock.callCount(), 0), 0);
});

test("past days are judged by local time", async (t) => {
  const { boss } = await start(t, { data: planned });
  const statusAt = async (to: string) => {
    await boss.post("/api/clock", { action: "jump", to });
    return boss.post("/api/simulations", { date: "2026-03-02", absentEmployeeIds: [] });
  };
  // Midnight in UTC-3 is 03:00 UTC.
  assert.equal((await statusAt("2026-03-03T02:59:00Z")).status, 200);
  const past = await statusAt("2026-03-03T03:00:00Z");
  assert.equal(past.status, 400);
  assert.match(past.body.error, /ya pasó/);
});

test("unknown paths give 404 and ground truth is not reachable", async (t) => {
  const { send, boss } = await start(t);
  const paths = [
    "/nothing",
    "/api/time-entries/T1",
    "/ground-truth.json",
    "/api/ground-truth",
    "/data/ground-truth.json",
    "/../data/ground-truth.json",
    "/../../data/ground-truth.json",
    "/..%2f..%2fdata%2fground-truth.json",
    "//data/ground-truth.json",
    "/main.ts",
  ];
  for (const path of paths) {
    const { status, body } = await send(path);
    assert.equal(status, 404, path);
    assert.deepEqual(body, { error: "No encontrado" });
  }
  const { text } = await boss.send("/api/snapshot");
  assert.doesNotMatch(text, /ground|absent|missingIn|duplicated/i);
});

test("wrong methods give 405 and entries cannot be edited or deleted", async (t) => {
  const { send } = await start(t);
  for (const [method, path, allow] of [
    ["GET", "/api/time-entries", "POST"],
    ["PUT", "/api/time-entries", "POST"],
    ["PATCH", "/api/time-entries", "POST"],
    ["DELETE", "/api/time-entries", "POST"],
    ["GET", "/api/clock", "POST"],
    ["GET", "/api/simulations", "POST"],
    ["POST", "/api/snapshot", "GET, HEAD"],
    ["POST", "/api/me/overview", "GET, HEAD"],
    ["DELETE", "/api/me/overview", "GET, HEAD"],
    ["GET", "/api/sessions", "POST"],
    ["GET", "/api/sessions/current", "DELETE"],
    ["POST", "/", "GET, HEAD"],
  ]) {
    const { status, headers } = await send(path, { method });
    assert.equal(status, 405, `${method} ${path}`);
    assert.equal(headers.allow, allow);
  }
});

test("foreign hosts are rejected", async (t) => {
  const { port, boss } = await start(t);
  for (const host of ["evil.example", `evil.example:${port}`, "localhost.evil.example", "127.0.0.1.evil.example"]) {
    assert.equal((await boss.send("/api/snapshot", { headers: { Host: host } })).status, 403, host);
  }
  assert.equal((await boss.send("/api/snapshot", { headers: { Host: `localhost:${port}` } })).status, 200);
});

test("cross-origin POSTs are rejected", async (t) => {
  const { port, as } = await start(t);
  const { post } = await as("E1");
  const statusWith = async (headers: OutgoingHttpHeaders) =>
    (await post("/api/time-entries", punchIn, headers)).status;
  assert.equal(await statusWith({ Origin: "http://evil.example" }), 403);
  assert.equal(await statusWith({ Origin: "null" }), 403);
  assert.equal(await statusWith({ Origin: `http://127.0.0.1:${port + 1}` }), 403);
  assert.equal(await statusWith({ "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await statusWith({ "Sec-Fetch-Site": "same-site" }), 403);
  assert.equal(await statusWith({ Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" }), 201);
});

test("static files are served with a strict content security policy", async (t) => {
  const { boss } = await start(t);
  for (const [path, type] of [
    ["/", "text/html"],
    ["/styles.css", "text/css"],
    ["/app.js", "text/javascript"],
    ["/shared.js", "text/javascript"],
    ["/clock", "text/html"],
    ["/clock.js", "text/javascript"],
    ["/simulator", "text/html"],
    ["/simulator.js", "text/javascript"],
  ]) {
    const { status, headers, text } = await boss.send(path);
    assert.equal(status, 200);
    assert.equal(headers["content-type"], `${type}; charset=utf-8`);
    assert.match(headers["content-security-policy"] as string, /default-src 'none'; script-src 'self'/);
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.ok(text.length > 0);
  }
  const head = await boss.send("/", { method: "HEAD" });
  assert.deepEqual([head.status, head.text], [200, ""]);
});

test("unexpected failures give a plain 500 without details", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const failing = (): never => {
    throw new Error("secret detail");
  };
  const clock: SimulatedClock = {
    now: failing,
    state: failing,
    pause: failing,
    resume: failing,
    setSpeed: failing,
    jump: failing,
  };
  const { boss } = await start(t, { clock });
  const { status, body } = await boss.send("/api/snapshot");
  assert.equal(status, 500);
  assert.deepEqual(body, { error: "Error interno del servidor" });
  assert.equal(logged.mock.callCount(), 1);
});

test("the panel starts five minutes into the first shift after two days", () => {
  const [first] = dataset.assignments;
  const later = (id: string, startsAt: string, endsAt: string) => ({ ...first, id, startsAt, endsAt });
  const assignments = [
    first,
    later("A2", "2026-03-04T17:00:00.000Z", "2026-03-05T01:00:00.000Z"),
    later("A3", "2026-03-04T09:00:00.000Z", "2026-03-04T17:00:00.000Z"),
  ];
  assert.equal(new Date(getInitialInstant(assignments)).toISOString(), "2026-03-04T09:05:00.000Z");
  assert.equal(new Date(getInitialInstant([first])).toISOString(), "2026-03-02T09:05:00.000Z");
  assert.throws(() => getPlannedRange([]), /no assignments/);

  const startWith = (manual: string | null) => new Date(getStartInstant([first], manual)).toISOString();
  assert.equal(startWith(null), "2026-03-02T09:05:00.000Z");
  assert.equal(startWith("2026-03-02T09:01:00.000Z"), "2026-03-02T09:05:00.000Z");
  assert.equal(startWith("2026-03-02T12:00:00.000Z"), "2026-03-02T12:00:00.000Z");
});

test("a manual punch replaces the dataset's later punches for that shift only", async (t) => {
  const nextDay = { ...dataset.assignments[0], id: "A2", date: "2026-03-03", startsAt: "2026-03-03T09:00:00.000Z", endsAt: "2026-03-03T17:00:00.000Z" };
  const entry = (id: string, type: "IN" | "OUT", occurredAt: string) => ({ id, employeeId: "E1", type, occurredAt, source: "test-clock" });
  const data: StoredDataset = {
    ...dataset,
    assignments: [...dataset.assignments, nextDay],
    timeEntries: [
      entry("T1", "IN", "2026-03-02T10:30:00.000Z"),
      entry("T2", "OUT", "2026-03-02T16:30:00.000Z"),
      entry("T3", "IN", "2026-03-03T09:00:00.000Z"),
    ],
  };
  const { post, boss } = await (await start(t, { data })).as("E1");
  await post("/api/time-entries", punchIn);

  await boss.post("/api/clock", { action: "jump", to: "2026-03-02T16:45:00Z" });
  const [person] = (await boss.send("/api/snapshot")).body.snapshot.sectors[0].people;
  assert.deepEqual([person.state, person.clockInAt, person.needsReview], ["present", NOW, false]);

  await boss.post("/api/clock", { action: "jump", to: "2026-03-03T10:00:00Z" });
  const { recentEntries } = (await boss.send("/api/snapshot")).body;
  assert.deepEqual(recentEntries.map((recent: { id: string }) => recent.id).slice(0, 1), ["T3"]);
  assert.equal(data.timeEntries.length, 3, "the source dataset is not modified");
});
