import { getDatabasePath } from "./location.ts";
import { openSqliteRepository } from "./sqlite-repository.ts";

try {
  const [name, ...rest] = process.argv.slice(2).map((value) => value.trim().replace(/\s+/g, " "));
  if (!name || rest.length > 0) throw new Error('Usage: npm run supervisors:add -- "Full Name"');
  if (name.length < 3 || name.length > 80) throw new Error("The name must have between 3 and 80 characters");

  const repository = openSqliteRepository(getDatabasePath());
  try {
    if (repository.getPlan().employees.length === 0) {
      throw new Error('The database is empty. Run "npm run db:seed" first.');
    }
    const supervisor = repository.addSupervisor(name);
    console.log(`Added supervisor ${supervisor.id}. Run "npm run pins:demo" to create a PIN.`);
  } finally {
    repository.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
