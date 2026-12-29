import {
  PUNCH_LABELS,
  STATUS_LABELS,
  byId,
  capitalize,
  describeCorrection,
  formatDate,
  formatDuration,
  localDate,
  localInputValue,
  localTime,
  plural,
  request,
  setData,
  setFeedback,
  setText,
  setUtcOffset,
  syncChildren,
} from "/shared.js";
import { supervisorRequest } from "/supervisor-session.js";

const PREVIEW_DELAY_MS = 300;
const ISSUE_LABELS = {
  "missing-in": "Falta la entrada",
  "missing-out": "Falta la salida",
  inconsistent: "Fichajes inconsistentes",
  absence: "Ausencia",
  unmatched: "Sin turno asociado",
};
const ROLE_LABELS = { used: "", duplicate: "Repetido, no se tiene en cuenta", extra: "Adicional, no se tiene en cuenta" };
const FORM_TEXTS = {
  ADD: ["Agregar un fichaje", "Para una entrada o salida que no se registró."],
  REPLACE: ["Cambiar el fichaje", "El original se conserva en el historial."],
  VOID: ["Anular el fichaje", "Deja de tenerse en cuenta y se conserva en el historial."],
  CONFIRM: ["Confirmar sin cambios", "El turno sale de la lista. Vuelve a ella si sus fichajes cambian."],
};

let review = null;
/** What the detail shows: a shift as the server describes it, or a punch without a shift. */
let opened = null;
let openedFrom = null;
/** The correction being written: { action, entryId }. */
let draft = null;
let isSaving = false;
let lastList = 0;
let lastDetail = 0;
let lastPreview = 0;
let previewTimer;

/* Wording */

const listIssues = (issues) => issues.map((issue) => ISSUE_LABELS[issue]).join(", ");
const timeRange = (shift) => `${localTime(shift.startsAt)} a ${localTime(shift.endsAt)}`;

function describeDeviations({ lateMinutes, earlyLeaveMinutes, overtimeMinutes }) {
  const notes = [];
  if (lateMinutes > 0) notes.push(`entrada ${formatDuration(lateMinutes)} después del inicio`);
  if (earlyLeaveMinutes > 0) notes.push(`salida ${formatDuration(earlyLeaveMinutes)} antes del fin`);
  if (overtimeMinutes > 0) notes.push(`salida ${formatDuration(overtimeMinutes)} después del fin`);
  return notes.length > 0 ? capitalize(notes.join(", ")) : "Ninguno";
}

/** Rows of [label, value]; the preview compares two of these. */
function describeConclusion(conclusion) {
  const isClosed = conclusion.status === "incomplete" || conclusion.status === "absent";
  const punch = (instant) => (instant ? localTime(instant) : isClosed ? "No registrada" : "Pendiente");
  const pending = conclusion.confirmed ? "Nada, confirmado" : listIssues(conclusion.issues) || "Nada";
  return [
    ["Estado", STATUS_LABELS[conclusion.status]],
    ["Entrada", punch(conclusion.clockInAt)],
    ["Salida", punch(conclusion.clockOutAt)],
    ["Tiempo trabajado", conclusion.workedMinutes === null ? "No calculable" : formatDuration(conclusion.workedMinutes)],
    ["Desvíos", describeDeviations(conclusion)],
    ["Por revisar", pending],
  ];
}

function describeSource(source) {
  if (source === "manual") return "Fichado en esta aplicación";
  return source === "correction" ? "Corregido" : "Reloj";
}

/* List */

function updateItem(node, item) {
  const button = node.querySelector("button");
  button.value = item.id;
  setData(button, "kind", item.kind);
  setText(button.querySelector(".item-name"), item.employeeName);
  setText(button.querySelector(".item-issues"), listIssues(item.issues));
  const what =
    item.kind === "entry"
      ? `${PUNCH_LABELS[item.type]} a las ${localTime(item.occurredAt)}`
      : `${item.shiftName}, ${timeRange(item)}`;
  setText(button.querySelector(".item-detail"), `${capitalize(formatDate(item.date))}. ${what}. ${item.sectorName}`);
}

function fillSelect(select, options) {
  const { value } = select;
  syncChildren(select, "option-template", options, (option) => option.value, (node, option) => {
    node.value = option.value;
    setText(node, option.text);
  });
  select.value = options.some((option) => option.value === value) ? value : (options[0]?.value ?? "");
}

function renderList() {
  const issue = byId("issue").value;
  const sector = byId("sector").value;
  const inSector = review.items.filter((item) => !sector || item.sectorId === sector);
  const shown = inSector.filter((item) => !issue || item.issues.includes(issue));

  fillSelect(byId("issue"), [
    { value: "", text: `Todos (${inSector.length})` },
    ...Object.entries(ISSUE_LABELS).map(([value, label]) => ({
      value,
      text: `${label} (${inSector.filter((item) => item.issues.includes(value)).length})`,
    })),
  ]);
  setText(byId("pending-title"), shown.length === 0 ? "Nada pendiente de revisión" : `${plural(shown.length, "pendiente", "pendientes")} de revisión`);
  const range = `Del ${formatDate(review.from)} al ${formatDate(review.to)}`;
  setText(byId("pending-note"), `${range}. Calculado a las ${localTime(review.asOf)} del ${formatDate(localDate(review.asOf))}.`);
  syncChildren(byId("items"), "item-template", shown, (item) => item.id, updateItem);
}

async function loadList() {
  const requestId = ++lastList;
  const { value: from } = byId("from");
  const { value: to } = byId("to");
  const query = from && to ? `?${new URLSearchParams({ from, to })}` : "";
  try {
    const data = await supervisorRequest(`/api/review${query}`);
    if (requestId !== lastList) return;
    review = data;
    setUtcOffset(data.utcOffsetMinutes);
    const today = localDate(data.asOf);
    for (const id of ["from", "to", "date"]) {
      byId(id).min = data.plannedDates.first;
      byId(id).max = data.plannedDates.last;
    }
    byId("from").value = data.from;
    byId("to").value = data.to;
    byId("date").value ||= today;
    fillSelect(byId("sector"), [
      { value: "", text: "Todos" },
      ...data.sectors.map(({ id, name }) => ({ value: id, text: name })),
    ]);
    renderList();
  } catch (error) {
    if (requestId !== lastList) return;
    console.error(error);
    if (!review) setText(byId("pending-title"), "No fue posible cargar la lista");
    setFeedback(byId("page-feedback"), `La lista no se actualizó: ${error.message}.`, "error");
  }
}

async function loadPeople() {
  try {
    const people = await request("/api/employees");
    fillSelect(byId("person"), people.map(({ id, name }) => ({ value: id, text: name })));
  } catch (error) {
    setFeedback(byId("find-feedback"), `No fue posible cargar las personas: ${error.message}.`, "error");
  }
}

async function findShifts() {
  if (byId("date").value === "") {
    setFeedback(byId("find-feedback"), "Completar el día.", "error");
    return;
  }
  const query = new URLSearchParams({ employeeId: byId("person").value, date: byId("date").value });
  try {
    const { shifts, voidedWithoutShift } = await supervisorRequest(`/api/review/shifts?${query}`);
    const found = shifts.map((shift) => ({ ...shift, kind: "shift", id: shift.assignmentId, issues: [] }));
    syncChildren(byId("found"), "item-template", found, (item) => item.id, updateItem);
    renderCorrections(byId("voided"), voidedWithoutShift);
    const message = found.length === 0 ? "No hay turnos comenzados de esa persona en ese día." : "";
    setFeedback(byId("find-feedback"), message);
  } catch (error) {
    setFeedback(byId("find-feedback"), `No fue posible buscar: ${error.message}.`, "error");
  }
}

/* Detail */

function renderCorrections(parent, corrections) {
  syncChildren(parent, "correction-template", corrections, (correction) => correction.id, (node, correction) => {
    setText(node.querySelector(".correction-what"), describeCorrection(correction));
    setText(node.querySelector(".correction-why"), `Motivo: ${correction.reason}`);
    const simulated = `${formatDate(localDate(correction.simulatedAt))}, ${localTime(correction.simulatedAt)}`;
    const real = `${formatDate(localDate(correction.recordedAt))}, ${localTime(correction.recordedAt)}`;
    setText(node.querySelector(".correction-who"), `${correction.supervisorName}. Reloj simulado: ${simulated}. Hora real: ${real}.`);
  });
}

function renderDetail() {
  const { shift, conclusion, punches, corrections } = opened;
  const isShift = conclusion !== null;
  setText(byId("detail-title"), shift.employeeName);
  const plan = isShift ? `. ${shift.shiftName}, ${timeRange(shift)}` : "";
  setText(byId("detail-plan"), `${capitalize(formatDate(shift.date))}${plan}. ${shift.sectorName}`);

  const issues = isShift ? conclusion.issues : ["unmatched"];
  const isPending = issues.length > 0 && !conclusion?.confirmed;
  setData(byId("detail-issues"), "pending", String(isPending));
  const settled = conclusion?.confirmed ? "Confirmado por un supervisor" : "Nada pendiente de revisión";
  setText(byId("detail-issues"), isPending ? listIssues(issues) : settled);

  byId("conclusion-section").hidden = !isShift;
  const facts = isShift ? describeConclusion(conclusion) : [];
  syncChildren(byId("conclusion"), "fact-template", facts, ([label]) => label, (node, [label, value]) => {
    setText(node.querySelector("dt"), label);
    setText(node.querySelector("dd"), value);
  });

  syncChildren(byId("punches"), "punch-template", punches, (punch) => punch.id, (node, punch) => {
    const name = `${PUNCH_LABELS[punch.type]}, ${localTime(punch.occurredAt)}`;
    setText(node.querySelector(".punch-time"), name);
    const notes = [capitalize(formatDate(localDate(punch.occurredAt))), describeSource(punch.source), ROLE_LABELS[punch.role]];
    setText(node.querySelector(".punch-note"), notes.filter(Boolean).join(". "));
    for (const button of node.querySelectorAll("button")) {
      button.value = punch.id;
      button.setAttribute("aria-label", `${button.textContent}: ${name}`);
    }
    node.querySelector('[data-action="REPLACE"]').hidden = !isShift;
  });
  byId("no-punches").hidden = punches.length > 0;
  const types = new Set(punches.map((punch) => punch.type));
  byId("add").hidden = !isShift || types.size === 2;
  byId("confirm").hidden = !isShift || !isPending;

  renderCorrections(byId("history"), corrections);
  byId("no-history").hidden = corrections.length > 0;
}

const describeEntry = (item) => ({
  shift: item,
  conclusion: null,
  punches: [{ ...item, role: "used" }],
  corrections: [],
  revision: null,
});

async function loadDetail(assignmentId) {
  const requestId = ++lastDetail;
  const data = await supervisorRequest(`/api/review/shift?${new URLSearchParams({ assignmentId })}`);
  if (requestId !== lastDetail) return false;
  opened = data;
  renderDetail();
  return true;
}

async function openItem(button) {
  setFeedback(byId("page-feedback"), "");
  const { value: id } = button;
  try {
    if (button.dataset.kind === "entry") {
      lastDetail++;
      opened = describeEntry(review.items.find((item) => item.id === id));
      renderDetail();
    } else if (!(await loadDetail(id))) {
      return;
    }
  } catch (error) {
    setFeedback(byId("page-feedback"), `No fue posible abrir el turno: ${error.message}.`, "error");
    return;
  }
  openedFrom = { id, list: button.closest("ul").id };
  closeForm();
  byId("overview").hidden = true;
  byId("detail").hidden = false;
  scrollTo(0, 0);
  byId("detail-title").focus({ preventScroll: true });
}

async function closeDetail() {
  if (isSaving) return;
  lastDetail++;
  opened = null;
  closeForm();
  byId("detail").hidden = true;
  byId("overview").hidden = false;
  await loadList();
  if (opened) return;
  // The item may have left the list.
  const buttons = [...byId(openedFrom.list).querySelectorAll("button")];
  const origin = buttons.find((button) => button.value === openedFrom.id);
  (origin ?? byId("pending-title")).focus();
}

/* Correction form */

function openForm(action, entryId = null) {
  if (isSaving) return;
  const { shift, punches } = opened;
  const punch = punches.find((item) => item.id === entryId) ?? null;
  draft = { action, entryId };
  const [title, note] = FORM_TEXTS[action];
  setText(byId("correction-title"), punch ? `${title}: ${PUNCH_LABELS[punch.type].toLowerCase()} de las ${localTime(punch.occurredAt)}` : title);
  setText(byId("correction-note"), note);

  const hasPunchFields = action === "ADD" || action === "REPLACE";
  byId("punch-fields").hidden = !hasPunchFields;
  if (hasPunchFields) {
    const present = new Set(punches.map((item) => item.type));
    for (const option of byId("type").options) option.disabled = action === "ADD" && present.has(option.value);
    byId("type").value = punch?.type ?? (present.has("IN") ? "OUT" : "IN");
    const latest = [opened.window.to, opened.asOf].sort()[0];
    byId("time").min = localInputValue(opened.window.from);
    byId("time").max = localInputValue(latest);
    byId("time").value = punch ? localInputValue(punch.occurredAt) : "";
    if (!punch) suggestTime(shift);
  }
  byId("reason").value = "";
  setFeedback(byId("correction-feedback"), "");
  byId("preview").hidden = opened.conclusion === null;
  byId("correction").hidden = false;
  loadPreview();
  byId("correction-title").focus();
}

/** The planned time, which is only a starting point. */
function suggestTime(shift) {
  const planned = byId("type").value === "IN" ? shift.startsAt : shift.endsAt;
  byId("time").value = localInputValue(planned) <= byId("time").max ? localInputValue(planned) : "";
}

function closeForm() {
  draft = null;
  lastPreview++;
  clearTimeout(previewTimer);
  byId("correction").hidden = true;
  byId("reason").value = "";
}

function readProposal() {
  const { action, entryId } = draft;
  const proposal = { action, revision: opened.revision };
  if (opened.conclusion !== null) proposal.assignmentId = opened.shift.assignmentId;
  if (entryId !== null) proposal.entryId = entryId;
  if (action === "ADD" || action === "REPLACE") {
    proposal.type = byId("type").value;
    proposal.time = byId("time").value;
  }
  return proposal;
}

async function loadPreview() {
  if (!draft || opened.conclusion === null) return;
  const requestId = ++lastPreview;
  const isTimeMissing = !byId("punch-fields").hidden && byId("time").value === "";
  if (isTimeMissing) {
    byId("preview-table").hidden = true;
    setFeedback(byId("preview-feedback"), "Completar la fecha y hora para ver el resultado.");
    return;
  }
  try {
    const { before, after } = await supervisorRequest("/api/corrections/preview", readProposal());
    if (requestId !== lastPreview) return;
    const afterRows = describeConclusion(after);
    const rows = describeConclusion(before).map(([label, value], index) => [label, value, afterRows[index][1]]);
    syncChildren(byId("preview-rows"), "preview-template", rows, ([label]) => label, (node, [label, was, will]) => {
      setText(node.querySelector("th"), label);
      setText(node.querySelector(".before"), was);
      setText(node.querySelector(".after"), will);
      setData(node, "changed", String(was !== will));
    });
    byId("preview-table").hidden = false;
    setFeedback(byId("preview-feedback"), "");
  } catch (error) {
    if (requestId !== lastPreview) return;
    byId("preview-table").hidden = true;
    if (error.code === "unchanged") {
      setFeedback(byId("preview-feedback"), "Cambiar la hora o el tipo para ver el resultado.");
      return;
    }
    const next = error.code === "stale" ? " Al guardar se cargarán los datos nuevos." : "";
    setFeedback(byId("preview-feedback"), `${error.message}.${next}`, "error");
  }
}

async function save(event) {
  event.preventDefault();
  if (isSaving || !draft) return;
  const feedback = byId("correction-feedback");
  if (!byId("punch-fields").hidden && byId("time").value === "") {
    setFeedback(feedback, "Completar la fecha y hora del fichaje.", "error");
    byId("time").focus();
    return;
  }
  const reason = byId("reason").value.trim();
  if ([...reason].length < 5) {
    setFeedback(feedback, "Escribir un motivo de al menos 5 caracteres.", "error");
    byId("reason").focus();
    return;
  }

  isSaving = true;
  setFeedback(feedback, "");
  setText(byId("save"), "Guardando");
  let error = null;
  try {
    await supervisorRequest("/api/corrections", { ...readProposal(), reason });
  } catch (failure) {
    console.error(failure);
    error = failure;
  }
  isSaving = false;
  setText(byId("save"), "Guardar corrección");
  if (!error) await showSaved();
  else if (error.status === 409 || error.isUncertain) await showConflict(error);
  else setFeedback(feedback, `La corrección NO se guardó. ${error.message}.`, "error");
}

async function showSaved() {
  const isShift = opened.conclusion !== null;
  closeForm();
  setFeedback(byId("page-feedback"), "Corrección guardada.");
  scrollTo(0, 0);
  if (!isShift) {
    await closeDetail();
    return;
  }
  byId("detail-title").focus({ preventScroll: true });
  try {
    await loadDetail(opened.shift.assignmentId);
  } catch (error) {
    setFeedback(byId("page-feedback"), `Corrección guardada, pero los datos no se actualizaron: ${error.message}.`, "error");
  }
}

/** Loads the current data and keeps what was typed, if it still makes sense. */
async function showConflict(error) {
  const problem = error.isUncertain
    ? "No es posible confirmar si la corrección se guardó. Revisar el historial antes de volver a intentar."
    : `La corrección NO se guardó. ${error.message}.`;
  let next = " Se cargaron los datos actuales; revisarlos antes de guardar.";
  try {
    if (opened.conclusion !== null) await loadDetail(opened.shift.assignmentId);
    else next = " Volver a la lista para ver los datos actuales.";
  } catch {
    next = " Tampoco fue posible cargar los datos actuales.";
  }
  const isTargetGone = opened.conclusion !== null && draft.entryId !== null && !opened.punches.some((punch) => punch.id === draft.entryId);
  if (isTargetGone) {
    closeForm();
    setFeedback(byId("page-feedback"), `${problem}${next}`, "error");
    scrollTo(0, 0);
    byId("detail-title").focus({ preventScroll: true });
    return;
  }
  setFeedback(byId("correction-feedback"), `${problem}${next}`, "error");
  loadPreview();
}

/* Events */

byId("filters").addEventListener("submit", (event) => {
  event.preventDefault();
  setFeedback(byId("page-feedback"), "");
  loadList();
});
for (const id of ["issue", "sector"]) {
  byId(id).addEventListener("change", () => {
    if (review) renderList();
  });
}
byId("find").addEventListener("submit", (event) => {
  event.preventDefault();
  findShifts();
});
for (const id of ["items", "found"]) {
  byId(id).addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) openItem(button);
  });
}

byId("back").addEventListener("click", () => {
  setFeedback(byId("page-feedback"), "");
  closeDetail();
});
byId("add").addEventListener("click", () => openForm("ADD"));
byId("confirm").addEventListener("click", () => openForm("CONFIRM"));
byId("punches").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button) openForm(button.dataset.action, button.value);
});
byId("cancel").addEventListener("click", () => {
  if (isSaving) return;
  const { action, entryId } = draft;
  closeForm();
  const origins = [...byId("punches").querySelectorAll("button")];
  const origin = origins.find((button) => button.value === entryId && button.dataset.action === action);
  (origin ?? byId(action === "CONFIRM" ? "confirm" : "add")).focus();
});
byId("type").addEventListener("change", () => {
  if (draft?.action === "ADD") suggestTime(opened.shift);
  loadPreview();
});
byId("time").addEventListener("input", () => {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(loadPreview, PREVIEW_DELAY_MS);
});
byId("correction").addEventListener("submit", save);

// The simulated clock may have moved while another view was in front.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !byId("overview").hidden) loadList();
});

loadList();
loadPeople();
