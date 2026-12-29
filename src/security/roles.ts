export type Role = "employee" | "supervisor";

/** Ids are only unique within a role, so both always travel together. */
export type Person = { role: Role; id: string };

export const PIN_LENGTHS: Record<Role, number> = { employee: 4, supervisor: 6 };
