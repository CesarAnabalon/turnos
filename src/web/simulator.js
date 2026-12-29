import {
  byId,
  formatDate,
  formatLongDate,
  localDate,
  localTime,
  plural,
  setData,
  setFeedback,
  setText,
  setUtcOffset,
  syncChildren,
} from "/shared.js";
import { supervisorRequest } from "/supervisor-session.js";

const DAY_MS = 24 * 60 * 60_000;
const OUTCOME_LABELS = {
  covered: "Cubierto",
  "at-limit": "En el límite",
  "newly-uncovered": "Quedaría sin cubrir",
  "already-uncovered": "Ya sin cubrir",
  started: "Ya comenzó",
};

const dateInput = byId("date");
const people = byId("people");
const absentIds = new Set();
let date = null;
let lastRequest = 0;

/* Rendering */

/** "Producción: Mañana, Noche. Depósito: Noche." */
function listBySector(slots) {
  const bySector = Map.groupBy(slots, (slot) => slot.sectorName);
  return [...bySector].map(([name, own]) => `${name}: ${own.map((slot) => slot.shiftName).join(", ")}.`).join(" ");
}

function describeResult({ slots, totals }) {
  const day = formatLongDate(date);
  if (slots.length === 0) return [`Todos los turnos del ${day} ya comenzaron`, ""];

  const uncovered = slots.filter((slot) => slot.outcome === "newly-uncovered");
  if (uncovered.length > 0) {
    const sectorCount = new Set(uncovered.map((slot) => slot.sectorId)).size;
    return [`${plural(sectorCount, "sector quedaría", "sectores quedarían")} sin cubrir el ${day}`, listBySector(uncovered)];
  }
  if (totals.absencesApplied > 0) {
    const absences = totals.absencesApplied === 1 ? "Esta ausencia no deja" : "Estas ausencias no dejan";
    return [`${absences} más sectores sin cubrir el ${day}`, ""];
  }
  return totals.alreadyUncovered > 0
    ? [`Sin ausencias marcadas. La planificación ya no alcanza el ${day}`, ""]
    : [`Sin ausencias marcadas. Todos los sectores están cubiertos el ${day}`, ""];
}

function describeNotes(result) {
  const { slots, excludedShifts, absencesWithoutEffect } = result;
  const notes = [];
  const already = slots.filter((slot) => slot.outcome === "already-uncovered");
  const atLimit = slots.filter((slot) => slot.atLimit);
  if (already.length > 0) notes.push(`Sin cubrir en la propia planificación. ${listBySector(already)}`);
  if (atLimit.length > 0) notes.push(`En el límite, sin personas de reserva. ${listBySector(atLimit)}`);
  if (excludedShifts.length > 0) {
    notes.push(`No se incluyen porque ya comenzaron: ${excludedShifts.map((shift) => shift.shiftName).join(", ")}.`);
  }
  for (const { name, reason } of absencesWithoutEffect) {
    const why = reason === "already-started" ? "su turno ya comenzó" : "no tiene turno ese día";
    notes.push(`Sin efecto para ${name}: ${why}.`);
  }
  notes.push(`Calculado desde el ${formatDate(localDate(result.asOf))}, ${localTime(result.asOf)}.`);
  return notes;
}

function updateCell(node, slot) {
  const isProjected = slot.outcome !== "started";
  const outcome = slot.outcome === "covered" && slot.atLimit ? "at-limit" : slot.outcome;
  setData(node, "outcome", outcome);
  node.querySelector(".slot-numbers").hidden = !isProjected;
  setText(node.querySelector(".slot-counts"), isProjected ? `${slot.planned} \u2192 ${slot.projected}` : "");
  setText(
    node.querySelector(".slot-counts-spoken"),
    isProjected ? `${slot.planned} antes, ${slot.projected} después` : "",
  );
  setText(node.querySelector(".slot-minimum"), isProjected ? `Mín. ${slot.minimumCoverage}` : "");
  setText(node.querySelector(".slot-outcome"), OUTCOME_LABELS[outcome]);
}

function renderMatrix(sectors, shifts, slots) {
  syncChildren(
    byId("shift-headings"),
    "heading-template",
    [{ shiftId: "", shiftName: "Sector" }, ...shifts],
    (shift) => shift.shiftId,
    (node, shift) => setText(node, shift.shiftName),
  );
  syncChildren(byId("matrix"), "row-template", sectors, (sector) => sector.id, (row, sector) => {
    const heading = row.firstElementChild;
    setText(heading, sector.name);
    // The row heading is not a cell, so it is taken out while the cells are synced.
    heading.remove();
    const cells = shifts.map(
      (shift) =>
        slots.find((slot) => slot.sectorId === sector.id && slot.shiftId === shift.shiftId) ?? {
          shiftId: shift.shiftId,
          outcome: "started",
        },
    );
    syncChildren(row, "cell-template", cells, (cell) => cell.shiftId, updateCell);
    row.prepend(heading);
  });
}

function renderPeople(shifts, slots) {
  const upcoming = shifts.filter((shift) => slots.some((slot) => slot.shiftId === shift.shiftId));
  syncChildren(people, "shift-template", upcoming, (shift) => shift.shiftId, (section, shift) => {
    setText(section.querySelector("h3"), `${shift.shiftName}, desde las ${localTime(shift.startsAt)}`);
    const own = slots.filter((slot) => slot.shiftId === shift.shiftId);
    syncChildren(section.querySelector(".shift-sectors"), "group-template", own, (slot) => slot.sectorId, updateGroup);
  });
}

function updateGroup(node, slot) {
  setText(node.querySelector("legend"), slot.sectorName);
  node.querySelector(".nobody-planned").hidden = slot.people.length > 0;
  syncChildren(
    node.querySelector(".options"),
    "option-template",
    slot.people,
    (person) => person.employeeId,
    (option, person) => {
      const checkbox = option.querySelector("input");
      checkbox.value = person.employeeId;
      checkbox.checked = absentIds.has(person.employeeId);
      setText(option.querySelector("span"), person.name);
    },
  );
}

function render(result) {
  const { slots, excludedShifts } = result;
  const shifts = [...new Map([...excludedShifts, ...slots].map((item) => [item.shiftId, item])).values()];

  const [headline, uncovered] = describeResult(result);
  setText(byId("headline"), headline);
  setText(byId("uncovered"), uncovered);
  setData(byId("headline"), "alert", String(result.totals.newlyUncovered > 0));
  syncChildren(byId("notes"), "note-template", describeNotes(result), (note) => note, setText);

  const sectors = [...new Map(slots.map((slot) => [slot.sectorId, slot.sectorName]))].map(([id, name]) => ({
    id,
    name,
  }));
  renderMatrix(sectors, shifts, slots);
  renderPeople(shifts, slots);
  byId("projection").hidden = slots.length === 0;
  dateInput.min = localDate(result.asOf);
}

/* Actions */

async function simulate() {
  const requestId = ++lastRequest;
  try {
    const result = await supervisorRequest("/api/simulations", { date, absentEmployeeIds: [...absentIds] });
    if (requestId !== lastRequest) return;
    render(result);
    people.inert = false;
    byId("retry").hidden = true;
    if (byId("feedback").dataset.kind === "error") setFeedback(byId("feedback"), "");
  } catch (error) {
    if (requestId !== lastRequest) return;
    console.error(error);
    byId("retry").hidden = false;
    setFeedback(
      byId("feedback"),
      `El resultado no se actualizó: ${error.message}. Lo que se muestra no refleja el último cambio.`,
      "error",
    );
  }
}

people.addEventListener("change", (event) => {
  const { value, checked } = event.target;
  if (checked) absentIds.add(value);
  else absentIds.delete(value);
  setFeedback(byId("feedback"), "");
  simulate();
});

dateInput.addEventListener("change", () => {
  if (!dateInput.checkValidity()) {
    const range = `${formatDate(dateInput.min)} y el ${formatDate(dateInput.max)}`;
    setFeedback(byId("feedback"), `Seleccionar un día entre el ${range}.`, "error");
    return;
  }
  if (dateInput.value === date) {
    setFeedback(byId("feedback"), "");
    return;
  }
  date = dateInput.value;
  const hadAbsences = absentIds.size > 0;
  absentIds.clear();
  // The list still shows the previous day until the response arrives.
  people.inert = true;
  setFeedback(byId("feedback"), hadAbsences ? "Se quitaron las ausencias porque cambió el día." : "");
  simulate();
});

byId("clear").addEventListener("click", () => {
  if (date === null) return;
  const hadAbsences = absentIds.size > 0;
  absentIds.clear();
  setFeedback(byId("feedback"), hadAbsences ? "Se quitaron las ausencias." : "No hay ausencias para quitar.");
  simulate();
});

byId("retry").addEventListener("click", () => {
  if (date === null) start();
  else simulate();
});

// The simulated clock may have moved while the Live view was in front.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && date !== null) simulate();
});

async function start() {
  let data;
  try {
    data = await supervisorRequest("/api/snapshot");
  } catch (error) {
    console.error(error);
    byId("retry").hidden = false;
    setText(byId("headline"), "No fue posible cargar la planificación");
    setFeedback(byId("feedback"), `${error.message}.`, "error");
    return;
  }
  byId("retry").hidden = true;
  setFeedback(byId("feedback"), "");
  setUtcOffset(data.utcOffsetMinutes);

  const { last } = data.plannedDates;
  const today = localDate(data.clock.now);
  if (today > last) {
    setText(byId("headline"), "No quedan días previstos. Retroceder el reloj en la vista En vivo");
    return;
  }
  const tomorrow = new Date(Date.parse(today) + DAY_MS).toISOString().slice(0, 10);
  date = tomorrow > last ? last : tomorrow;
  dateInput.min = today;
  dateInput.max = last;
  dateInput.value = date;
  dateInput.disabled = false;
  await simulate();
}

start();
