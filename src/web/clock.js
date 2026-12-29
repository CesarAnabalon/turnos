import {
  MINUTE_MS,
  STATUS_LABELS,
  byId,
  capitalize,
  describeCorrection,
  describeLock,
  formatDate,
  formatDuration,
  formatLongDate,
  localDate,
  localTime,
  plural,
  request,
  setData,
  setFeedback,
  setText,
  setUtcOffset,
  syncChildren,
} from "/shared.js";

const PIN_LENGTH = 4;
const POLL_INTERVAL_MS = 1000;
const IDLE_LIMIT_MS = 60_000;
const IDLE_NOTICE_MS = 20_000;
/** Stops a double tap on "Fichar entrada" from pressing the "Fichar salida" that replaces it. */
const AFTER_PUNCH_PAUSE_MS = 3000;

const ACTION_LABELS = { IN: "Fichar entrada", OUT: "Fichar salida" };

const STEPS = ["choose", "pin-step", "person"];

const primary = byId("primary");
const secondaryButtons = { IN: byId("secondary-in"), OUT: byId("secondary-out") };

let employees = [];

/** The person entering a PIN; replaced or cleared to abandon a sign-in on its way. */
let candidate = null;
let pinDigits = "";
let isCheckingPin = false;
let lockedUntil = 0;

/** The person signed in. The session itself lives in a cookie that scripts cannot read. */
let employeeId = null;
let signingOut = Promise.resolve();

let lastRequest = 0;
let pollTimer;
let isPunching = false;
let isVerifying = false;
let pausedUntil = 0;
let lastInteraction = 0;

function showStep(step) {
  for (const id of STEPS) byId(id).hidden = id !== step;
  scrollTo(0, 0);
}

/* Wording */

const timeRange = (shift) => `${localTime(shift.startsAt)} a ${localTime(shift.endsAt)}`;

const isClosed = (shift) => shift.status === "incomplete" || shift.status === "absent";

function describePunch(shift, type) {
  const time = type === "IN" ? shift.clockInAt : shift.clockOutAt;
  if (time) return localTime(time);
  const isSkipped = type === "IN" && shift.clockOutAt !== null;
  return isClosed(shift) || isSkipped ? "No registrada" : "Pendiente";
}

function describeState({ asOf, current, acceptsPunch, week }) {
  if (!current) return "No hay más turnos previstos.";
  const start = localTime(current.startsAt);
  const end = localTime(current.endsAt);
  switch (current.state) {
    case "expected":
      return `El turno comenzó a las ${start}. La entrada aún no está registrada.`;
    case "not-arrived": {
      const minutes = (Date.parse(asOf) - Date.parse(current.startsAt)) / MINUTE_MS;
      return `El turno comenzó hace ${formatDuration(minutes)}. La entrada aún no está registrada.`;
    }
    case "present":
      return `Entrada registrada a las ${localTime(current.clockInAt)}.`;
    case "arrived-early":
      return `Entrada registrada a las ${localTime(current.clockInAt)}. El turno comienza a las ${start}.`;
    case "past-end":
      return `El turno terminó a las ${end}. La salida aún no está registrada.`;
    case "left":
      return `Salida registrada a las ${localTime(current.clockOutAt)}. El turno está previsto hasta las ${end}.`;
    case "out-without-in":
      return `Salida registrada a las ${localTime(current.clockOutAt)}. La entrada de este turno no está registrada.`;
  }
  if (current.status === "completed") return "El turno está completo.";
  if (current.status === "pending") return `El turno terminó a las ${end}. No tiene fichajes registrados.`;
  if (acceptsPunch) return `El turno comienza a las ${start}. Ya es posible fichar la entrada.`;

  const today = week.find((day) => day.isToday);
  const isDayOff = today.isInPlan && today.shifts.length === 0;
  const next = `El próximo turno es el ${formatLongDate(current.date)} a las ${start}.`;
  return isDayOff ? `Hoy es día libre. ${next}` : next;
}

function describeSecondary({ suggestedPunch, acceptsPunch, current }) {
  if (suggestedPunch === "IN") return "Si faltó fichar la entrada y corresponde salir:";
  if (suggestedPunch === "OUT") return "Si corresponde registrar una entrada:";
  if (!acceptsPunch) return "Es posible fichar, pero no corresponde a ningún turno y no cambiará las horas.";
  return `Es posible fichar, pero el turno ${current.shiftName} podría requerir revisión.`;
}

function describeNotes(shift) {
  const notes = [];
  if (shift.lateMinutes > 0) notes.push(`Entrada ${formatDuration(shift.lateMinutes)} después del inicio`);
  if (shift.earlyLeaveMinutes > 0) notes.push(`Salida ${formatDuration(shift.earlyLeaveMinutes)} antes del fin`);
  if (shift.overtimeMinutes > 0) notes.push(`Salida ${formatDuration(shift.overtimeMinutes)} después del fin`);
  if (shift.needsReview) notes.push("Los fichajes requieren revisión");
  return notes.join(". ");
}

/* Rendering */

/** Focus on a control that disappears would otherwise jump back to the top of the page. */
function setHidden(element, isHidden, fallback = byId("state")) {
  const hadFocus = isHidden && element.contains(document.activeElement);
  if (element.hidden !== isHidden) element.hidden = isHidden;
  if (hadFocus) fallback.focus({ preventScroll: true });
}

function renderActions(overview) {
  const { suggestedPunch } = overview;
  const isBlocked = isPunching || performance.now() < pausedUntil;

  if (suggestedPunch) {
    setData(primary, "type", suggestedPunch);
    setText(primary, ACTION_LABELS[suggestedPunch]);
  }
  setHidden(primary, suggestedPunch === null);
  setText(byId("secondary-hint"), describeSecondary(overview));
  for (const [type, button] of Object.entries(secondaryButtons)) {
    setText(button, suggestedPunch ? ACTION_LABELS[type] : `${ACTION_LABELS[type]} igualmente`);
    setHidden(button, type === suggestedPunch);
  }
  for (const button of [primary, ...Object.values(secondaryButtons)]) {
    button.setAttribute("aria-disabled", String(isBlocked));
  }
}

function renderCorrections(parent, corrections) {
  syncChildren(parent, "correction-template", corrections, (correction) => correction.id, (node, correction) => {
    const label = correction.action === "CONFIRM" ? "Revisado" : "Corregido";
    setText(node.querySelector(".correction-what"), `${label}. ${describeCorrection(correction)}`);
    setText(node.querySelector(".correction-why"), `Motivo: ${correction.reason}`);
    setText(node.querySelector(".correction-who"), `Supervisor: ${correction.supervisorName}`);
  });
}

function updateTimeline(node, shift, asOf, corrections) {
  const planned = [Date.parse(shift.startsAt), Date.parse(shift.endsAt)];
  const clockIn = shift.clockInAt && Date.parse(shift.clockInAt);
  const clockOut = shift.clockOutAt && Date.parse(shift.clockOutAt);
  // An open shift is drawn up to now; a pair in the wrong order is not drawn.
  const actualEnd = clockOut ?? (shift.status === "in-progress" ? Date.parse(asOf) : null);
  const hasActual = clockIn !== null && actualEnd !== null && actualEnd >= clockIn;

  const margin = 30 * MINUTE_MS;
  const from = Math.min(planned[0], hasActual ? clockIn : Infinity) - margin;
  const to = Math.max(planned[1], hasActual ? actualEnd : -Infinity) + margin;
  const place = (bar, start, end) => {
    bar.style.left = `${((start - from) / (to - from)) * 100}%`;
    bar.style.width = `${((end - start) / (to - from)) * 100}%`;
  };
  place(node.querySelector(".bar-planned"), ...planned);
  const actual = node.querySelector(".bar-actual");
  actual.hidden = !hasActual;
  if (hasActual) place(actual, clockIn, actualEnd);

  setText(node.querySelector(".timeline-title"), `${shift.shiftName}, ${formatDate(shift.date)}`);
  setText(node.querySelector(".planned"), timeRange(shift));
  setText(node.querySelector(".clock-in"), describePunch(shift, "IN"));
  setText(node.querySelector(".clock-out"), describePunch(shift, "OUT"));
  const own = corrections.filter((correction) => correction.assignmentId === shift.assignmentId);
  renderCorrections(node.querySelector(".corrections"), own);
}

function updateDayShift(node, shift) {
  const isPlanOnly = shift.status === "scheduled";
  setData(node, "status", shift.status);
  setText(node.querySelector(".day-plan"), `${shift.shiftName}, ${timeRange(shift)}`);
  setText(node.querySelector(".day-status"), STATUS_LABELS[shift.status]);
  const worked = shift.workedMinutes === null ? "Horas no registradas" : formatDuration(shift.workedMinutes);
  setText(node.querySelector(".day-worked"), isClosed(shift) || shift.status === "completed" ? worked : "");
  setText(
    node.querySelector(".day-punches"),
    isPlanOnly ? "" : `Entrada: ${describePunch(shift, "IN")}. Salida: ${describePunch(shift, "OUT")}`,
  );
  setText(node.querySelector(".day-notes"), describeNotes(shift));
}

function updateDay(node, day, corrections) {
  const date = formatDate(day.date);
  setData(node, "today", String(day.isToday));
  setText(node.querySelector(".day-name"), day.isToday ? `Hoy, ${date}` : capitalize(date));
  syncChildren(
    node.querySelector(".day-shifts"),
    "day-shift-template",
    day.shifts,
    (shift) => shift.assignmentId,
    updateDayShift,
  );
  const empty = day.isInPlan ? "Día libre" : "Sin planificación disponible";
  setText(node.querySelector(".day-empty"), day.shifts.length > 0 ? "" : empty);
  const own = corrections.filter((correction) => correction.date === day.date);
  renderCorrections(node.querySelector(":scope > .corrections"), own);
}

function renderTotals(totals) {
  const { missingPunch, invalidOrder } = totals.notCounted;
  setText(byId("week-worked"), formatDuration(totals.workedMinutes));
  setText(byId("week-completed"), `${totals.completed} de ${totals.plannedShifts}`);
  setText(byId("week-late"), String(totals.timesLate));
  setText(byId("week-absences"), String(totals.absences));
  setText(byId("week-missing"), String(totals.missingPunches));
  const notes = [];
  if (missingPunch > 0) notes.push(`${plural(missingPunch, "turno", "turnos")} con un fichaje faltante`);
  if (invalidOrder > 0) notes.push(`${plural(invalidOrder, "turno", "turnos")} con fichajes en orden incorrecto`);
  setText(byId("week-note"), notes.length > 0 ? `El tiempo trabajado no incluye ${notes.join(" ni ")}.` : "");
}

function render(overview, corrections) {
  const { asOf, employee, current, acceptsPunch, week } = overview;
  const today = localDate(asOf);
  setText(byId("person-name"), employee.name);
  setText(byId("person-sector"), employee.sectorName);
  setText(byId("now-time"), localTime(asOf));
  byId("now-time").dateTime = asOf;
  setText(byId("now-date"), capitalize(formatDate(today)));

  const isCurrentShift = current !== null && (acceptsPunch || current.date === today);
  const hasStarted = current !== null && Date.parse(current.startsAt) <= Date.parse(asOf);
  const when = current?.date === today ? "Turno de hoy" : hasStarted ? "Turno iniciado" : "Próximo turno";
  setText(byId("shift-when"), current ? `${when}, ${formatDate(current.date)}` : "");
  setText(byId("shift-title"), current ? `${current.shiftName}, ${timeRange(current)}` : "Sin turnos previstos");
  setText(byId("state"), describeState(overview));
  setData(byId("state"), "state", current?.state ?? "none");
  byId("review").hidden = !(isCurrentShift && current.needsReview);
  renderActions(overview);

  const todayShifts = week.find((day) => day.isToday).shifts;
  const shown = acceptsPunch ? [current, ...todayShifts] : todayShifts;
  const timelines = [...new Map(shown.map((shift) => [shift.assignmentId, shift])).values()];
  timelines.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  byId("today").hidden = timelines.length === 0;
  syncChildren(byId("timelines"), "timeline-template", timelines, (shift) => shift.assignmentId, (node, shift) =>
    updateTimeline(node, shift, asOf, corrections),
  );
  renderTotals(overview.totals);
  syncChildren(byId("week"), "day-template", week, (day) => day.date, (node, day) => updateDay(node, day, corrections));
}

/* PIN */

function renderPin() {
  [...byId("pin-dots").children].forEach((dot, index) => {
    setData(dot, "filled", String(index < pinDigits.length));
  });
  const progress = pinDigits.length > 0 ? `${pinDigits.length} de ${PIN_LENGTH} dígitos ingresados` : "";
  setText(byId("pin-progress"), progress);
  const isBlocked = isCheckingPin || performance.now() < lockedUntil;
  for (const key of byId("keypad").children) key.setAttribute("aria-disabled", String(isBlocked));
  setText(byId("pin-hint"), isCheckingPin ? "Verificando el PIN" : "Ingresar el PIN de 4 dígitos");
}

function choosePerson(id) {
  const employee = employees.find((item) => item.id === id);
  if (!employee) return;
  candidate = employee;
  pinDigits = "";
  lockedUntil = 0;
  lastInteraction = performance.now();
  setText(byId("pin-title"), employee.name);
  setText(byId("pin-sector"), employee.sectorName);
  setText(byId("pin-feedback"), "");
  setText(byId("pin-countdown"), "");
  renderPin();
  showStep("pin-step");
  byId("pin-title").focus({ preventScroll: true });
}

function pressKey(key) {
  if (isCheckingPin || performance.now() < lockedUntil) return;
  setText(byId("pin-feedback"), "");
  pinDigits = key === "erase" ? pinDigits.slice(0, -1) : pinDigits + key;
  renderPin();
  if (pinDigits.length === PIN_LENGTH) signIn();
}

async function signIn() {
  const person = candidate;
  const body = { employeeId: person.id, pin: pinDigits };
  isCheckingPin = true;
  renderPin();
  try {
    // An earlier sign-out still on its way would end the session about to be opened.
    await signingOut;
    if (candidate !== person) return;
    await request("/api/sessions", body);
    if (candidate !== person) {
      signOut();
      return;
    }
    candidate = null;
    employeeId = person.id;
    if (await refresh()) {
      showStep("person");
      byId("person-name").focus({ preventScroll: true });
      pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
    }
  } catch (error) {
    if (candidate !== person) return;
    if (error.status === 429) lock(error.retryAfterSeconds);
    else setText(byId("pin-feedback"), error.status === 401 ? "PIN incorrecto. Volver a intentar." : `${error.message}.`);
  } finally {
    body.pin = "";
    pinDigits = "";
    isCheckingPin = false;
    renderPin();
  }
}

function lock(seconds) {
  lockedUntil = performance.now() + seconds * 1000;
  setText(byId("pin-feedback"), describeLock(seconds));
  renderCountdown();
}

function renderCountdown() {
  if (lockedUntil === 0) return;
  const seconds = Math.ceil((lockedUntil - performance.now()) / 1000);
  if (seconds > 0) {
    const text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    setText(byId("pin-countdown"), `Tiempo restante: ${text}`);
    return;
  }
  lockedUntil = 0;
  setText(byId("pin-countdown"), "");
  setText(byId("pin-feedback"), "");
  renderPin();
}

/** The answer is not needed to protect the screen: the session also ends by itself. */
function signOut() {
  signingOut = request("/api/sessions/current?role=employee", undefined, { method: "DELETE", keepalive: true }).catch((error) => {
    console.error(error);
  });
}

/* Personal screen */

/** Returns null when the person changed or a newer request was made meanwhile. */
async function refresh() {
  const requestId = ++lastRequest;
  const expectedId = employeeId;
  try {
    const data = await request("/api/me/overview");
    if (requestId !== lastRequest) return null;
    if (data.overview.employee.id !== expectedId) {
      showList("Se inició otra sesión en este navegador. Seleccionar el nombre para continuar.");
      return null;
    }
    setUtcOffset(data.utcOffsetMinutes);
    render(data.overview, data.corrections);
    setText(byId("stale"), "");
    return data.overview;
  } catch (error) {
    if (requestId !== lastRequest) return null;
    console.error(error);
    if (error.status === 401) {
      showList("La sesión venció. Seleccionar el nombre e ingresar el PIN para continuar.");
    } else if (byId("person").hidden) {
      showList(`No fue posible abrir la pantalla personal: ${error.message}.`);
    } else {
      setText(
        byId("stale"),
        "Sin conexión. La hora y los datos pueden estar desactualizados. Se reintenta cada segundo.",
      );
    }
    return null;
  }
}

async function poll() {
  clearTimeout(pollTimer);
  if (employeeId === null) return;
  const polledId = employeeId;
  if (!isPunching) await refresh();
  if (employeeId === polledId) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
  }
}

function describeRecorded(entry, matched, overview) {
  const recorded = `${entry.type === "IN" ? "Entrada" : "Salida"} registrada a las ${localTime(entry.occurredAt)}.`;
  if (!matched) return `${recorded} No corresponde a ningún turno, por lo que las horas no cambian.`;

  const shifts = overview ? [overview.current, ...overview.week.flatMap((day) => day.shifts)] : [];
  const field = entry.type === "IN" ? "clockInAt" : "clockOutAt";
  const shift = shifts.find((item) => item?.[field] === entry.occurredAt);
  if (!shift) {
    return overview ? `${recorded} Para las horas se conserva un fichaje anterior del mismo tipo.` : recorded;
  }
  if (entry.type === "IN" && shift.lateMinutes > 0) {
    return `${recorded} Son ${formatDuration(shift.lateMinutes)} después del inicio previsto.`;
  }
  if (entry.type === "OUT" && shift.workedMinutes !== null) {
    return `${recorded} Tiempo trabajado: ${formatDuration(shift.workedMinutes)}.`;
  }
  return recorded;
}

async function punch(type) {
  if (isPunching || isVerifying || performance.now() < pausedUntil || employeeId === null) return;
  isPunching = true;
  const punchedId = employeeId;
  // A refresh already on its way would show the state from before the punch.
  lastRequest++;
  const buttons = [primary, ...Object.values(secondaryButtons)];
  for (const button of buttons) button.setAttribute("aria-disabled", "true");
  const label = primary.textContent;
  setText(primary, "Registrando");
  setText(byId("confirmation"), "");
  setText(byId("failure"), "");

  try {
    const { entry, matched } = await request("/api/time-entries", { type });
    pausedUntil = performance.now() + AFTER_PUNCH_PAUSE_MS;
    isPunching = false;
    setText(primary, label);
    if (employeeId !== punchedId) return;
    const overview = await refresh();
    if (employeeId !== punchedId) return;
    setText(byId("confirmation"), describeRecorded(entry, matched, overview));
  } catch (error) {
    console.error(error);
    isPunching = false;
    setText(primary, label);
    for (const button of buttons) button.setAttribute("aria-disabled", "false");
    if (error.status === 401) {
      showList("La sesión venció y el fichaje NO se registró. Seleccionar el nombre e ingresar el PIN.");
      return;
    }
    setText(
      byId("failure"),
      error.isUncertain
        ? "No es posible confirmar si el fichaje se registró. Revisar los horarios antes de volver a intentar."
        : `El fichaje NO se registró. ${error.message}. Volver a intentar.`,
    );
  }
  lastInteraction = performance.now();
}

/** Forgets the person on screen and ends their session. */
function leave() {
  candidate = null;
  pinDigits = "";
  lockedUntil = 0;
  employeeId = null;
  lastRequest++;
  clearTimeout(pollTimer);
  pausedUntil = 0;
  byId("idle").hidden = true;
  for (const id of ["person-name", "person-sector", "state", "confirmation", "failure", "stale", "idle-text"]) {
    setText(byId(id), "");
  }
  for (const id of ["pin-title", "pin-sector", "pin-feedback", "pin-countdown"]) setText(byId(id), "");
  renderPin();
  byId("timelines").replaceChildren();
  byId("week").replaceChildren();
  signOut();
}

function showList(message = "") {
  leave();
  byId("search").value = "";
  renderNames();
  showStep("choose");
  setFeedback(byId("choose-feedback"), message, message ? "error" : "success");
  byId("choose-title").focus({ preventScroll: true });
}

/* Leaving the screen of someone who walked away */

function noteInteraction(event) {
  lastInteraction = performance.now();
  // Hiding the notice before its click ends could press what lies beneath it.
  const isPressingNotice = event.type !== "click" && byId("idle").contains(event.target);
  if (byId("idle").hidden || isPressingNotice) return;
  setHidden(byId("idle"), true, byId(byId("person").hidden ? "pin-title" : "state"));
  setText(byId("idle-text"), "");
}

for (const type of ["pointerdown", "keydown", "wheel", "touchmove"]) {
  document.addEventListener(type, noteInteraction, { passive: true });
}

setInterval(() => {
  renderCountdown();
  if ((employeeId === null && candidate === null) || isPunching || isCheckingPin) return;
  const left = lastInteraction + IDLE_LIMIT_MS - performance.now();
  if (left <= 0) {
    showList();
  } else if (left <= IDLE_NOTICE_MS) {
    byId("idle").hidden = false;
    setText(byId("idle-text"), "Sin actividad. Se volverá a la lista de nombres.");
    setText(byId("idle-seconds"), `${Math.ceil(left / 1000)} s`);
  }
}, 250);

/* List of names */

const normalize = (text) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();

function renderNames() {
  const words = normalize(byId("search").value).split(/\s+/);
  const matches = employees.filter((employee) => words.every((word) => normalize(employee.name).includes(word)));
  const groups = [...Map.groupBy(matches, (employee) => employee.sectorName)];
  groups.sort(([a], [b]) => a.localeCompare(b, "es"));
  syncChildren(byId("groups"), "group-template", groups, ([name]) => name, (node, [name, members]) => {
    setText(node.querySelector("h3"), name);
    syncChildren(node.querySelector(".names"), "name-template", members, (member) => member.id, (item, member) => {
      const button = item.querySelector("button");
      button.value = member.id;
      setText(button, member.name);
    });
  });
  const isEmpty = employees.length > 0 && matches.length === 0;
  setText(byId("search-feedback"), isEmpty ? "Ningún nombre coincide con la búsqueda." : "");
}

async function loadEmployees() {
  try {
    employees = await request("/api/employees");
    byId("reload").hidden = true;
    setFeedback(byId("choose-feedback"), "");
    renderNames();
  } catch (error) {
    console.error(error);
    byId("reload").hidden = false;
    setFeedback(byId("choose-feedback"), `No fue posible cargar la lista de nombres: ${error.message}.`, "error");
  }
}

/* Events */

byId("search").addEventListener("input", renderNames);
byId("reload").addEventListener("click", loadEmployees);
byId("groups").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button) choosePerson(button.value);
});

byId("keypad").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button) pressKey(button.dataset.digit ?? "erase");
});
document.addEventListener("keydown", (event) => {
  if (byId("pin-step").hidden || event.ctrlKey || event.altKey || event.metaKey) return;
  if (/^[0-9]$/.test(event.key)) pressKey(event.key);
  else if (event.key === "Backspace") pressKey("erase");
  else if (event.key === "Escape") showList();
  else return;
  event.preventDefault();
});
byId("pin-back").addEventListener("click", () => showList());

byId("change-person").addEventListener("click", () => {
  // Leaving now would hide whether the punch was recorded.
  if (!isPunching) showList();
});
byId("idle").addEventListener("click", noteInteraction);
primary.addEventListener("click", () => punch(primary.dataset.type));
for (const [type, button] of Object.entries(secondaryButtons)) button.addEventListener("click", () => punch(type));

// While this tab was hidden, another one may have signed someone else in.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || employeeId === null || isPunching) return;
  isVerifying = true;
  await refresh();
  isVerifying = false;
});

// Going back to a page kept by the browser must not reveal the last person.
addEventListener("pagehide", leave);
addEventListener("pageshow", (event) => {
  if (event.persisted) showList();
});

// A previous visit may have ended without signing out.
signOut();
loadEmployees();
