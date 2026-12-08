import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { initDb } from "../../../services/db";
import { nightlyFiles, nightlyRuns } from "../../../services/schema";
import {
  getStatus,
  initNightly,
  isNightlyEnabled,
  manualStart,
  queueFileNow,
  stopNightly,
} from "../nightly-runner";

const savedEnv = process.env.NIGHTLY_ENABLED;

function makeConfig(dir: string) {
  process.env.DB_PATH = ":memory:";
  const db = initDb();
  const plexDbPath = join(dir, "plex.db");
  const plex = new Database(plexDbPath);
  plex.exec("CREATE TABLE media_parts (file TEXT)");
  plex.exec("INSERT INTO media_parts VALUES ('/media/Movies/a.mp4')");
  plex.close();
  // A window that never contains "now", so only explicit calls could start a run.
  const h = new Date().getHours();
  const windowStart = (h + 6) % 24;
  const windowEnd = (h + 7) % 24;
  return {
    db,
    plexDbPath,
    cfg: {
      db,
      dsm: null,
      windowStart,
      windowEnd,
      moviePaths: [],
      tvPaths: [],
      plexDbPath,
      plexMediaPrefix: "/media/",
      plexHostPrefix: "/mnt/nas/plex-library/",
    },
  };
}

beforeEach(() => {
  stopNightly();
});

afterEach(() => {
  stopNightly();
  if (savedEnv === undefined) delete process.env.NIGHTLY_ENABLED;
  else process.env.NIGHTLY_ENABLED = savedEnv;
});

describe("isNightlyEnabled", () => {
  test("defaults to enabled when unset or unrecognized", () => {
    expect(isNightlyEnabled({})).toBe(true);
    expect(isNightlyEnabled({ NIGHTLY_ENABLED: "true" })).toBe(true);
    expect(isNightlyEnabled({ NIGHTLY_ENABLED: "" })).toBe(true);
  });

  test("false, 0 and off disable it, case-insensitively", () => {
    for (const v of ["false", "FALSE", "0", "off", "Off", " false "]) {
      expect(isNightlyEnabled({ NIGHTLY_ENABLED: v })).toBe(false);
    }
  });
});

describe("nightly runner disabled", () => {
  beforeEach(() => {
    process.env.NIGHTLY_ENABLED = "false";
  });

  test("init starts no interval, logs one DISABLED line, does no work", () => {
    const dir = mkdtempSync(join(tmpdir(), "nightly-"));
    const { db, cfg } = makeConfig(dir);
    const intervalSpy = spyOn(globalThis, "setInterval");
    const logSpy = spyOn(console, "log").mockImplementation(() => {});

    initNightly(cfg);

    const lines = logSpy.mock.calls.map((c) => String(c[0]));
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes("DISABLED"))).toHaveLength(1);
    expect(db.select().from(nightlyRuns).all()).toHaveLength(0);
    intervalSpy.mockRestore();
    logSpy.mockRestore();
  });

  test("manualStart refuses and no run is created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightly-"));
    const { db, cfg } = makeConfig(dir);
    initNightly(cfg);

    const result = await manualStart();

    expect(result.started).toBe(false);
    expect(result.reason).toContain("NIGHTLY_ENABLED");
    await Bun.sleep(50);
    expect(db.select().from(nightlyRuns).all()).toHaveLength(0);
    expect(getStatus().running).toBe(false);
  });

  test("webhook queueing is a no-op, even before init", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightly-"));
    const { db, cfg } = makeConfig(dir);
    await queueFileNow("/mnt/nas/plex-library/Movies/before-init.mp4");
    initNightly(cfg);
    await queueFileNow("/mnt/nas/plex-library/Movies/a.mp4");
    expect(db.select().from(nightlyFiles).all()).toHaveLength(0);
  });

  test("Plex DB is left untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightly-"));
    const { cfg, plexDbPath } = makeConfig(dir);
    initNightly(cfg);
    await manualStart();
    await queueFileNow("/mnt/nas/plex-library/Movies/a.mp4");
    await Bun.sleep(50);
    const plex = new Database(plexDbPath, { readonly: true });
    const rows = plex.query("SELECT file FROM media_parts").all();
    plex.close();
    expect(rows).toEqual([{ file: "/media/Movies/a.mp4" }]);
  });

  test("status reports enabled: false", () => {
    expect(getStatus().enabled).toBe(false);
  });
});

describe("nightly runner enabled (default)", () => {
  beforeEach(() => {
    delete process.env.NIGHTLY_ENABLED;
  });

  test("status reports enabled, webhook queues a file, manualStart runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nightly-"));
    const { db, cfg } = makeConfig(dir);
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    initNightly(cfg);
    expect(getStatus().enabled).toBe(true);

    // Use a non-media path so a run, if started, has nothing to convert.
    await queueFileNow("/nonexistent/queued.txt");
    expect(db.select().from(nightlyFiles).all()).toHaveLength(1);

    const result = await manualStart();
    expect(result.started).toBe(true);
    logSpy.mockRestore();
  });
});
