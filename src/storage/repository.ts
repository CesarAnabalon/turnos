import type { Correction, Employee, Sector, Shift, ShiftAssignment, TimeEntry } from "../domain/types.ts";
import type { PinHash } from "../security/pin.ts";
import type { Person } from "../security/roles.ts";

export type Plan = {
  sectors: Sector[];
  employees: Employee[];
  shifts: Shift[];
  assignments: ShiftAssignment[];
};

export type StoredDataset = Plan & { timeEntries: TimeEntry[] };

export type Supervisor = { id: string; name: string };

export type NewPunch = Pick<TimeEntry, "employeeId" | "type" | "occurredAt">;

export type NewCorrection = Pick<
  Correction,
  "action" | "assignmentId" | "employeeId" | "reason" | "simulatedAt" | "recordedAt" | "confirmedState"
> & {
  targetEntryId: string | null;
  punch: NewPunch | null;
  supervisorId: string;
};

export type SignInLimit = { maxFailures: number; lockMs: number };

/** Instants named "At" or "Until" here are real time, in epoch milliseconds. */
export type SignInAttempt =
  | { allowed: true; /** Set if this attempt, should it fail, is the one that locks. */ lockedUntil: number | null }
  | { allowed: false; lockedUntil: number };

/** The entry was corrected by someone else first. */
export class AlreadyCorrectedError extends Error {}

/** Everything the application needs from storage. Replace the implementation to change database. */
export type Repository = {
  getPlan: () => Plan;
  /** Those in force, in the order they were recorded: not superseded, replaced or voided. */
  getTimeEntries: () => TimeEntry[];
  /** Records a manual punch and supersedes the given entries, all or nothing. */
  addManualEntry: (punch: NewPunch, supersededIds: string[]) => TimeEntry;
  /** In the order they were made. */
  getCorrections: () => Correction[];
  /** Records a correction with its new punch, if any, and supersedes the given entries, all or nothing. */
  addCorrection: (correction: NewCorrection, supersededIds: string[]) => Correction;
  /** Simulated instant of the latest manual punch or correction. */
  getLatestRecordedInstant: () => string | null;

  /** Ordered by name. */
  getSupervisors: () => Supervisor[];
  addSupervisor: (name: string) => Supervisor;

  getPinHash: (person: Person) => PinHash | null;
  /** Also clears failed attempts and any lock. */
  savePinHashes: (hashes: readonly (readonly [Person, PinHash])[]) => void;
  /** Counts an attempt before its PIN is checked, so parallel attempts cannot exceed the limit. */
  beginSignInAttempt: (person: Person, now: number, limit: SignInLimit) => SignInAttempt;
  clearSignInAttempts: (person: Person) => void;

  /** Replaces everything. Refuses to lose anything recorded by people unless discardRecords is set. */
  replaceDataset: (dataset: StoredDataset, options?: { discardRecords?: boolean }) => void;
  close: () => void;
};
