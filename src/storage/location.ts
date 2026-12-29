import { dirname, join, resolve } from "node:path";

export const getDatabasePath = (): string => resolve(process.env.TURNOS_DB || "data/turnos.db");

/** Kept next to the database it belongs to. Only the PIN command uses it, never the server. */
export const getDemoPinsPath = (): string => join(dirname(getDatabasePath()), "demo-pins.json");
