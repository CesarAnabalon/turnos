const REQUEST_TIMEOUT_MS = 5000;
export const MINUTE_MS = 60_000;

export const byId = (id) => document.getElementById(id);

/* Time: instants arrive in UTC and are shown in the company's local time. */

const dateFormat = new Intl.DateTimeFormat("es", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const longDateFormat = new Intl.DateTimeFormat("es", {
  weekday: "long",
  day: "numeric",
  month: "long",
  timeZone: "UTC",
});

let utcOffsetMinutes = 0;

export function setUtcOffset(minutes) {
  utcOffsetMinutes = minutes;
}

const toLocal = (iso) => new Date(Date.parse(iso) + utcOffsetMinutes * MINUTE_MS).toISOString();

export const localDate = (iso) => toLocal(iso).slice(0, 10);
export const localTime = (iso) => toLocal(iso).slice(11, 16);
export const localTimeWithSeconds = (iso) => toLocal(iso).slice(11, 19);
export const localInputValue = (iso) => toLocal(iso).slice(0, 16);
export const inputValueToIso = (value) =>
  new Date(Date.parse(`${value}Z`) - utcOffsetMinutes * MINUTE_MS).toISOString();

/** Formats a local calendar date, "YYYY-MM-DD". */
export const formatDate = (date) => dateFormat.format(new Date(`${date}T00:00:00Z`));

/** For use inside a sentence, as in "el viernes 4 de septiembre". */
export const formatLongDate = (date) => longDateFormat.format(new Date(`${date}T00:00:00Z`)).replace(",", "");

export const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

export const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

export function formatDuration(minutes) {
  const whole = Math.floor(minutes);
  const hours = Math.floor(whole / 60);
  if (hours === 0) return `${whole} min`;
  return whole % 60 === 0 ? `${hours} h` : `${hours} h ${whole % 60} min`;
}

/* Words used on several pages */

export const PUNCH_LABELS = { IN: "Entrada", OUT: "Salida" };
export const STATUS_LABELS = {
  scheduled: "Previsto",
  pending: "Entrada pendiente",
  "in-progress": "En curso",
  completed: "Completo",
  incomplete: "Falta un fichaje",
  absent: "Sin fichajes",
};

export const describeLock = (seconds) =>
  `Demasiados intentos fallidos. Será posible volver a intentar en ${formatDuration(Math.ceil(seconds / 60))}.`;

export function describeCorrection({ action, original, corrected }) {
  const timeOf = (punch) => (punch.occurredAt ? localTime(punch.occurredAt) : "posterior a la hora actual");
  switch (action) {
    case "ADD":
      return `${PUNCH_LABELS[corrected.type]} agregada: ${timeOf(corrected)}`;
    case "VOID":
      return `${PUNCH_LABELS[original.type]} anulada: ${timeOf(original)}`;
    case "REPLACE":
      return original.type === corrected.type
        ? `${PUNCH_LABELS[original.type]} corregida: antes ${timeOf(original)}, ahora ${timeOf(corrected)}`
        : `${PUNCH_LABELS[original.type]} de las ${timeOf(original)} cambiada por ${PUNCH_LABELS[corrected.type].toLowerCase()} de las ${timeOf(corrected)}`;
    default:
      return "Turno confirmado sin cambios";
  }
}

/* DOM helpers: only touch what changed, so focus and reading position survive updates. */

export function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

export function setData(element, name, value) {
  if (element.dataset[name] !== value) element.dataset[name] = value;
}

export function setFeedback(element, message, kind = "success") {
  setData(element, "kind", kind);
  setText(element, message);
}

export function syncChildren(parent, templateId, items, keyOf, update) {
  const stale = new Map([...parent.children].map((node) => [node.dataset.key, node]));
  items.forEach((item, index) => {
    const key = keyOf(item);
    let node = stale.get(key);
    if (!node) {
      node = byId(templateId).content.firstElementChild.cloneNode(true);
      node.dataset.key = key;
    }
    stale.delete(key);
    update(node, item);
    const current = parent.children[index] ?? null;
    if (current !== node) parent.insertBefore(node, current);
  });
  for (const node of stale.values()) node.remove();
}

/* Server */

/** Failures carry the status and code of the answer, if there was one, and the seconds to wait, if it said so. */
export async function request(path, body, extraOptions = {}) {
  const options = { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...extraOptions };
  if (body !== undefined) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    const failure = new Error("El servidor no respondió", { cause: error });
    // After a timeout the server may still have done the work.
    failure.isUncertain = error.name === "TimeoutError";
    throw failure;
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    const error = new Error(data?.error ?? `Respuesta inesperada (${response.status})`);
    // The server accepted the request, but its answer could not be read.
    error.isUncertain = response.ok;
    error.status = response.status;
    error.code = data?.code;
    error.retryAfterSeconds = Number(response.headers.get("Retry-After"));
    throw error;
  }
  return data;
}
