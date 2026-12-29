import { createHash, randomBytes } from "node:crypto";
import type { Person, Role } from "../security/roles.ts";
import type { Repository, SignInLimit } from "../storage/repository.ts";
import { UNUSABLE_PIN_HASH, verifyPin } from "../security/pin.ts";

const MINUTE_MS = 60_000;
const SESSION_MS: Record<Role, number> = { employee: 5 * MINUTE_MS, supervisor: 8 * 60 * MINUTE_MS };
/** How long after entering the PIN a supervisor can change things without entering it again. */
const RECENT_PIN_MS = 10 * MINUTE_MS;
const SIGN_IN_LIMIT: SignInLimit = { maxFailures: 5, lockMs: 5 * MINUTE_MS };

type Refusal = { outcome: "rejected" } | { outcome: "locked"; retryAfterSeconds: number };
export type SignInResult = { outcome: "signed-in"; token: string } | Refusal;
export type PinCheckResult = { outcome: "verified" } | Refusal;

export type SessionView = { person: Person; hasRecentPin: boolean };

export type Sessions = {
  signIn: (person: Person, pin: string, previousToken: string | null) => Promise<SignInResult>;
  /** Checks the PIN of an open session again. Does not make the session last longer. */
  confirmPin: (token: string, pin: string) => Promise<PinCheckResult>;
  /** Does not extend the session. */
  get: (token: string | null) => SessionView | null;
  extend: (token: string) => void;
  signOut: (token: string | null) => void;
};

type Session = {
  person: Person;
  /** Identifies the PIN it was opened with. */
  credential: string;
  expiresAt: number;
  pinEnteredAt: number;
};

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");
const describeCredential = (salt: Uint8Array): string => Buffer.from(salt).toString("hex");

/** realNow is real epoch time: neither sessions nor locks follow the simulated clock. */
export function createSessions(repository: Repository, realNow: () => number): Sessions {
  const sessions = new Map<string, Session>();
  const employeeIds = new Set(repository.getPlan().employees.map((employee) => employee.id));

  // Supervisors can be added while the server runs.
  const isKnown = ({ role, id }: Person): boolean =>
    role === "employee" ? employeeIds.has(id) : repository.getSupervisors().some((supervisor) => supervisor.id === id);

  const signOut = (token: string | null): void => {
    if (token !== null) sessions.delete(hashToken(token));
  };

  const checkPin = async (person: Person, pin: string): Promise<{ outcome: "ok"; credential: string } | Refusal> => {
    const attempt = isKnown(person) ? repository.beginSignInAttempt(person, realNow(), SIGN_IN_LIMIT) : null;
    const locked = (lockedUntil: number): Refusal => ({
      outcome: "locked",
      retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - realNow()) / 1000)),
    });
    if (attempt && !attempt.allowed) return locked(attempt.lockedUntil);

    // Without a PIN to compare, the same work is done so that the delay gives nothing away.
    const stored = repository.getPinHash(person);
    const isCorrect = await verifyPin(pin, stored ?? UNUSABLE_PIN_HASH);
    if (!stored || !isCorrect) return attempt?.lockedUntil ? locked(attempt.lockedUntil) : { outcome: "rejected" };

    repository.clearSignInAttempts(person);
    return { outcome: "ok", credential: describeCredential(stored.salt) };
  };

  const find = (token: string | null): Session | null => {
    if (token === null) return null;
    const key = hashToken(token);
    const session = sessions.get(key);
    if (!session) return null;
    // Replacing a PIN, even from another process, closes the sessions opened with the old one.
    const stored = repository.getPinHash(session.person);
    if (session.expiresAt <= realNow() || !stored || describeCredential(stored.salt) !== session.credential) {
      sessions.delete(key);
      return null;
    }
    return session;
  };

  return {
    signIn: async (person, pin, previousToken) => {
      const result = await checkPin(person, pin);
      if (result.outcome !== "ok") return result;

      signOut(previousToken);
      const now = realNow();
      for (const [key, session] of sessions) if (session.expiresAt <= now) sessions.delete(key);

      const token = randomBytes(32).toString("base64url");
      sessions.set(hashToken(token), {
        person: { role: person.role, id: person.id },
        credential: result.credential,
        expiresAt: now + SESSION_MS[person.role],
        pinEnteredAt: now,
      });
      return { outcome: "signed-in", token };
    },

    confirmPin: async (token, pin) => {
      const session = find(token);
      if (!session) return { outcome: "rejected" };
      const result = await checkPin(session.person, pin);
      if (result.outcome !== "ok") return result;
      session.pinEnteredAt = realNow();
      return { outcome: "verified" };
    },

    get: (token) => {
      const session = find(token);
      return session && { person: session.person, hasRecentPin: realNow() - session.pinEnteredAt < RECENT_PIN_MS };
    },

    extend: (token) => {
      const session = sessions.get(hashToken(token));
      if (session) session.expiresAt = realNow() + SESSION_MS[session.person.role];
    },

    signOut,
  };
}
