import type { ShiftAssignment } from "../domain/types.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Outside the planned period every sector would wrongly look under its minimum. */
export function getPlannedRange(assignments: readonly ShiftAssignment[]): { min: number; max: number } {
  if (assignments.length === 0) throw new Error("The plan has no assignments");
  let min = Infinity;
  let max = -Infinity;
  for (const { startsAt, endsAt } of assignments) {
    min = Math.min(min, Date.parse(startsAt));
    max = Math.max(max, Date.parse(endsAt));
  }
  return { min, max: max - MINUTE_MS };
}

/** First and last local dates on which a shift starts. */
export function getPlannedDates(assignments: readonly ShiftAssignment[]): { first: string; last: string } {
  if (assignments.length === 0) throw new Error("The plan has no assignments");
  const dates = assignments.map((assignment) => assignment.date).sort();
  return { first: dates[0], last: dates[dates.length - 1] };
}

/** Five minutes into the first shift that starts two or more days in, while people arrive. */
export function getInitialInstant(assignments: readonly ShiftAssignment[]): number {
  const { min } = getPlannedRange(assignments);
  let start = Infinity;
  for (const { startsAt } of assignments) {
    const time = Date.parse(startsAt);
    if (time >= min + 2 * DAY_MS) start = Math.min(start, time);
  }
  return (start === Infinity ? min : start) + 5 * MINUTE_MS;
}

/** Never before the latest punch or correction made by hand, so what earlier runs saved is visible. */
export function getStartInstant(assignments: readonly ShiftAssignment[], latestRecorded: string | null): number {
  const initial = getInitialInstant(assignments);
  return latestRecorded === null ? initial : Math.max(initial, Date.parse(latestRecorded));
}
