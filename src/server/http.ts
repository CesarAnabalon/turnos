import type { IncomingMessage, ServerResponse } from "node:http";

export type Headers = Record<string, string>;
export type Reply = { status: number; type: string; body: string | Buffer; headers?: Headers };

const MAX_BODY_BYTES = 10 * 1024;

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

/** Messages are shown to users, so they are in Spanish. */
export class HttpError extends Error {
  status: number;
  headers: Headers;
  /** For the pages, which cannot rely on the wording. */
  code: string | undefined;

  constructor(status: number, message: string, { headers = {}, code }: { headers?: Headers; code?: string } = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.code = code;
  }
}

export const json = (status: number, value: unknown, headers: Headers = {}): Reply => ({
  status,
  headers,
  type: "application/json; charset=utf-8",
  body: JSON.stringify(value),
});

export const redirect = (location: string): Reply => ({
  status: 303,
  headers: { Location: location },
  type: "text/plain; charset=utf-8",
  body: "",
});

/** Checking Host stops other sites from reaching this server through DNS rebinding. */
export function requireLocalHost(request: IncomingMessage): string {
  const host = request.headers.host ?? "";
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) throw new HttpError(403, "Servidor no permitido");
  return host;
}

/** Browsers always send Origin on a cross-origin write; tools such as curl send none. */
export function requireSameOrigin(request: IncomingMessage, host: string): void {
  const { origin } = request.headers;
  const site = request.headers["sec-fetch-site"];
  const isForeignOrigin = origin !== undefined && origin.toLowerCase() !== `http://${host.toLowerCase()}`;
  const isForeignSite = site !== undefined && site !== "same-origin" && site !== "none";
  if (isForeignOrigin || isForeignSite) throw new HttpError(403, "No se permiten solicitudes de otro origen");
}

export async function readJsonObject(request: IncomingMessage, allowed: string[]): Promise<Record<string, unknown>> {
  const contentType = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") throw new HttpError(415, "El contenido debe ser JSON");

  const text = await readBody(request);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "El JSON no es válido");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "Se esperaba un objeto JSON");
  }
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected) throw new HttpError(400, `Campo no permitido: "${unexpected}"`);
  return value as Record<string, unknown>;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      reject(new HttpError(413, "El contenido supera los 10 KB"));
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export function parseInstant(value: unknown): number {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(value)) {
    const time = Date.parse(value);
    if (!Number.isNaN(time) && isCalendarDate(value.slice(0, 10))) return time;
  }
  throw new HttpError(400, "La fecha y hora no son válidas");
}

/** The round trip rejects dates such as 2026-02-30 that Date would roll over. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && toIso(time).slice(0, 10) === value;
}

export const toIso = (time: number): string => new Date(time).toISOString();

export function send(response: ServerResponse, { status, type, body, headers }: Reply): void {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    ...headers,
    "Content-Type": type,
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}
