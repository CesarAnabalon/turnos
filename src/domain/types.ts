export type Sector = {
  id: string;
  name: string;
  /** People needed per shift per day in this sector. */
  minimumCoverage: number;
};

export type Employee = {
  id: string;
  name: string;
  sectorId: string;
};

export type Shift = {
  id: string;
  name: string;
  /** Local wall-clock time, "HH:mm". */
  startTime: string;
  /** Local "HH:mm". At or before startTime means the shift ends the next day. */
  endTime: string;
  /** Accepted deviation from the planned start and end. */
  toleranceMinutes: number;
};

/** The plan: who is expected to work, and when. */
export type ShiftAssignment = {
  id: string;
  employeeId: string;
  shiftId: string;
  /** Local date on which the shift starts, "YYYY-MM-DD". */
  date: string;
  /** UTC ISO 8601. */
  startsAt: string;
  /** UTC ISO 8601. */
  endsAt: string;
};

/** An immutable punch as sent by a clock, which knows nothing about the plan. */
export type TimeEntry = {
  readonly id: string;
  readonly employeeId: string;
  readonly type: "IN" | "OUT";
  /** UTC ISO 8601. */
  readonly occurredAt: string;
  readonly source: string;
};

/** Sources of punches made by people; any other source is a clock feed. */
export const MANUAL_SOURCE = "manual";
export const CORRECTION_SOURCE = "correction";

/**
 * - ADD: a new entry, for a punch that was never made.
 * - REPLACE: a new entry takes the place of the target.
 * - VOID: the target no longer counts.
 * - CONFIRM: a shift that needed review is accepted as it is.
 */
export type CorrectionAction = "ADD" | "REPLACE" | "VOID" | "CONFIRM";

/** An immutable decision of a supervisor. */
export type Correction = {
  readonly id: string;
  readonly action: CorrectionAction;
  readonly targetEntry: TimeEntry | null;
  readonly newEntry: TimeEntry | null;
  /** Null only when voiding an entry that matches no shift. */
  readonly assignmentId: string | null;
  readonly employeeId: string;
  readonly reason: string;
  readonly supervisorName: string;
  /** When it was made on the simulated clock, UTC ISO 8601. */
  readonly simulatedAt: string;
  /** When it was made in real time, UTC ISO 8601. */
  readonly recordedAt: string;
  /** What a CONFIRM accepted; it stops applying once the shift no longer matches. */
  readonly confirmedState: string | null;
};
