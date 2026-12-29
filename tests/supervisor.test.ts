import assert from "node:assert/strict";
import { test } from "node:test";
import type { StoredDataset } from "../src/storage/repository.ts";
import { createRoutes } from "../src/server/app.ts";
import { getPlannedRange, getStartInstant } from "../src/server/plan-range.ts";
import { createSimulatedClock } from "../src/server/simulated-clock.ts";
import { cookieOf, startApp } from "./app-helper.ts";
import {
  PINS,
  SUPERVISOR_PINS,
  WRONG_SUPERVISOR_PIN,
  dataset,
  hashCheaply,
  supervisor,
} from "./fixtures.ts";

const MINUTE = 60_000;
const REASON = "Olvidó fichar la salida";

// Three planned mornings of E1, in UTC-3. The first has only an IN, the second nothing.
const day = (id: string, date: string) => ({
  ...dataset.assignments[0],
  id,
  date,
  startsAt: `${date}T09:00:00.000Z`,
  endsAt: `${date}T17:00:00.000Z`,
});
const punch = (id: string, employeeId: string, type: "IN" | "OUT", occurredAt: string) => ({
  id,
  employeeId,
  type,
  occurredAt,
  source: "test-clock",
});
const data: StoredDataset = {
  ...dataset,
  assignments: [day("A1", "2026-03-02"), day("A2", "2026-03-03"), day("A3", "2026-03-04")],
  timeEntries: [
    punch("T1", "E1", "IN", "2026-03-02T09:00:00.000Z"),
    punch("T2", "E2", "IN", "2026-03-02T12:00:00.000Z"),
    punch("T3", "E1", "IN", "2026-03-04T09:00:00.000Z"),
    punch("T4", "E1", "OUT", "2026-03-04T17:00:00.000Z"),
  ],
};
const LATER = "2026-03-04T12:00:00.000Z";

async function start(t: Parameters<typeof startApp>[0], options: Parameters<typeof startApp>[1] = {}) {
  const clock = createSimulatedClock({
    ...getPlannedRange(data.assignments),
    startAt: Date.parse(LATER),
    paused: true,
    realNow: () => 0,
  });
  const app = await startApp(t, { data, clock, ...options });
  const open = async (assignmentId: string) => (await app.boss.send(`/api/review/shift?assignmentId=${assignmentId}`)).body;
  /** Corrects the shift as it is now. */
  const correct = async (assignmentId: string, change: object, client = app.boss) => {
    const { revision } = await open(assignmentId);
    return client.post("/api/corrections", { assignmentId, revision, reason: REASON, ...change });
  };
  const listed = async (query = "") =>
    (await app.boss.send(`/api/review${query}`)).body.items.map((item: { id: string }) => item.id);
  return { ...app, clock, open, correct, listed };
}
const addOut = { action: "ADD", type: "OUT", time: "2026-03-02T14:30" };

/** Who may use each route. A route missing here, or here but gone, fails the test. */
const ACCESS: Record<string, "public" | "employee" | "supervisor" | "supervisor-pin" | "page"> = {
  "GET /": "page",
  "GET /simulator": "page",
  "GET /review": "page",
  "GET /supervisor": "public",
  "GET /clock": "public",
  "GET /styles.css": "public",
  "GET /app.js": "public",
  "GET /simulator.js": "public",
  "GET /review.js": "public",
  "GET /supervisor.js": "public",
  "GET /supervisor-session.js": "public",
  "GET /clock.js": "public",
  "GET /shared.js": "public",
  "GET /api/employees": "public",
  "GET /api/supervisors": "public",
  "POST /api/sessions": "public",
  "DELETE /api/sessions/current": "public",
  "POST /api/sessions/current/pin": "supervisor",
  "GET /api/supervisors/me": "supervisor",
  "GET /api/me/overview": "employee",
  "POST /api/time-entries": "employee",
  "GET /api/snapshot": "supervisor",
  "POST /api/clock": "supervisor-pin",
  "POST /api/simulations": "supervisor",
  "GET /api/review": "supervisor",
  "GET /api/review/shift": "supervisor",
  "GET /api/review/shifts": "supervisor",
  "POST /api/corrections/preview": "supervisor",
  "POST /api/corrections": "supervisor-pin",
};

test("every route is open to the intended roles only", async (t) => {
  const app = await start(t);
  const { routes } = createRoutes({ repository: app.repository, clock: app.clock, utcOffsetMinutes: -180 });
  const existing = [...routes].flatMap(([path, route]) =>
    (["GET", "POST", "DELETE"] as const).filter((method) => route[method]).map((method) => `${method} ${path}`),
  );
  assert.deepEqual(existing.sort(), Object.keys(ACCESS).sort());

  for (const [name, access] of Object.entries(ACCESS)) {
    const [method, path] = name.split(" ");
    // An empty body never does anything, so a 400 shows that access was granted.
    const call = async (client: { send: typeof app.send }) => {
      const headers = { "Content-Type": "application/json" };
      const { status, body } = await client.send(path, { method, ...(method === "POST" && { headers, body: "{}" }) });
      return `${status}${body?.code ? ` ${body.code}` : ""}`;
    };
    const isOpen = (result: string) => /^(200|400|404)$/.test(result);

    const [anonymous, asEmployee] = [await call(app), await call(await app.as("E1"))];
    const fresh = await call(await app.asSupervisor("SUP-002"));
    const old = await app.asSupervisor("SUP-002");
    app.real.now += 10 * MINUTE;
    const stale = await call(old);

    if (access === "public") {
      assert.ok(isOpen(anonymous) && isOpen(asEmployee), name);
    } else if (access === "page") {
      assert.deepEqual([anonymous, asEmployee], ["303", "303"], name);
      assert.ok(isOpen(fresh) && isOpen(stale), name);
    } else if (access === "employee") {
      assert.deepEqual([anonymous, fresh, stale], ["401 session_required", "403 employee_required", "403 employee_required"], name);
      assert.ok(isOpen(asEmployee), name);
    } else {
      assert.deepEqual([anonymous, asEmployee], ["401 session_required", "403 supervisor_required"], name);
      assert.ok(isOpen(fresh), `${name}: ${fresh}`);
      if (access === "supervisor") assert.ok(isOpen(stale), name);
      else assert.equal(stale, "403 pin_required", name);
    }
  }
});

test("pages lead to the sign-in page and back, and nowhere else", async (t) => {
  const { send, boss } = await start(t);
  for (const path of ["/", "/simulator", "/review"]) {
    const { status, headers } = await send(`${path}?return=//evil.example`);
    assert.deepEqual([status, headers.location], [303, `/supervisor?return=${path}`]);
    const back = await boss.send(`/supervisor?return=${path}`);
    assert.deepEqual([back.status, back.headers.location], [303, path]);
  }
  for (const target of [
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
    "/%2f/evil.example",
    "javascript:alert(1)",
    "/review/../..//evil.example",
    "/review%0d%0aSet-Cookie:a=b",
    "/clock",
    "/api/snapshot",
    "",
  ]) {
    const { status, headers } = await boss.send(`/supervisor?return=${target}`);
    assert.deepEqual([status, headers.location], [303, "/"], target);
  }
  assert.equal((await send("/supervisor?return=//evil.example")).status, 200);
});

test("public lists hold names only", async (t) => {
  const { send } = await start(t);
  const { body } = await send("/api/supervisors");
  assert.deepEqual(body, [
    { id: "SUP-001", name: "Sonia Vega" },
    { id: "SUP-002", name: "Tomás Ríos" },
  ]);
  for (const person of (await send("/api/employees")).body) {
    assert.deepEqual(Object.keys(person), ["id", "name", "sectorName"]);
  }
});

test("supervisors sign in with 6 digits, with the same cookie and lock as employees", async (t) => {
  const { signInSupervisor, signIn, post } = await start(t);
  const signedIn = await signInSupervisor("SUP-001");
  assert.match(signedIn.headers["set-cookie"]?.[0] ?? "", /^turnos_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.deepEqual(signedIn.body, { supervisorId: "SUP-001" });
  assert.equal((await signInSupervisor("SUP-001", "1234")).status, 400);
  assert.equal((await signIn("E1", SUPERVISOR_PINS["SUP-001"])).status, 400);
  assert.equal((await post("/api/sessions", { employeeId: "E1", supervisorId: "SUP-001", pin: PINS.E1 })).status, 400);

  const rejected = await signInSupervisor("SUP-002", WRONG_SUPERVISOR_PIN);
  const unknown = await signInSupervisor("SUP-999", WRONG_SUPERVISOR_PIN);
  assert.deepEqual([rejected.status, rejected.text], [401, unknown.text]);
  for (let index = 0; index < 3; index++) await signInSupervisor("SUP-002", WRONG_SUPERVISOR_PIN);
  const locked = await signInSupervisor("SUP-002", WRONG_SUPERVISOR_PIN);
  assert.deepEqual([locked.status, locked.headers["retry-after"]], [429, "300"]);
  assert.equal((await signInSupervisor("SUP-002")).status, 429);
  assert.equal((await signInSupervisor("SUP-001")).status, 201);
});

test("a supervisor session ends after 8 real hours, whatever is done meanwhile", async (t) => {
  const { boss, real } = await start(t);
  const pin = SUPERVISOR_PINS["SUP-001"];
  real.now += 8 * 60 * MINUTE - 1;
  assert.equal((await boss.post("/api/sessions/current/pin", { pin })).status, 200);
  assert.equal((await boss.send("/api/snapshot")).status, 200);
  real.now += 1;
  assert.equal((await boss.send("/api/snapshot")).status, 401);
});

test("changes need a PIN entered in the last 10 real minutes", async (t) => {
  const { boss, real, correct, listed } = await start(t);
  const pin = SUPERVISOR_PINS["SUP-001"];
  const pause = async () => {
    const { status, body } = await boss.post("/api/clock", { action: "pause" });
    return [status, body.code];
  };
  real.now += 10 * MINUTE - 1;
  assert.deepEqual(await pause(), [200, undefined]);
  real.now += 1;
  assert.deepEqual(await pause(), [403, "pin_required"]);
  const refused = await correct("A1", addOut);
  assert.deepEqual([refused.status, refused.body.code], [403, "pin_required"]);
  assert.ok((await listed()).includes("A1"));

  const wrong = await boss.post("/api/sessions/current/pin", { pin: WRONG_SUPERVISOR_PIN });
  assert.deepEqual([wrong.status, wrong.body.code], [403, "wrong_pin"]);
  assert.deepEqual(await pause(), [403, "pin_required"]);
  assert.equal((await boss.post("/api/sessions/current/pin", { pin })).status, 200);
  assert.deepEqual(await pause(), [200, undefined]);
  assert.equal((await correct("A1", addOut)).status, 201);

  for (let index = 0; index < 5; index++) await boss.post("/api/sessions/current/pin", { pin: WRONG_SUPERVISOR_PIN });
  assert.equal((await boss.post("/api/sessions/current/pin", { pin })).status, 429);
});

test("replacing a supervisor's PIN closes their session", async (t) => {
  const { boss, repository } = await start(t);
  repository.savePinHashes([[supervisor("SUP-001"), await hashCheaply("555444")]]);
  assert.equal((await boss.send("/api/snapshot")).status, 401);
});

test("the clock-in page leaves a supervisor's session alone", async (t) => {
  const { boss, as } = await start(t);
  const signOut = (client: { send: typeof boss.send }) =>
    client.send("/api/sessions/current?role=employee", { method: "DELETE" });
  assert.deepEqual((await signOut(boss)).body, { signedOut: false });
  assert.equal((await boss.send("/api/supervisors/me")).body.name, "Sonia Vega");
  const ana = await as("E1");
  assert.deepEqual((await signOut(ana)).body, { signedOut: true });
  assert.equal((await ana.send("/api/me/overview")).status, 401);
});

test("the review covers the last seven days by default and any range on request", async (t) => {
  const { boss, listed } = await start(t);
  const { body } = await boss.send("/api/review");
  assert.deepEqual([body.from, body.to], ["2026-02-26", "2026-03-04"]);
  assert.deepEqual(body.items.map((item: { id: string; issues: string[] }) => [item.id, ...item.issues]), [
    ["A2", "absence"],
    ["T2", "unmatched"],
    ["A1", "missing-out"],
  ]);
  assert.deepEqual(await listed("?from=2026-03-03&to=2026-03-03"), ["A2"]);
  assert.equal((await boss.send("/api/review?from=2026-03-04&to=2026-03-03")).status, 400);
  assert.equal((await boss.send("/api/review?from=2026-02-30")).status, 400);
});

test("any started shift can be found by person and date", async (t) => {
  const { boss } = await start(t);
  const find = async (employeeId: string, date: string) =>
    (await boss.send(`/api/review/shifts?employeeId=${employeeId}&date=${date}`)).body.shifts?.length;
  assert.equal(await find("E1", "2026-03-04"), 1);
  assert.equal(await find("E2", "2026-03-04"), 0);
  assert.equal(await find("E9", "2026-03-04"), undefined);
  await boss.post("/api/clock", { action: "jump", to: "2026-03-02T12:00:00Z" });
  assert.equal(await find("E1", "2026-03-04"), 0);
});

test("a forgotten OUT added by a supervisor gives the worked time everywhere", async (t) => {
  const { as, boss, correct, open, listed, repository } = await start(t);
  const { revision } = await open("A1");
  const preview = await boss.post("/api/corrections/preview", { ...addOut, assignmentId: "A1", revision });
  assert.deepEqual([preview.body.before.workedMinutes, preview.body.after.workedMinutes], [null, 510]);
  assert.equal(repository.getCorrections().length, 0, "a preview saves nothing");

  const saved = await correct("A1", { ...addOut, reason: `  ${REASON}  ` });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.correction.reason, REASON);
  assert.ok(!(await listed()).includes("A1"));

  const { overview } = (await (await as("E1")).send("/api/me/overview")).body;
  const [monday] = overview.week[0].shifts;
  assert.deepEqual([monday.status, monday.workedMinutes, monday.overtimeMinutes], ["completed", 510, 30]);
  assert.equal(overview.totals.workedMinutes, 510);

  await boss.post("/api/clock", { action: "jump", to: "2026-03-02T17:45:00Z" });
  const { snapshot, recentEntries } = (await boss.send("/api/snapshot")).body;
  assert.deepEqual(snapshot.sectors[0].people, [], "finished, so no longer waiting for an OUT");
  assert.deepEqual([recentEntries[0].source, recentEntries[0].type], ["correction", "OUT"]);
});

test("replacing and voiding keep the original in the history", async (t) => {
  const { correct, open, listed, boss } = await start(t);
  assert.equal((await correct("A1", { action: "REPLACE", entryId: "T1", time: "2026-03-02T06:30" })).status, 201);
  const [replacement] = (await open("A1")).punches;
  assert.deepEqual([replacement.occurredAt, replacement.source], ["2026-03-02T09:30:00.000Z", "correction"]);
  // The correcting punch can be corrected too.
  assert.equal((await correct("A1", { action: "VOID", entryId: replacement.id })).status, 201);
  const { punches, corrections, conclusion } = await open("A1");
  assert.deepEqual([punches, conclusion.status], [[], "absent"]);
  assert.deepEqual(
    corrections.map((item: { action: string; original: { occurredAt: string } }) => [item.action, item.original.occurredAt]),
    [["REPLACE", "2026-03-02T09:00:00.000Z"], ["VOID", "2026-03-02T09:30:00.000Z"]],
  );
  assert.deepEqual([corrections[0].supervisorName, corrections[0].reason, corrections[0].simulatedAt], ["Sonia Vega", REASON, LATER]);

  const voided = await boss.post("/api/corrections", { action: "VOID", entryId: "T2", reason: REASON });
  assert.equal(voided.status, 201);
  assert.ok(!(await listed()).includes("T2"));
  const found = await boss.send("/api/review/shifts?employeeId=E2&date=2026-03-02");
  assert.equal(found.body.voidedWithoutShift[0].original.occurredAt, "2026-03-02T12:00:00.000Z");
});

test("a confirmed shift returns to the list when its punches change", async (t) => {
  const { correct, listed } = await start(t);
  assert.equal((await correct("A2", { action: "CONFIRM" })).status, 201);
  assert.ok(!(await listed()).includes("A2"));
  assert.equal((await correct("A2", { action: "CONFIRM" })).body.code, "nothing-to-confirm");
  assert.equal((await correct("A2", { action: "ADD", type: "IN", time: "2026-03-03T06:00" })).status, 201);
  assert.ok((await listed()).includes("A2"));
});

test("invalid corrections save nothing", async (t) => {
  const { correct, boss, repository } = await start(t);
  const cases: [string, object, number, RegExp][] = [
    ["A1", { ...addOut, reason: undefined }, 400, /motivo/],
    ["A1", { ...addOut, reason: "  abc  " }, 400, /motivo/],
    ["A1", { ...addOut, reason: "x".repeat(301) }, 400, /motivo/],
    ["A1", { ...addOut, action: "ERASE" }, 400, /acción/],
    ["A1", { ...addOut, action: "toString" }, 400, /acción/],
    ["A1", { ...addOut, type: "BREAK" }, 400, /tipo/],
    ["A1", { ...addOut, time: undefined }, 400, /Falta el campo "time"/],
    ["A1", { ...addOut, time: 5 }, 400, /no son válidos/],
    ["A1", { ...addOut, entryId: "T1" }, 400, /"entryId" no corresponde/],
    ["A1", { ...addOut, supervisorId: "SUP-002" }, 400, /no permitido/],
    ["A1", { ...addOut, time: "2026-03-04T09:01" }, 400, /posterior a la hora actual/],
    ["A1", { ...addOut, time: "2026-03-02T19:00" }, 400, /margen del turno/],
    ["A1", { ...addOut, time: "2026-03-03T14:00" }, 409, /otro turno/],
    ["A1", { ...addOut, type: "IN" }, 409, /ya tiene un fichaje/],
    ["A1", { ...addOut, assignmentId: "nope" }, 409, /turno no existe/],
    ["A1", { ...addOut, assignmentId: null }, 400, /Falta indicar el turno/],
    ["A1", { ...addOut, revision: "old" }, 409, /cambió/],
    ["A1", { action: "VOID", entryId: "T2" }, 409, /no existe o ya no corresponde/],
    ["A3", { action: "VOID", entryId: "T4" }, 409, /no existe o ya no corresponde/],
    ["A1", { action: "VOID", entryId: "T1", assignmentId: null }, 409, /no existe o ya no corresponde/],
  ];
  for (const [assignmentId, change, status, message] of cases) {
    const result = await correct(assignmentId, change);
    assert.equal(result.status, status, `${JSON.stringify(change)}: ${result.text}`);
    assert.match(result.body.error, message);
  }
  assert.deepEqual([repository.getCorrections(), repository.getTimeEntries().length], [[], 4]);
  assert.equal((await boss.send("/api/corrections", { method: "DELETE" })).status, 405);
});

test("of several corrections of the same punch at once, only one is saved", async (t) => {
  const { asSupervisor, boss, open, repository } = await start(t);
  const other = await asSupervisor("SUP-002");
  const { revision } = await open("A1");
  const results = await Promise.all(
    [boss, other, boss, other].map((client, index) =>
      client.post("/api/corrections", {
        action: "REPLACE",
        assignmentId: "A1",
        entryId: "T1",
        time: `2026-03-02T06:1${index}`,
        revision,
        reason: REASON,
      }),
    ),
  );
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409, 409, 409]);
  assert.equal(repository.getCorrections().length, 1);
  const late = await other.post("/api/corrections", { ...addOut, assignmentId: "A1", revision, reason: REASON });
  assert.deepEqual([late.status, late.body.code], [409, "stale"]);
});

test("a corrected shift drops the clock punches still to come, which are never shown", async (t) => {
  const { correct, open, repository } = await start(t);
  assert.doesNotMatch(JSON.stringify(await open("A3")), /T4|2026-03-04T17:00:00.000Z","source/);
  assert.equal((await correct("A3", { action: "REPLACE", entryId: "T3", time: "2026-03-04T06:20" })).status, 201);
  assert.deepEqual(repository.getTimeEntries().map(({ id }) => id), ["T1", "T2", "CORR-000001"]);
});

test("after moving the clock back, later punches stay hidden in the history", async (t) => {
  const { correct, open, boss } = await start(t);
  assert.equal((await correct("A1", addOut)).status, 201);
  await boss.post("/api/clock", { action: "jump", to: "2026-03-02T12:00:00Z" });
  const { punches, corrections } = await open("A1");
  assert.equal(punches.length, 1);
  assert.equal(corrections[0].corrected.occurredAt, null);
});

test("the clock restarts no earlier than the latest correction", async (t) => {
  const { correct, repository } = await start(t);
  assert.equal((await correct("A1", addOut)).status, 201);
  const latest = repository.getLatestRecordedInstant();
  assert.equal(latest, LATER);
  assert.ok(getStartInstant(data.assignments, latest) >= Date.parse(LATER));
});

test("employees see their own corrections, with reason and supervisor, and nobody else's", async (t) => {
  const { as, boss, correct } = await start(t);
  await correct("A1", { action: "REPLACE", entryId: "T1", time: "2026-03-02T06:30" });
  await boss.post("/api/corrections", { action: "VOID", entryId: "T2", reason: "Motivo de Bruno" });

  const ana = await (await as("E1")).send("/api/me/overview");
  assert.equal(ana.body.corrections.length, 1);
  const { action, date, original, corrected, reason, supervisorName } = ana.body.corrections[0];
  assert.deepEqual([action, date, reason, supervisorName], ["REPLACE", "2026-03-02", REASON, "Sonia Vega"]);
  assert.deepEqual([original.occurredAt, corrected.occurredAt], ["2026-03-02T09:00:00.000Z", "2026-03-02T09:30:00.000Z"]);
  assert.doesNotMatch(ana.text, /Bruno|E2|T2|SUP-/);

  const bruno = await (await as("E2")).send("/api/me/overview");
  assert.deepEqual(bruno.body.corrections.map((item: { reason: string }) => item.reason), ["Motivo de Bruno"]);
  assert.doesNotMatch(bruno.text, /Ana|"A1"|Olvid/);
});

test("supervisor responses and logs hold no PIN or hash", async (t) => {
  const logs = (["log", "info", "warn", "error"] as const).map((name) => t.mock.method(console, name, () => {}));
  const { boss, send, signInSupervisor, correct } = await start(t);
  const pin = SUPERVISOR_PINS["SUP-001"];
  const signedIn = await signInSupervisor("SUP-001");
  const results = [
    signedIn,
    await signInSupervisor("SUP-001", WRONG_SUPERVISOR_PIN),
    await boss.post("/api/sessions/current/pin", { pin }),
    await boss.post("/api/sessions/current/pin", { pin, extra: 1 }),
    await correct("A1", addOut),
    await send("/api/supervisors"),
    await boss.send("/api/supervisors/me"),
    await boss.send("/api/review"),
    await boss.send("/api/review/shift?assignmentId=A1"),
  ];
  for (const { text } of results) {
    assert.doesNotMatch(text, /"(pin|hash|salt|token|credential|failures|lockedUntil)"/i);
    assert.equal(text.includes(pin) || text.includes(cookieOf(signedIn).split("=")[1]), false);
  }
  assert.equal(logs.reduce((total, log) => total + log.mock.callCount(), 0), 0);
});

test("cross-origin corrections are rejected", async (t) => {
  const { boss, open, repository } = await start(t);
  const { revision } = await open("A1");
  const body = { ...addOut, assignmentId: "A1", revision, reason: REASON };
  assert.equal((await boss.post("/api/corrections", body, { Origin: "http://evil.example" })).status, 403);
  assert.equal(repository.getCorrections().length, 0);
});
