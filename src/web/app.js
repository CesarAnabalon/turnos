import {
  MINUTE_MS,
  byId,
  capitalize,
  formatDate,
  inputValueToIso,
  localDate,
  localInputValue,
  localTime,
  localTimeWithSeconds,
  PUNCH_LABELS,
  setData,
  setFeedback,
  setText,
  setUtcOffset,
  syncChildren,
} from "/shared.js";
import { supervisorRequest } from "/supervisor-session.js";

const POLL_INTERVAL_MS = 1000;
const ANNOUNCE_INTERVAL_MS = 10_000;

const STATE_LABELS = {
  present: "Presente",
  expected: "Por llegar",
  "not-arrived": "Sin llegar",
  left: "Salida registrada",
  "arrived-early": "Llegada anticipada",
  "past-end": "Salida pendiente u horas extra",
  "out-without-in": "Salida sin entrada",
};
const COVERAGE_LABELS = {
  covered: "Cubierto",
  starting: "Iniciando",
  "under-minimum": "Por debajo del mínimo",
};

let clock = null;

/* Rendering */

function describePerson(person) {
  const start = localTime(person.startsAt);
  const clockIn = person.clockInAt && localTime(person.clockInAt);
  const clockOut = person.clockOutAt && localTime(person.clockOutAt);
  switch (person.state) {
    case "present": {
      const late = person.lateMinutes > 0 ? `, ${Math.floor(person.lateMinutes)} min después del inicio` : "";
      return `Entrada a las ${clockIn}${late}`;
    }
    case "expected":
      return `Inicio a las ${start}`;
    case "not-arrived":
      return `El turno comenzó hace ${Math.floor(person.minutesSinceStart)} min`;
    case "left":
      return `Entrada a las ${clockIn}, salida a las ${clockOut}`;
    case "arrived-early":
      return `Entrada a las ${clockIn}, el turno comienza a las ${start}`;
    case "past-end":
      return `El turno terminó a las ${localTime(person.endsAt)}. No cuenta como cobertura`;
    case "out-without-in":
      return `Salida a las ${clockOut}, entrada no registrada`;
    default:
      return "";
  }
}

function updatePerson(node, person) {
  setData(node, "state", person.state);
  setText(node.querySelector(".person-name"), person.name);
  setText(node.querySelector(".person-state"), STATE_LABELS[person.state]);
  setText(node.querySelector(".person-detail"), `${person.shiftName}. ${describePerson(person)}`);
  node.querySelector(".person-review").hidden = !person.needsReview;
}

function updateSector(node, sector) {
  const heading = node.querySelector(".sector-name");
  if (!heading.id) {
    heading.id = `sector-${sector.sectorId}`;
    node.setAttribute("aria-labelledby", heading.id);
  }
  setData(node, "coverage", sector.coverage);
  setText(heading, sector.name);
  setText(node.querySelector(".coverage"), COVERAGE_LABELS[sector.coverage]);
  setText(node.querySelector(".sector-count"), `${sector.present} / ${sector.planned}`);
  setText(node.querySelector(".sector-minimum"), `Mínimo ${sector.minimumCoverage}`);
  syncChildren(
    node.querySelector(".people"),
    "person-template",
    sector.people,
    (person) => person.assignmentId,
    updatePerson,
  );
  node.querySelector(".nobody").hidden = sector.people.length > 0;
}

function updateEntry(node, entry) {
  const notes = [];
  if (entry.source === "manual") notes.push("Manual");
  if (entry.source === "correction") notes.push("Corregido");
  if (!entry.matched) notes.push("Sin turno asociado");
  setText(node.querySelector(".entry-time"), localTime(entry.occurredAt));
  setText(node.querySelector(".entry-name"), entry.employeeName);
  setText(node.querySelector(".entry-type"), PUNCH_LABELS[entry.type]);
  setText(node.querySelector(".entry-note"), notes.join(". "));
}

function renderClock(next, { force = false } = {}) {
  const isFirst = clock === null;
  clock = next;
  const time = byId("clock-time");
  setText(time, localTimeWithSeconds(clock.now));
  time.dateTime = clock.now;
  setText(byId("clock-date"), capitalize(formatDate(localDate(clock.now))));

  const isAtEnd = Date.parse(clock.now) >= Date.parse(clock.max);
  setText(byId("clock-note"), isAtEnd ? "Fin de los datos" : clock.paused ? "En pausa" : `Velocidad ${clock.speed}x`);
  setText(byId("toggle-clock"), clock.paused ? "Reanudar" : "Pausar");

  const speed = byId("speed");
  if (force || document.activeElement !== speed) speed.value = String(clock.speed);

  if (isFirst) {
    const jumpTo = byId("jump-to");
    jumpTo.min = localInputValue(clock.min);
    jumpTo.max = localInputValue(clock.max);
    jumpTo.value = localInputValue(clock.now);
  }
}

let lastAnnouncement = "";
let lastAnnouncedAt = -Infinity;

/** The only automatic announcement: coverage changes, never more than one every ten seconds. */
function announceCoverage(sectors) {
  const under = sectors.filter((sector) => sector.coverage === "under-minimum").map((sector) => sector.name);
  const message = under.length > 0 ? `Por debajo del mínimo: ${under.join(", ")}` : "Ningún sector por debajo del mínimo";
  if (message === lastAnnouncement || performance.now() - lastAnnouncedAt < ANNOUNCE_INTERVAL_MS) return;
  lastAnnouncement = message;
  lastAnnouncedAt = performance.now();
  setText(byId("announcer"), message);
}

function render(data) {
  setUtcOffset(data.utcOffsetMinutes);
  renderClock(data.clock);

  const { sectors, totals } = data.snapshot;
  setText(byId("total-present"), String(totals.present));
  setText(byId("total-planned"), String(totals.planned));
  setText(byId("total-not-arrived"), String(totals.notArrived));
  setText(byId("total-under"), String(totals.sectorsUnderMinimum));
  setData(byId("summary-not-arrived"), "alert", String(totals.notArrived > 0));
  setData(byId("summary-under"), "alert", String(totals.sectorsUnderMinimum > 0));

  syncChildren(byId("sectors"), "sector-template", sectors, (sector) => sector.sectorId, updateSector);
  syncChildren(byId("entries"), "entry-template", data.recentEntries, (entry) => entry.id, updateEntry);
  announceCoverage(sectors);
}

/* Server */

let isPolling = false;
let pollAgain = false;
let pollTimer;

async function poll() {
  clearTimeout(pollTimer);
  if (isPolling) {
    pollAgain = true;
    return;
  }
  isPolling = true;
  try {
    render(await supervisorRequest("/api/snapshot"));
    setText(byId("connection"), "");
  } catch (error) {
    console.error(error);
    const lastData = clock ? `Se muestran los últimos datos, de las ${localTime(clock.now)}. ` : "";
    setText(byId("connection"), `Sin conexión. ${lastData}Se reintenta cada segundo.`);
  }
  isPolling = false;
  pollTimer = setTimeout(poll, pollAgain ? 0 : POLL_INTERVAL_MS);
  pollAgain = false;
}

/* Actions */

async function changeClock(body) {
  const feedback = byId("clock-feedback");
  try {
    const data = await supervisorRequest("/api/clock", body);
    renderClock(data.clock, { force: true });
    setFeedback(feedback, "");
  } catch (error) {
    if (clock) byId("speed").value = String(clock.speed);
    setFeedback(feedback, `El reloj no cambió: ${error.message}.`, "error");
  }
  poll();
}

byId("toggle-clock").addEventListener("click", () => {
  if (clock) changeClock({ action: clock.paused ? "resume" : "pause" });
});

byId("speed").addEventListener("change", (event) => {
  changeClock({ action: "speed", speed: Number(event.target.value) });
});

for (const button of document.querySelectorAll("[data-shift-minutes]")) {
  button.addEventListener("click", () => {
    if (!clock) return;
    const to = Date.parse(clock.now) + Number(button.dataset.shiftMinutes) * MINUTE_MS;
    changeClock({ action: "jump", to: new Date(to).toISOString() });
  });
}

byId("jump-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (clock) changeClock({ action: "jump", to: inputValueToIso(byId("jump-to").value) });
});

poll();
