import { readFileSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { createServer } from "node:http";
import type { CorrectionProblem, CorrectionProposal, ReviewInput, ShiftReview } from "../domain/review.ts";
import type { Correction, CorrectionAction, ShiftAssignment, TimeEntry } from "../domain/types.ts";
import type { Person } from "../security/roles.ts";
import type { Repository } from "../storage/repository.ts";
import type { Reply } from "./http.ts";
import type { SessionView } from "./sessions.ts";
import type { SimulatedClock } from "./simulated-clock.ts";
import { findMatchingAssignmentId } from "../domain/attendance.ts";
import { getEmployeeOverview } from "../domain/employee-overview.ts";
import { getOperationSnapshot } from "../domain/operation.ts";
import {
  findConfirmedShifts,
  findSupersededEntryIds,
  getShiftReview,
  listReviewItems,
  planCorrection,
} from "../domain/review.ts";
import { simulateAbsences } from "../domain/scenario.ts";
import { isPin } from "../security/pin.ts";
import { PIN_LENGTHS } from "../security/roles.ts";
import { AlreadyCorrectedError } from "../storage/repository.ts";
import {
  HttpError,
  isCalendarDate,
  json,
  parseInstant,
  readJsonObject,
  redirect,
  requireLocalHost,
  requireSameOrigin,
  send,
  toIso,
} from "./http.ts";
import { getPlannedDates } from "./plan-range.ts";
import { createSessions } from "./sessions.ts";
import { CLOCK_SPEEDS } from "./simulated-clock.ts";

export type AppOptions = {
  repository: Repository;
  clock: SimulatedClock;
  /** Company local time. Instants in the API are UTC, except the times typed in a correction. */
  utcOffsetMinutes: number;
  /** Real epoch time, for sessions, locks and the record of corrections. */
  realNow?: () => number;
};

/** supervisor-pin also needs the PIN to have been entered recently. */
type Access = "public" | "employee" | "supervisor" | "supervisor-pin";

type Context = {
  request: IncomingMessage;
  query: URLSearchParams;
  /** Repeats the access check; for use after waiting for a body, when the session may have ended. */
  authorize: () => { person: Person; token: string };
};
type Handler = (context: Context) => Reply | Promise<Reply>;
export type Route = {
  access: Access;
  /** Without access, a page leads to the sign-in page instead of failing. */
  isPage?: boolean;
  GET?: Handler;
  POST?: Handler;
  DELETE?: Handler;
};

const RECENT_ENTRY_COUNT = 15;
const DEFAULT_REVIEW_DAYS = 7;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SESSION_COOKIE = "turnos_session";
/** Not Secure, because the server only speaks HTTP on this machine. */
const COOKIE_ATTRIBUTES = "HttpOnly; SameSite=Strict; Path=/";
const SIGN_IN_PAGE = "/supervisor";
/** The only places the sign-in page leads to. */
const RETURN_PATHS = ["/", "/simulator", "/review"];

const CORRECTION_FIELDS = ["action", "assignmentId", "entryId", "type", "time", "revision"];
/** Fields that each action needs besides the shift and its revision; the others are rejected. */
const FIELDS_BY_ACTION: Record<CorrectionAction, string[]> = {
  ADD: ["type", "time"],
  REPLACE: ["entryId", "type", "time"],
  VOID: ["entryId"],
  CONFIRM: [],
};

const PROBLEMS: Record<CorrectionProblem, [status: number, message: string]> = {
  "invalid-time": [400, "La fecha y hora del fichaje no son válidas"],
  "future-time": [400, "El fichaje no puede ser posterior a la hora actual"],
  "outside-window": [400, "La hora queda fuera del margen del turno"],
  unchanged: [400, "El fichaje ya tiene esa hora y ese tipo"],
  "other-shift": [409, "A esa hora el fichaje correspondería a otro turno"],
  "unknown-shift": [409, "El turno no existe"],
  "unknown-target": [409, "El fichaje no existe o ya no corresponde a este turno"],
  "already-corrected": [409, "El fichaje ya fue corregido"],
  "already-present": [409, "El turno ya tiene un fichaje de ese tipo; es posible cambiarlo"],
  "nothing-to-confirm": [409, "El turno no tiene nada pendiente de revisión"],
  stale: [409, "El turno cambió desde que se abrió"],
};

function staticFile(name: string, type: string, access: Access = "public"): Route {
  const body = readFileSync(new URL(`../web/${name}`, import.meta.url));
  return { access, isPage: type === "text/html", GET: () => ({ status: 200, type: `${type}; charset=utf-8`, body }) };
}

export function createApp(options: AppOptions): Server {
  const { routes, readSession } = createRoutes(options);

  return createServer(async (request, response) => {
    try {
      send(response, await dispatch(routes, readSession, request));
    } catch (error) {
      if (response.destroyed) return;
      const known = error instanceof HttpError ? error : null;
      if (!known) console.error(error);
      // The rest of an oversized body is not worth keeping the connection for.
      if (known?.status === 413) response.setHeader("Connection", "close");
      const body = { error: known?.message ?? "Error interno del servidor", code: known?.code };
      send(response, json(known?.status ?? 500, body, known?.headers));
    }
  });
}

/** Exported so that a test can check the access of every route. */
export function createRoutes({ repository, clock, utcOffsetMinutes, realNow = Date.now }: AppOptions) {
  // The plan does not change while the server runs; the rest is read from storage every time.
  const { sectors, employees, shifts, assignments } = repository.getPlan();
  const sessions = createSessions(repository, realNow);
  const employeesById = new Map(employees.map((employee) => [employee.id, employee]));
  const sectorsById = new Map(sectors.map((sector) => [sector.id, sector]));
  const shiftsById = new Map(shifts.map((shift) => [shift.id, shift]));
  const assignmentsById = new Map(assignments.map((assignment) => [assignment.id, assignment]));
  const plannedDates = getPlannedDates(assignments);

  const localDate = (instant: string): string =>
    toIso(Date.parse(instant) + utcOffsetMinutes * MINUTE_MS).slice(0, 10);

  const clockView = () => {
    const { now, min, max, paused, speed } = clock.state();
    return { now: toIso(now), min: toIso(min), max: toIso(max), paused, speed, speeds: CLOCK_SPEEDS };
  };

  const readReviewInput = (asOf = toIso(clock.now())): ReviewInput => ({
    shifts,
    assignments,
    timeEntries: repository.getTimeEntries(),
    corrections: repository.getCorrections(),
    asOf,
    utcOffsetMinutes,
  });

  const describeEmployee = (id: string) => {
    const employee = employeesById.get(id);
    const sector = sectorsById.get(employee?.sectorId ?? "");
    return { employeeId: id, employeeName: employee?.name ?? id, sectorId: sector?.id, sectorName: sector?.name };
  };

  /* Live panel */

  const getSnapshot: Handler = () => {
    const clockState = clockView();
    const input = readReviewInput(clockState.now);
    const { timeEntries } = input;
    const { unmatchedEntries, ...snapshot } = getOperationSnapshot({ ...input, sectors, employees });
    const unmatchedIds = new Set(unmatchedEntries.map((entry) => entry.id));
    const now = Date.parse(clockState.now);

    const confirmed = findConfirmedShifts(input);
    for (const person of snapshot.sectors.flatMap((sector) => sector.people)) {
      if (confirmed.has(person.assignmentId)) person.needsReview = false;
    }

    const recentEntries = timeEntries
      .filter((entry) => Date.parse(entry.occurredAt) <= now)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || (a.id < b.id ? 1 : -1))
      .slice(0, RECENT_ENTRY_COUNT)
      .map((entry) => ({
        ...entry,
        employeeName: employeesById.get(entry.employeeId)?.name ?? entry.employeeId,
        matched: !unmatchedIds.has(entry.id),
      }));

    return json(200, { snapshot, clock: clockState, utcOffsetMinutes, plannedDates, recentEntries });
  };

  /* Sign-in */

  const getEmployees: Handler = () =>
    json(
      200,
      employees
        .map(({ id, name, sectorId }) => ({ id, name, sectorName: sectorsById.get(sectorId)?.name ?? sectorId }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1)),
    );

  const getSupervisors: Handler = () => json(200, repository.getSupervisors());

  const requirePin = (pin: unknown, role: Person["role"]): string => {
    if (!isPin(pin, PIN_LENGTHS[role])) throw new HttpError(400, `El PIN debe tener ${PIN_LENGTHS[role]} dígitos`);
    return pin;
  };
  const lockedError = (retryAfterSeconds: number): HttpError =>
    new HttpError(429, "Demasiados intentos fallidos", {
      headers: { "Retry-After": String(retryAfterSeconds) },
      code: "locked",
    });

  const postSession: Handler = async ({ request }) => {
    const { employeeId, supervisorId, pin } = await readJsonObject(request, ["employeeId", "supervisorId", "pin"]);
    const role = supervisorId === undefined ? "employee" : "supervisor";
    const id = supervisorId ?? employeeId;
    if (typeof id !== "string" || (supervisorId !== undefined && employeeId !== undefined)) {
      throw new HttpError(400, "Falta indicar la persona");
    }
    const checkedPin = requirePin(pin, role);
    const result = await sessions.signIn({ role, id }, checkedPin, readSessionToken(request));
    if (result.outcome === "locked") throw lockedError(result.retryAfterSeconds);
    if (result.outcome === "rejected") throw new HttpError(401, "Nombre o PIN incorrecto", { code: "wrong_pin" });
    return json(
      201,
      role === "employee" ? { employeeId: id } : { supervisorId: id },
      { "Set-Cookie": `${SESSION_COOKIE}=${result.token}; ${COOKIE_ATTRIBUTES}` },
    );
  };

  /** With ?role=employee, a supervisor's session is left alone. */
  const deleteSession: Handler = ({ request, query }) => {
    const token = readSessionToken(request);
    const role = query.get("role");
    if (role !== null && role !== sessions.get(token)?.person.role) return json(200, { signedOut: false });
    sessions.signOut(token);
    return json(200, { signedOut: true }, { "Set-Cookie": `${SESSION_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}` });
  };

  const postPin: Handler = async ({ request, authorize }) => {
    const { pin } = await readJsonObject(request, ["pin"]);
    const checkedPin = requirePin(pin, "supervisor");
    const result = await sessions.confirmPin(authorize().token, checkedPin);
    if (result.outcome === "locked") throw lockedError(result.retryAfterSeconds);
    if (result.outcome === "rejected") throw new HttpError(403, "PIN incorrecto", { code: "wrong_pin" });
    return json(200, { verified: true });
  };

  const getOwnSupervisor: Handler = ({ authorize }) => {
    const { id } = authorize().person;
    return json(200, repository.getSupervisors().find((supervisor) => supervisor.id === id));
  };

  const signInPage = staticFile("supervisor.html", "text/html");
  const getSignInPage: Handler = (context) => {
    if (sessions.get(readSessionToken(context.request))?.person.role !== "supervisor") return signInPage.GET!(context);
    const target = context.query.get("return") ?? "/";
    return redirect(RETURN_PATHS.includes(target) ? target : "/");
  };

  /* Clock-in page */

  /** Entries later than now, possible after moving the clock back, are not shown. */
  const describeCorrection = (correction: Correction, asOf: string) => {
    const punchOf = (entry: TimeEntry | null) =>
      entry && {
        type: entry.type,
        occurredAt: Date.parse(entry.occurredAt) <= Date.parse(asOf) ? entry.occurredAt : null,
      };
    const { id, action, assignmentId, reason, supervisorName, simulatedAt, recordedAt, targetEntry } = correction;
    const assignment = assignmentsById.get(assignmentId ?? "");
    return {
      id,
      action,
      assignmentId,
      date: assignment?.date ?? localDate(targetEntry?.occurredAt ?? simulatedAt),
      original: punchOf(targetEntry),
      corrected: punchOf(correction.newEntry),
      reason,
      supervisorName,
      simulatedAt,
      recordedAt,
    };
  };

  const getOwnOverview: Handler = ({ authorize }) => {
    const employee = employeesById.get(authorize().person.id)!;
    const sector = sectorsById.get(employee.sectorId);
    if (!sector) throw new Error(`Employee ${employee.id} references unknown sector "${employee.sectorId}"`);
    const all = readReviewInput();
    const input = {
      ...all,
      assignments: assignments.filter((assignment) => assignment.employeeId === employee.id),
      timeEntries: all.timeEntries.filter((entry) => entry.employeeId === employee.id),
      corrections: all.corrections.filter((correction) => correction.employeeId === employee.id),
    };
    const overview = getEmployeeOverview({ ...input, employee, sector, plannedDates });

    const confirmed = findConfirmedShifts(input);
    const { current, week } = overview;
    for (const shift of [current, ...week.flatMap((day) => day.shifts)]) {
      if (shift && confirmed.has(shift.assignmentId)) shift.needsReview = false;
    }
    const dates = new Set([current?.date, ...week.map((day) => day.date)]);
    const corrections = input.corrections
      .map((correction) => describeCorrection(correction, input.asOf))
      .filter((correction) => dates.has(correction.date));
    return json(200, { utcOffsetMinutes, overview, corrections });
  };

  const postTimeEntry: Handler = async ({ request, authorize }) => {
    const { type } = await readJsonObject(request, ["type"]);
    if (type !== "IN" && type !== "OUT") throw new HttpError(400, "El tipo de fichaje debe ser IN u OUT");

    const { person, token } = authorize();
    const input = readReviewInput();
    const punch = { employeeId: person.id, type, occurredAt: input.asOf } as const;
    const own = assignments.filter((assignment) => assignment.employeeId === person.id);
    const assignmentId = findMatchingAssignmentId({ shifts, assignments: own, type, at: input.asOf });
    const superseded = assignmentId === null ? [] : findSupersededEntryIds(input, assignmentId);
    const entry = repository.addManualEntry(punch, superseded);
    sessions.extend(token);
    return json(201, { entry, matched: assignmentId !== null });
  };

  /* Clock and simulator */

  const postClock: Handler = async ({ request, authorize }) => {
    const body = await readJsonObject(request, ["action", "speed", "to"]);
    authorize();
    const requireOnly = (...allowed: string[]): void => {
      const extra = Object.keys(body).find((key) => !allowed.includes(key));
      if (extra) throw new HttpError(400, `El campo "${extra}" no corresponde a esta acción`);
    };

    switch (body.action) {
      case "pause":
        requireOnly("action");
        clock.pause();
        break;
      case "resume":
        requireOnly("action");
        clock.resume();
        break;
      case "speed":
        requireOnly("action", "speed");
        if (typeof body.speed !== "number" || !CLOCK_SPEEDS.includes(body.speed)) {
          throw new HttpError(400, `La velocidad debe ser ${CLOCK_SPEEDS.join(", ")}`);
        }
        clock.setSpeed(body.speed);
        break;
      case "jump":
        requireOnly("action", "to");
        clock.jump(parseInstant(body.to));
        break;
      default:
        throw new HttpError(400, "La acción debe ser pause, resume, speed o jump");
    }
    return json(200, { clock: clockView() });
  };

  const postSimulation: Handler = async ({ request }) => {
    const { date, absentEmployeeIds } = await readJsonObject(request, ["date", "absentEmployeeIds"]);
    if (typeof date !== "string" || !isCalendarDate(date)) {
      throw new HttpError(400, "El día debe ser una fecha válida");
    }
    if (!Array.isArray(absentEmployeeIds)) throw new HttpError(400, "Las ausencias deben ser una lista");
    if (absentEmployeeIds.length > employees.length) {
      throw new HttpError(400, "Hay más ausencias que personas");
    }
    if (!absentEmployeeIds.every((id) => typeof id === "string" && employeesById.has(id))) {
      throw new HttpError(400, "Persona desconocida");
    }
    if (date < plannedDates.first || date > plannedDates.last) {
      throw new HttpError(400, `El día debe estar entre ${plannedDates.first} y ${plannedDates.last}`);
    }
    const now = clock.now();
    const today = localDate(toIso(now));
    if (date < today) throw new HttpError(400, "El día ya pasó");

    const plan = { sectors, employees, shifts, assignments, utcOffsetMinutes };
    return json(200, simulateAbsences({ ...plan, date, absentEmployeeIds, asOf: toIso(now) }));
  };

  /* Review */

  const describeAssignment = (assignment: ShiftAssignment) => {
    const { id, employeeId, shiftId, date, startsAt, endsAt } = assignment;
    const shiftName = shiftsById.get(shiftId)?.name ?? shiftId;
    return { assignmentId: id, ...describeEmployee(employeeId), shiftName, date, startsAt, endsAt };
  };

  const describeReview = (input: ReviewInput, { assignment, ...review }: ShiftReview) => ({
    asOf: input.asOf,
    utcOffsetMinutes,
    shift: describeAssignment(assignment),
    ...review,
    corrections: input.corrections
      .filter((correction) => correction.assignmentId === assignment.id)
      .map((correction) => describeCorrection(correction, input.asOf)),
  });

  const readDate = (value: string | null, fallback: string): string => {
    if (value === null) return fallback;
    if (!isCalendarDate(value)) throw new HttpError(400, "El día debe ser una fecha válida");
    return value;
  };

  const getReview: Handler = ({ query }) => {
    const input = readReviewInput();
    const today = localDate(input.asOf);
    const to = readDate(query.get("to"), today);
    const from = readDate(query.get("from"), toIso(Date.parse(to) - (DEFAULT_REVIEW_DAYS - 1) * DAY_MS).slice(0, 10));
    if (from > to) throw new HttpError(400, "El primer día debe ser anterior o igual al último");

    const items = listReviewItems({ ...input, from, to }).map((item) =>
      item.kind === "shift"
        ? {
            kind: item.kind,
            id: item.assignment.id,
            ...describeAssignment(item.assignment),
            conclusion: item.conclusion,
            issues: item.issues,
          }
        : {
            kind: item.kind,
            id: item.entry.id,
            ...describeEmployee(item.entry.employeeId),
            date: item.date,
            type: item.entry.type,
            occurredAt: item.entry.occurredAt,
            source: item.entry.source,
            issues: item.issues,
          },
    );
    const sectorList = sectors.map(({ id, name }) => ({ id, name }));
    return json(200, { asOf: input.asOf, utcOffsetMinutes, plannedDates, from, to, sectors: sectorList, items });
  };

  const getReviewedShift: Handler = ({ query }) => {
    const input = readReviewInput();
    const review = getShiftReview(input, query.get("assignmentId") ?? "");
    if (!review) throw new HttpError(404, "El turno no existe");
    return json(200, describeReview(input, review));
  };

  const findShifts: Handler = ({ query }) => {
    const employeeId = query.get("employeeId") ?? "";
    if (!employeesById.has(employeeId)) throw new HttpError(400, "Persona desconocida");
    const date = readDate(query.get("date"), "");
    if (date === "") throw new HttpError(400, "Falta indicar el día");

    const input = readReviewInput();
    const found = assignments.filter(
      (assignment) =>
        assignment.employeeId === employeeId &&
        assignment.date === date &&
        Date.parse(assignment.startsAt) <= Date.parse(input.asOf),
    );
    const corrections = input.corrections
      .filter((correction) => correction.employeeId === employeeId && correction.assignmentId === null)
      .map((correction) => describeCorrection(correction, input.asOf))
      .filter((correction) => correction.date === date);
    return json(200, { utcOffsetMinutes, shifts: found.map(describeAssignment), voidedWithoutShift: corrections });
  };

  const readProposal = (body: Record<string, unknown>): CorrectionProposal => {
    const { action, assignmentId = null, entryId = null, type = null, time = null, revision = null } = body;
    if (typeof action !== "string" || !Object.hasOwn(FIELDS_BY_ACTION, action)) {
      throw new HttpError(400, "La acción debe ser ADD, REPLACE, VOID o CONFIRM");
    }
    const needed = FIELDS_BY_ACTION[action as CorrectionAction];
    const isText = (value: unknown): value is string | null => value === null || typeof value === "string";
    if (!isText(assignmentId) || !isText(entryId) || !isText(time) || !isText(revision)) {
      throw new HttpError(400, "Los datos de la corrección no son válidos");
    }
    if (type !== null && type !== "IN" && type !== "OUT") {
      throw new HttpError(400, "El tipo de fichaje debe ser IN u OUT");
    }
    for (const [name, value] of Object.entries({ entryId, type, time })) {
      if (!needed.includes(name) && value !== null) {
        throw new HttpError(400, `El campo "${name}" no corresponde a esta acción`);
      }
      const isOptional = name === "type" && action === "REPLACE";
      if (needed.includes(name) && value === null && !isOptional) throw new HttpError(400, `Falta el campo "${name}"`);
    }
    // Only a punch without a shift can be corrected without naming one.
    if (assignmentId === null && action !== "VOID") throw new HttpError(400, "Falta indicar el turno");
    return { action: action as CorrectionAction, assignmentId, targetEntryId: entryId, type, localTime: time, revision };
  };

  const plan = (input: ReviewInput, proposal: CorrectionProposal) => {
    const result = planCorrection(input, proposal);
    if (result.ok) return result.plan;
    const [status, message] = PROBLEMS[result.problem];
    throw new HttpError(status, message, { code: result.problem });
  };

  const postPreview: Handler = async ({ request, authorize }) => {
    const proposal = readProposal(await readJsonObject(request, CORRECTION_FIELDS));
    authorize();
    const { before, after } = plan(readReviewInput(), proposal);
    return json(200, { before, after });
  };

  const postCorrection: Handler = async ({ request, authorize }) => {
    const { reason, ...body } = await readJsonObject(request, [...CORRECTION_FIELDS, "reason"]);
    const proposal = readProposal(body);
    const trimmed = typeof reason === "string" ? reason.trim() : "";
    // Counted in characters, as the database does, not in UTF-16 units.
    const length = [...trimmed].length;
    if (length < 5 || length > 300) throw new HttpError(400, "El motivo debe tener entre 5 y 300 caracteres");

    // From here to the write nothing waits, so no other request can come in between.
    const { person } = authorize();
    const input = readReviewInput();
    const { employeeId, assignmentId, targetEntryId, punch, confirmedState } = plan(input, proposal);
    const superseded = punch && assignmentId ? findSupersededEntryIds(input, assignmentId) : [];
    try {
      const correction = repository.addCorrection(
        {
          action: proposal.action,
          assignmentId,
          employeeId,
          targetEntryId,
          punch,
          confirmedState,
          reason: trimmed,
          supervisorId: person.id,
          simulatedAt: input.asOf,
          recordedAt: toIso(realNow()),
        },
        superseded,
      );
      return json(201, { correction: describeCorrection(correction, input.asOf) });
    } catch (error) {
      if (!(error instanceof AlreadyCorrectedError)) throw error;
      const [status, message] = PROBLEMS["already-corrected"];
      throw new HttpError(status, message, { code: "already-corrected" });
    }
  };

  const routes = new Map<string, Route>([
    ["/", staticFile("index.html", "text/html", "supervisor")],
    ["/simulator", staticFile("simulator.html", "text/html", "supervisor")],
    ["/review", staticFile("review.html", "text/html", "supervisor")],
    [SIGN_IN_PAGE, { ...signInPage, GET: getSignInPage }],
    ["/clock", staticFile("clock.html", "text/html")],
    ["/styles.css", staticFile("styles.css", "text/css")],
    ["/app.js", staticFile("app.js", "text/javascript")],
    ["/simulator.js", staticFile("simulator.js", "text/javascript")],
    ["/review.js", staticFile("review.js", "text/javascript")],
    ["/supervisor.js", staticFile("supervisor.js", "text/javascript")],
    ["/supervisor-session.js", staticFile("supervisor-session.js", "text/javascript")],
    ["/clock.js", staticFile("clock.js", "text/javascript")],
    ["/shared.js", staticFile("shared.js", "text/javascript")],
    ["/api/employees", { access: "public", GET: getEmployees }],
    ["/api/supervisors", { access: "public", GET: getSupervisors }],
    ["/api/sessions", { access: "public", POST: postSession }],
    ["/api/sessions/current", { access: "public", DELETE: deleteSession }],
    ["/api/sessions/current/pin", { access: "supervisor", POST: postPin }],
    ["/api/supervisors/me", { access: "supervisor", GET: getOwnSupervisor }],
    ["/api/me/overview", { access: "employee", GET: getOwnOverview }],
    ["/api/time-entries", { access: "employee", POST: postTimeEntry }],
    ["/api/snapshot", { access: "supervisor", GET: getSnapshot }],
    ["/api/clock", { access: "supervisor-pin", POST: postClock }],
    ["/api/simulations", { access: "supervisor", POST: postSimulation }],
    ["/api/review", { access: "supervisor", GET: getReview }],
    ["/api/review/shift", { access: "supervisor", GET: getReviewedShift }],
    ["/api/review/shifts", { access: "supervisor", GET: findShifts }],
    ["/api/corrections/preview", { access: "supervisor", POST: postPreview }],
    ["/api/corrections", { access: "supervisor-pin", POST: postCorrection }],
  ]);
  return { routes, readSession: (request: IncomingMessage) => sessions.get(readSessionToken(request)) };
}

async function dispatch(
  routes: Map<string, Route>,
  readSession: (request: IncomingMessage) => SessionView | null,
  request: IncomingMessage,
): Promise<Reply> {
  const host = requireLocalHost(request);
  const [path, ...search] = (request.url ?? "").split("?");
  const route = routes.get(path);
  if (!route) throw new HttpError(404, "No encontrado");

  const method = request.method === "HEAD" ? "GET" : request.method;
  const handler = method === "GET" || method === "POST" || method === "DELETE" ? route[method] : undefined;
  if (!handler) {
    const allowed = (["GET", "POST", "DELETE"] as const).filter((name) => route[name]);
    const headers = { Allow: allowed.map((name) => (name === "GET" ? "GET, HEAD" : name)).join(", ") };
    throw new HttpError(405, "Método no permitido", { headers });
  }
  if (method !== "GET") requireSameOrigin(request, host);

  const authorize = (): ReturnType<Context["authorize"]> => {
    const session = readSession(request);
    requireAccess(route.access, session);
    return { person: session!.person, token: readSessionToken(request)! };
  };
  if (route.access !== "public") {
    try {
      authorize();
    } catch (error) {
      if (route.isPage && error instanceof HttpError) return redirect(`${SIGN_IN_PAGE}?return=${path}`);
      throw error;
    }
  }
  return handler({ request, query: new URLSearchParams(search.join("?")), authorize });
}

function requireAccess(access: Access, session: SessionView | null): void {
  if (!session) throw new HttpError(401, "La sesión no está iniciada o venció", { code: "session_required" });
  const role = access === "employee" ? "employee" : "supervisor";
  if (session.person.role !== role) {
    const message = role === "supervisor" ? "Se requiere acceso de supervisor" : "Se requiere la sesión de la persona";
    throw new HttpError(403, message, { code: `${role}_required` });
  }
  if (access === "supervisor-pin" && !session.hasRecentPin) {
    throw new HttpError(403, "Se requiere ingresar el PIN nuevamente", { code: "pin_required" });
  }
}

function readSessionToken(request: IncomingMessage): string | null {
  for (const pair of (request.headers.cookie ?? "").split(";")) {
    const [name, value] = pair.trim().split("=");
    if (name === SESSION_COOKIE && value) return value;
  }
  return null;
}
