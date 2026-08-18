import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { initSchema } from "../src/lib/schema.js";

let db: DatabaseSync | null = null;

afterEach(() => {
  db?.close();
  db = null;
});

function hasTable(database: DatabaseSync, name: string): boolean {
  return !!database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
}

function schemaVersion(database: DatabaseSync): number {
  return (
    database
      .prepare("SELECT version FROM schema_version WHERE id = 1")
      .get() as {
      version: number;
    }
  ).version;
}

/**
 * Fork migrations are numbered from 100 so they still run on a database an
 * upstream build stamped past this fork's own history. That is not a theoretical
 * case: installing an upstream release and then coming back to this build leaves
 * exactly such a database behind, and Remix's tables ride along with it.
 */
describe("fork migrations", () => {
  it("drops Remix tables from a database stamped by a newer upstream build", () => {
    db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE schema_version (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_version (id, version) VALUES (1, 26);

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO settings (key, value) VALUES
        ('hotkey', 'Alt+X'),
        ('remix_hotkey', 'Control+Alt+E'),
        ('remix_enabled', 'true');

      CREATE TABLE remix_threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_active_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE remix_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id INTEGER NOT NULL REFERENCES remix_threads(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        ui_message TEXT NOT NULL
      );
      CREATE TABLE remix_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id INTEGER REFERENCES remix_threads(id) ON DELETE SET NULL,
        lane TEXT NOT NULL CHECK(lane IN ('transform','agent')),
        instruction TEXT NOT NULL,
        after_text TEXT NOT NULL
      );
      INSERT INTO remix_threads (id) VALUES (1);
    `);

    initSchema(db);

    for (const table of ["remix_threads", "remix_messages", "remix_runs"]) {
      expect(hasTable(db, table), `${table} should be gone`).toBe(false);
    }
    const leftovers = db
      .prepare("SELECT key FROM settings WHERE key LIKE 'remix%'")
      .all();
    expect(leftovers).toEqual([]);
    // Unrelated settings are untouched.
    expect(
      db.prepare("SELECT value FROM settings WHERE key = 'hotkey'").get(),
    ).toEqual({ value: "Alt+X" });
    expect(schemaVersion(db)).toBeGreaterThanOrEqual(100);
  });

  it("is a no-op on a database it has already migrated", () => {
    db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE schema_version (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        version INTEGER NOT NULL
      );
      INSERT INTO schema_version (id, version) VALUES (1, 26);
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    initSchema(db);
    const first = schemaVersion(db);
    initSchema(db);

    expect(schemaVersion(db)).toBe(first);
    expect(hasTable(db, "remix_threads")).toBe(false);
  });
});
