import { getDatabasePath } from "../storage/location.ts";
import { openSqliteRepository } from "../storage/sqlite-repository.ts";
import { defaultConfig } from "../synthetic/config.ts";
import { createApp } from "./app.ts";
import { getPlannedRange, getStartInstant } from "./plan-range.ts";
import { createSimulatedClock } from "./simulated-clock.ts";

const HOST = "127.0.0.1";

function parsePort(value: string | undefined): number {
  if (value === undefined || value === "") return 4300;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${value}": expected a number between 1 and 65535`);
  }
  return port;
}

function fail(error: unknown): void {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

try {
  const port = parsePort(process.env.PORT);
  const path = getDatabasePath();
  const repository = openSqliteRepository(path);
  const { assignments } = repository.getPlan();
  if (assignments.length === 0) throw new Error(`Database ${path} is empty. Run "npm run db:seed" first.`);

  const clock = createSimulatedClock({
    ...getPlannedRange(assignments),
    startAt: getStartInstant(assignments, repository.getLatestRecordedInstant()),
    speed: 60,
    realNow: () => performance.now(),
  });
  createApp({ repository, clock, utcOffsetMinutes: defaultConfig.utcOffsetMinutes })
    .on("error", (error) => {
      fail(error);
      repository.close();
    })
    .listen(port, HOST, () => console.log(`Operations panel on http://${HOST}:${port}`));
} catch (error) {
  fail(error);
}
