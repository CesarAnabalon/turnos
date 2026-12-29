# Shift manager: synthetic data, attendance rules, live panel, review, simulator and clock-in page

The pages are in Spanish. Code, commands and this document are in English.

Deterministic generator of shift plans and clock events for a fictional company. No real data is involved. It stands in for a real clock until one is connected. Attendance rules turn the plan and the events into one record per assignment.

## Run

Requires Node 22.18 or later. There is nothing to install.

```sh
npm run generate    # 1. write the synthetic data to data/
npm run db:seed     # 2. import it into the database
npm run supervisors:add -- "Full Name"   # 3. add at least one supervisor
npm run pins:demo   # 4. create a PIN for everyone who has none
npm start           # 5. open http://127.0.0.1:4300
```

Other commands:

```sh
npm run generate -- --seed 7 --days 30 --out data
npm run evaluate
npm run db:seed -- --reset
npm run pins:reset -- EMP-018   # or SUP-001
npm test
```

Restart the server after `db:seed`: it reads the plan only when it starts.

The same configuration always gives the same data. Other settings live in `src/synthetic/config.ts`.

## Output

Each run overwrites these six files in `data/`:

| File | Content |
| --- | --- |
| `sectors.json` | Sectors and their minimum coverage |
| `employees.json` | Employees and their sector |
| `shifts.json` | Shift definitions, in local time |
| `assignments.json` | The plan: who should work, and when |
| `time-entries.json` | Clock events: what was punched |
| `ground-truth.json` | Which anomalies were injected into each assignment |

Clock events do not reference the plan, because a real clock does not know it. Matching the two is the application's job.

**`ground-truth.json` is for tests and evaluation only and must never feed the app.** Real data will not have it. It records what happened even when no punch shows it: an employee can be late and also have a missing IN.

## Database

The server reads only from a SQLite file, `data/turnos.db` by default. Set `TURNOS_DB` to use another path, for every command.

- **Punches are never changed or deleted.** Triggers reject it. When a manual punch replaces synthetic ones, those are listed in `superseded_entries` and left out of reads.
- **`db:seed` replaces everything.** If the database holds manual punches, corrections, PINs or supervisors, it stops and says how many would be lost. `--reset` discards them. It never imports `ground-truth.json`.
- **Restarting keeps the punches.** The simulated clock starts at the latest manual punch or correction if that is later than the usual start.
- **Older databases are migrated** the first time any command or the server opens them, in one transaction. Stop the server and copy the database file, with its `-wal` and `-shm` files if present, before updating.

SQLite suits a single server on one machine, and `node:sqlite` is still experimental in Node 22, hence the warning it prints. To move to PostgreSQL, write another implementation of the `Repository` type in `src/storage/repository.ts` and open it in `src/server/main.ts` and in the three commands in `src/storage/`. The interface is synchronous, so its callers would also need to await it. The attendance rules do not know about storage.

## PINs and sessions

- **PINs have 4 digits for employees and 6 for supervisors.** They are stored only as salted scrypt hashes. Nobody can read one back; it can only be replaced.
- `pins:demo` writes the PINs to `demo-pins.json`, next to the database, so you can try the app. **That file is plain text and for the demo only.** Git ignores it in `data/`; if `TURNOS_DB` points elsewhere, keep it out of version control. The server never reads it.
- `pins:reset` replaces one person's PIN, lifts their lock and closes their open sessions, even while the server is running.
- **Five wrong PINs in a row lock that person for 5 minutes**, also across restarts. Anyone can cause this for a colleague, which is the price of a short PIN.
- **An employee session lasts 5 minutes** from sign-in or the last punch. **A supervisor session lasts 8 hours**, so the live panel can stay open, but changing anything needs a PIN entered in the last 10 minutes; the page asks for it again. A session lives in a cookie that scripts cannot read, and in the server's memory, so a restart signs everyone out. Sessions and locks use real time, not the simulated clock.

Not covered yet, and needed before real use:

- HTTPS. The server speaks plain HTTP and listens on 127.0.0.1 only; it must not be exposed.
- Backups of the database.
- Limits by sector: every supervisor sees and corrects everyone. Adding a supervisor needs access to the server, and there is no command to remove one.
- Approval by a second person, or employees disputing a correction.

## Who can do what

| | Without signing in | Employee | Supervisor |
| --- | --- | --- | --- |
| Names and sectors of employees, names of supervisors | Yes | Yes | Yes |
| Punch, see own hours and corrections (`/clock`) | No | Own only | No |
| Live panel, simulator, review | No | No | Yes |
| Move the simulated clock, save corrections | No | No | With a recent PIN |

Each route declares its access in `src/server/app.ts`. `tests/supervisor.test.ts` holds the expected table and fails if a route is added without being listed there.

A browser holds one session. When an employee signs in, any supervisor session in that browser ends.

## Review and corrections

Open http://127.0.0.1:4300/review. It lists the shifts with a missing punch, inconsistent punches or an absence, and the punches that match no shift, for the last seven days by default. Any other shift that has started can be found by person and date.

| Action | Effect |
| --- | --- |
| Agregar | Adds an entry or exit that was never punched |
| Cambiar | A new punch takes the place of the original, with another time or type |
| Anular | The punch no longer counts |
| Confirmar sin cambios | The shift is accepted as it is and leaves the list, until its punches or its result change |

Every action needs a reason, and the page shows the result before saving. The new time cannot be later than the simulated time and must belong to the same shift. If the shift changed while the form was open, nothing is saved.

The attendance rules do not change: corrections only decide which punches they receive.

**Audit.** The original punch, the new one, the supervisor, the reason, the simulated time and the real time are all kept, and the person affected can see them on the clock-in page, except the times of the change. The database rejects editing or deleting any of it, and allows one correction per punch; a correcting punch can be corrected in turn. **This protects against mistakes and against the application, not against someone with access to the file**, who can still alter it. Detecting that would need signed or external records.

If a supervisor adds or changes a punch in a shift that is still running, the synthetic punches still to come for it are dropped, as with a manual punch. Punches already made stay.

## Attendance rules

`detectAttendance` in `src/domain/attendance.ts` is a pure function. The current time is passed in as `asOf`.

- **Matching:** an entry belongs to the employee's assignment whose planned start (IN) or end (OUT) is nearest, from 4 hours before the shift to 4 hours after it. Entries that fit none are returned as unmatched.
- **Tolerance:** a deviation up to the shift's tolerance counts as 0. Beyond it, minutes count from the planned time.
- **Repeated punches:** the first is kept. Others of the same type within 5 minutes are duplicates; later ones are listed as extra and flagged for review.
- **Unknown is not zero:** without an IN, lateness is `null`. Without an OUT, early leave and overtime are `null`.
- **Absences and missing punches** are only declared 4 hours after the planned end. Until then the assignment is scheduled, pending or in progress.

The 4-hour and 5-minute limits are policy defaults and can be changed.

## Evaluation

`npm run evaluate` runs the rules on `data/` and compares the result with the ground truth. Use `--data` to read another directory. Anomalies that leave no trace, such as being late with a missing IN, are listed separately and still count as misses.

**A high score does not predict accuracy on real data.** The rules and the generator share assumptions: the same tolerance, duplicates a few minutes apart, and no breaks (see below). The score shows that the rules are implemented correctly, not that they fit how people really punch.

## Live panel

With the server running, open http://127.0.0.1:4300 and sign in as a supervisor. Set `PORT` to use another port.

The panel replays the data on a simulated clock that you can pause, speed up or move. It starts five minutes into the first shift of the third day. It never reads `ground-truth.json`. Punching is done on the clock-in page.

A shift is active from its planned start until just before its planned end. "Planned" counts active assignments. **Only "Presente" counts as coverage.**

| Person | Meaning |
| --- | --- |
| Presente | Shift active, IN and no OUT |
| Por llegar | Shift active, no punches yet, still within tolerance |
| Sin llegar | Shift active, no punches, beyond tolerance |
| Salida registrada | Punched OUT before the shift ended |
| Llegada anticipada | Punched IN, shift not started |
| Salida pendiente u horas extra | Shift ended, no OUT yet. It may be overtime or a forgotten OUT: the punches cannot tell |
| Salida sin entrada | Punched OUT, but no IN is recorded |

| Sector | Meaning |
| --- | --- |
| Cubierto | People present reach the minimum |
| Iniciando | Below the minimum, but expected people could still reach it |
| Por debajo del mínimo | Below the minimum even if everyone expected arrives |

Limits to know:

- **A manual punch takes over that shift.** The synthetic punches still to come for that person and shift are superseded, so their OUT must also be punched by hand.
- Someone who punches OUT and then IN again during a shift stays as "Salida registrada" and is marked for review, because the rules keep the first punch of each type.

## Clock-in page

With the server running, open http://127.0.0.1:4300/clock or follow the "Fichar" link. It needs no supervisor. Choose your name, enter your PIN, then press the large button to clock in or out. The page suggests the punch that fits your shift; the opposite one is available below it. It also shows your planned and actual times and your current week.

- The page returns to the list of names after 60 seconds without interaction, with a notice 20 seconds before. That, changing person and leaving the page all sign out. The person and the PIN are never stored in the browser.
- Punches use the simulated time.
- Missing data reads "No registrada". Worked time counts only shifts with both punches, and the page says how many were left out.
- The week runs from Monday to Sunday. A night shift belongs to the day it starts, so early on a Monday the shift in course may belong to the previous week.

## What-if simulator

With the server running, open http://127.0.0.1:4300/simulator or follow the "¿Qué pasa si...?" link. Pick a day, tick the people who would be absent, and see which sectors would fall below their minimum in each shift. Nothing is saved: the plan, the punches and the clock stay as they are.

What it assumes:

- Everyone else on the plan shows up and stays for the whole shift.
- Only shifts that have not started at the simulated time are projected. A night shift belongs to the day it starts.
- Punches are ignored, including the synthetic ones already generated for later days, because using them would leak the future.

What each result means:

- **Quedaría sin cubrir:** the plan met the minimum, and these absences break it.
- **Ya sin cubrir:** the plan falls short even without them.
- **En el límite:** exactly the minimum, so one more absence would uncover it.

It does not predict who will be absent or how likely that is, and it does not suggest replacements.

## Assumptions

Employees punch only when they enter and leave, never for breaks. Worked minutes therefore include any break.

All rates and minute ranges are invented, not measured. Do not draw conclusions about a real company from them. The absence rate applies to all assignments; the other rates apply to attended ones.

`minimumCoverage` is the number of people needed **per sector, per shift, per day**. It is 1 everywhere because 20 employees across 9 sector/shift teams leave two or three people per team. The default plan always meets it, but often with exactly one person, so a single absence can leave a shift empty.

## Known simplifications

- Each employee keeps one fixed shift and a 5-on/2-off cycle. There are no rotations, holidays, vacations or replacements.
- The UTC offset is fixed; daylight saving is not modelled.
- Anomalies are independent of person, weekday and season.
- Punches fall on whole minutes and come from a single source.
- An assignment never misses both punches, since that would look like an absence.
