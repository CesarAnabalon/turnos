-- Schema version 1, dumped from a database it created. Frozen: the migration test starts from it.
CREATE TABLE sectors (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    minimum_coverage INTEGER NOT NULL CHECK (minimum_coverage >= 0)
  ) STRICT;
CREATE TABLE employees (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    sector_id TEXT NOT NULL REFERENCES sectors (id)
  ) STRICT;
CREATE TABLE shifts (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    tolerance_minutes INTEGER NOT NULL CHECK (tolerance_minutes >= 0)
  ) STRICT;
CREATE TABLE assignments (
    id TEXT PRIMARY KEY NOT NULL,
    employee_id TEXT NOT NULL REFERENCES employees (id),
    shift_id TEXT NOT NULL REFERENCES shifts (id),
    date TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL
  ) STRICT;
CREATE TABLE time_entries (
    id TEXT PRIMARY KEY NOT NULL,
    employee_id TEXT NOT NULL REFERENCES employees (id),
    type TEXT NOT NULL CHECK (type IN ('IN', 'OUT')),
    occurred_at TEXT NOT NULL,
    source TEXT NOT NULL
  ) STRICT;
CREATE INDEX time_entries_by_source ON time_entries (source, occurred_at);
CREATE TRIGGER time_entries_no_update BEFORE UPDATE ON time_entries
  BEGIN SELECT RAISE(ABORT, 'time_entries is append-only'); END;
CREATE TRIGGER time_entries_no_delete BEFORE DELETE ON time_entries
  BEGIN SELECT RAISE(ABORT, 'time_entries is append-only'); END;
CREATE TRIGGER time_entries_no_replace BEFORE INSERT ON time_entries
  WHEN EXISTS (SELECT 1 FROM time_entries WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'time_entries is append-only'); END;
CREATE TABLE superseded_entries (
    entry_id TEXT PRIMARY KEY NOT NULL REFERENCES time_entries (id),
    superseded_by TEXT NOT NULL REFERENCES time_entries (id)
  ) STRICT;
CREATE TRIGGER superseded_entries_no_update BEFORE UPDATE ON superseded_entries
  BEGIN SELECT RAISE(ABORT, 'superseded_entries is append-only'); END;
CREATE TRIGGER superseded_entries_no_delete BEFORE DELETE ON superseded_entries
  BEGIN SELECT RAISE(ABORT, 'superseded_entries is append-only'); END;
CREATE TRIGGER superseded_entries_no_replace BEFORE INSERT ON superseded_entries
  WHEN EXISTS (SELECT 1 FROM superseded_entries WHERE entry_id = NEW.entry_id)
  BEGIN SELECT RAISE(ABORT, 'superseded_entries is append-only'); END;
CREATE TABLE credentials (
    employee_id TEXT PRIMARY KEY NOT NULL REFERENCES employees (id),
    salt BLOB NOT NULL,
    hash BLOB NOT NULL,
    cost INTEGER NOT NULL,
    block_size INTEGER NOT NULL,
    parallelization INTEGER NOT NULL
  ) STRICT;
CREATE TABLE sign_in_attempts (
    employee_id TEXT PRIMARY KEY NOT NULL REFERENCES employees (id),
    failures INTEGER NOT NULL,
    locked_until INTEGER
  ) STRICT;
PRAGMA user_version = 1;
