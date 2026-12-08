import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { initDb } from "../db";
import { nightlyFiles } from "../schema";

describe("nightly_files migration", () => {
  test("adds section and priority to a database created without them", () => {
    const path = join(mkdtempSync(join(tmpdir(), "maisie-db-")), "old.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE nightly_files (
      file_path TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending',
      original_size_bytes INTEGER, cleaned_size_bytes INTEGER,
      actions TEXT DEFAULT '[]', processed_at TEXT, run_id INTEGER, error_message TEXT)`);
    old.close();

    process.env.DB_PATH = path;
    const db = initDb();
    db.insert(nightlyFiles).values({ filePath: "/a.mkv", section: "Movies", priority: 5 }).run();
    const row = db.select().from(nightlyFiles).get();
    expect(row).toMatchObject({ filePath: "/a.mkv", section: "Movies", priority: 5 });
  });

  test("fresh databases have the columns", () => {
    process.env.DB_PATH = ":memory:";
    const db = initDb();
    db.insert(nightlyFiles).values({ filePath: "/b.mkv", section: "TV", priority: 1 }).run();
    expect(db.select().from(nightlyFiles).get()?.section).toBe("TV");
  });
});
