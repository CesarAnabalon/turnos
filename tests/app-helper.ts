import assert from "node:assert/strict";
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import type { SimulatedClock } from "../src/server/simulated-clock.ts";
import type { Repository, StoredDataset } from "../src/storage/repository.ts";
import { createApp } from "../src/server/app.ts";
import { getPlannedRange } from "../src/server/plan-range.ts";
import { createSimulatedClock } from "../src/server/simulated-clock.ts";
import { NOW, PINS, SUPERVISOR_PINS, dataset, openMemoryRepository } from "./fixtures.ts";

export type Result = { status: number; headers: IncomingHttpHeaders; text: string; body: any };
type SendOptions = { method?: string; headers?: OutgoingHttpHeaders; body?: string | string[] };

type StartOptions = {
  data?: StoredDataset;
  clock?: SimulatedClock;
  repository?: Repository;
  /** Real time, moved by hand. */
  real?: { now: number };
};

export async function startApp(t: TestContext, options: StartOptions = {}) {
  const data = options.data ?? dataset;
  const repository = options.repository ?? openMemoryRepository(t, data);
  const real = options.real ?? { now: 1_000_000 };
  const clock =
    options.clock ??
    createSimulatedClock({
      ...getPlannedRange(data.assignments),
      startAt: Date.parse(NOW),
      paused: true,
      realNow: () => 0,
    });
  const server = createApp({ repository, clock, utcOffsetMinutes: -180, realNow: () => real.now });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;

  // node:http instead of fetch, which forbids setting Host and normalizes paths.
  const send = (path: string, { method = "GET", headers = {}, body }: SendOptions = {}): Promise<Result> =>
    new Promise((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const isJson = response.headers["content-type"]?.startsWith("application/json") && text !== "";
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            text,
            body: isJson ? JSON.parse(text) : null,
          });
        });
      });
      outgoing.on("error", reject);
      if (Array.isArray(body)) {
        for (const chunk of body) outgoing.write(chunk);
        outgoing.end();
      } else {
        outgoing.end(body);
      }
    });

  const post = (path: string, value: unknown, headers: OutgoingHttpHeaders = {}) =>
    send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof value === "string" ? value : JSON.stringify(value),
    });

  const signIn = (employeeId: string, pin = PINS[employeeId], headers: OutgoingHttpHeaders = {}) =>
    post("/api/sessions", { employeeId, pin }, headers);

  /** Sends the cookie of one session with every request. */
  const withCookie = (cookie: string) => ({
    cookie,
    send: (path: string, options: SendOptions = {}) =>
      send(path, { ...options, headers: { Cookie: cookie, ...options.headers } }),
    post: (path: string, value: unknown, headers: OutgoingHttpHeaders = {}) =>
      post(path, value, { Cookie: cookie, ...headers }),
  });
  const signInSupervisor = (supervisorId: string, pin = SUPERVISOR_PINS[supervisorId], headers: OutgoingHttpHeaders = {}) =>
    post("/api/sessions", { supervisorId, pin }, headers);
  const asSupervisor = async (supervisorId: string) => {
    const signedIn = await signInSupervisor(supervisorId);
    assert.equal(signedIn.status, 201);
    return withCookie(cookieOf(signedIn));
  };
  const boss = await asSupervisor("SUP-001");
  const as = async (employeeId: string) => {
    const signedIn = await signIn(employeeId);
    assert.equal(signedIn.status, 201);
    return { ...withCookie(cookieOf(signedIn)), boss };
  };

  return { port, send, post, signIn, as, signInSupervisor, asSupervisor, boss, real, repository };
}

export const cookieOf = ({ headers }: Result): string => (headers["set-cookie"]?.[0] ?? "").split(";")[0];
