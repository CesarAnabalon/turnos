# Turnos

An employee shift manager: people clock in and out with a PIN, and supervisors see who is working, which sectors are short-staffed, and what needs correcting.

It runs on Node.js with no dependencies to install. The interface is in Spanish; the code and documentation are in English.

> **Project status:** a working prototype with fictional people and synthetic data. It is not ready for real employees yet; see [Before real use](#before-real-use).

![Live panel showing three sectors, the people present in each and the latest punches](docs/screenshots/live-panel.jpg)

## What it does

- **Clock in and out.** Each person chooses their name, enters a PIN and presses one large button. They also see their week: hours worked, late arrivals and missing punches.
- **Live panel.** Who should be working, who is, and which sectors are below their minimum.
- **What-if simulator.** Mark people as absent on a future day and see which sectors would be left uncovered. Nothing is saved.
- **Review and corrections.** Supervisors fix forgotten or wrong punches, always with a reason. The original punch is never deleted, and the person affected can see the change.

| Clock in | What if |
| --- | --- |
| ![Personal clock-in screen with the time, the shift and a large button](docs/screenshots/clock-in.jpg) | ![Simulator table with people per sector and shift before and after absences](docs/screenshots/simulator.jpg) |

A correction shows its effect before it is saved:

![Adding a forgotten exit, with the shift's status and worked time before and after](docs/screenshots/review.jpg)

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or later. There is no `npm install` step.

```sh
git clone https://github.com/CesarAnabalon/turnos.git
cd turnos

npm run generate                        # create the synthetic data
npm run db:seed                         # load it into the database
npm run supervisors:add -- "Your Name"  # add a supervisor
npm run pins:demo                       # create a PIN for everyone
npm start
```

Then open:

- **http://127.0.0.1:4300/clock** to clock in as an employee (4-digit PIN)
- **http://127.0.0.1:4300** for the supervisor pages (6-digit PIN)

The demo PINs are in `data/demo-pins.json`, which Git ignores. Node prints a warning about SQLite being experimental; it is expected.

The app replays its data on a **simulated clock**, which a supervisor can pause, speed up or move from the live panel.

## How it works

```mermaid
flowchart LR
  P[Planned shifts] --> R[Attendance rules]
  E[Punches] --> C[Corrections applied]
  C --> R
  R --> L[Live panel]
  R --> M[Personal page]
  R --> V[Review list]
  P --> S[What-if simulator]
```

The plan says what should happen and the punches say what did happen. They are stored separately, and lateness, absences and overtime are always worked out by comparing them.

- **The rules are pure functions.** They receive the data and the current time, and know nothing about the database, the server or the screen.
- **Punches are append-only.** The database rejects changing or deleting them. A correction adds a new record that points to the original.
- **Unknown is not zero.** If a punch is missing, the hours are shown as not recorded instead of being guessed.

| Folder | Content |
| --- | --- |
| `src/domain` | Attendance, coverage, simulation and review rules |
| `src/server` | HTTP server, sessions and access control |
| `src/storage` | SQLite database and its commands |
| `src/security` | PIN hashing and roles |
| `src/web` | The pages, in plain HTML, CSS and JavaScript |
| `src/synthetic` | Synthetic data generator |
| `src/evaluation` | Compares the rules with the known answers |

## Tests

```sh
npm test           # the full test suite
npm run evaluate   # how many injected anomalies the rules find
```

On the default synthetic data, the rules find every anomaly that leaves a trace in the punches, with no false alarms. The generator and the rules share assumptions, so **this shows that the rules are implemented correctly, not how they would perform on real data**.

## Security

- PINs are stored only as salted scrypt hashes. Five wrong attempts lock the person for five minutes.
- Every route declares who may use it, and a test fails if a new route is not listed.
- Employees see only their own hours. Supervisors cannot punch.
- Saving a correction needs a PIN entered in the last ten minutes.

### Before real use

These are missing on purpose, and each one matters with real employees:

- **HTTPS.** The server speaks plain HTTP and listens only on the local machine. Do not expose it.
- **Backups** of the database.
- **A safe way to hand out PINs.** The demo writes them to a plain text file.
- **Removing supervisors** and limiting them to their own sector.
- **A legal review.** Rules on recording working time and keeping employee data vary by country.

## Documentation

[docs/reference.md](docs/reference.md) covers every command, the meaning of each status, the attendance rules, corrections, access, assumptions and known limits.
