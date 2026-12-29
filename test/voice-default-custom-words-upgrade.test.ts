import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WORK_STREAM_COLORS } from "../src/shared/work-stream.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-voice-custom-words-upgrade-");
process.env.MISSION_HOME = home;

const {
  CURRENT_DATABASE_SCHEMA_VERSION,
  closeDb,
  migrateVoiceDefaultCustomWords,
  openDb,
  upgradeDatabaseToCurrentSchema,
} = await import("../src/server/db.ts");
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { VOICE_CONFIG_DEFAULTS, VoiceConfigSchema } = await import("../src/shared/voice.ts");
const { DEFAULT_VOICE_CUSTOM_WORDS, VOICE_CUSTOM_WORDS_MAX } = await import("../src/shared/voice-custom-words.ts");

const SIDEKICK_DEFAULT = { word: "Sidekick", heardAs: ["Side Kick"], boost: "strong" as const };

test.after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function legacyDatabase(voiceRow: string | undefined, version = 189): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = ${version};`);
  if (voiceRow !== undefined) db.prepare("INSERT INTO app_config VALUES ('voice', ?)").run(voiceRow);
  return db;
}

function readVoiceRow(db: DatabaseSync): string | undefined {
  return (db.prepare("SELECT value FROM app_config WHERE key = 'voice'").get() as { value: string } | undefined)?.value;
}

function resetDiskDb(): string {
  closeDb();
  const dbPath = join(home, "harness.db");
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  return dbPath;
}

test("fresh installs start with the Sidekick custom word and keep operator edits or removal across restarts", () => {
  assert.deepEqual(DEFAULT_VOICE_CUSTOM_WORDS, [SIDEKICK_DEFAULT]);
  assert.deepEqual(VOICE_CONFIG_DEFAULTS.customWords, [SIDEKICK_DEFAULT]);
  assert.deepEqual(VoiceConfigSchema.parse({}).customWords, [SIDEKICK_DEFAULT]);

  resetDiskDb();
  const db = openDb();
  try {
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 190);
    assert.equal(
      (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      CURRENT_DATABASE_SCHEMA_VERSION,
    );
    assert.deepEqual(getVoiceConfig().customWords, [SIDEKICK_DEFAULT]);

    // Removing the default entry persists across restarts.
    setVoiceConfig({ customWords: [] });
    assert.deepEqual(getVoiceConfig().customWords, []);
  } finally {
    closeDb();
  }

  openDb();
  try {
    assert.deepEqual(getVoiceConfig().customWords, []);

    // Editing the entry also persists across restarts.
    const edited = [{ word: "Sidekick", heardAs: ["side kick", "psychic"], boost: "normal" as const }];
    setVoiceConfig({ customWords: edited });
    assert.deepEqual(getVoiceConfig().customWords, edited);
  } finally {
    closeDb();
  }

  openDb();
  try {
    assert.deepEqual(getVoiceConfig().customWords, [
      { word: "Sidekick", heardAs: ["side kick", "psychic"], boost: "normal" },
    ]);
  } finally {
    closeDb();
  }
});

test("schema 190 appends Sidekick once to existing voice rows without one, preserving other words and settings", () => {
  const cases = [
    {
      name: "explicit empty customWords list",
      voice: {
        listeningMode: "push-to-talk",
        separatorWord: "mango",
        customWords: [],
      },
      expectedWords: [SIDEKICK_DEFAULT],
    },
    {
      name: "existing unrelated custom words",
      voice: {
        listeningMode: "always-on",
        customWords: [
          { word: "MySQL", heardAs: ["my sequel"], boost: "normal" },
          { word: "Sidekick Pro", heardAs: ["side kick pro"], boost: "gentle" },
        ],
      },
      expectedWords: [
        { word: "MySQL", heardAs: ["my sequel"], boost: "normal" },
        { word: "Sidekick Pro", heardAs: ["side kick pro"], boost: "gentle" },
        SIDEKICK_DEFAULT,
      ],
    },
    {
      name: "existing row with unrelated legacy/invalid field still migrates customWords",
      voice: {
        endOfSpeechMs: 1234,
        customWords: [{ word: "kubectl", heardAs: ["cube control"], boost: "normal" }],
      },
      expectedWords: [
        { word: "kubectl", heardAs: ["cube control"], boost: "normal" },
        SIDEKICK_DEFAULT,
      ],
    },
  ];

  for (const scenario of cases) {
    const db = legacyDatabase(JSON.stringify(scenario.voice), 189);
    try {
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(
        (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        CURRENT_DATABASE_SCHEMA_VERSION,
        scenario.name,
      );
      const migrated = JSON.parse(readVoiceRow(db)!) as Record<string, unknown>;
      assert.deepEqual(migrated, { ...scenario.voice, customWords: scenario.expectedWords }, scenario.name);
    } finally {
      db.close();
    }
  }
});

test("schema 190 does not duplicate or overwrite an existing Sidekick entry", () => {
  const existingCases = [
    {
      name: "identical Sidekick entry",
      raw: JSON.stringify({
        listeningMode: "always-on",
        customWords: [SIDEKICK_DEFAULT],
      }),
    },
    {
      name: "custom Sidekick entry with different case, forms and boost",
      raw: JSON.stringify({
        listeningMode: "always-on",
        customWords: [
          { word: "MySQL", heardAs: ["my sequel"], boost: "normal" },
          { word: "sidekick", heardAs: ["side kick", "psychic"], boost: "gentle" },
        ],
      }),
    },
    {
      name: "padded uppercase Sidekick word",
      raw: JSON.stringify({
        customWords: [{ word: "  SIDEKICK  ", heardAs: ["side kick"], boost: "normal" }],
      }),
    },
  ];

  for (const scenario of existingCases) {
    const db = legacyDatabase(scenario.raw, 189);
    try {
      db.exec(`
        CREATE TRIGGER forbid_noop_update BEFORE UPDATE ON app_config
        BEGIN
          SELECT RAISE(ABORT, 'unexpected app_config update');
        END;
      `);
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(readVoiceRow(db), scenario.raw, scenario.name);
    } finally {
      db.close();
    }
  }
});

test("existing installs without a voice row or omitting customWords get Sidekick and keep later edits or removal", () => {
  for (const initialVoiceRow of [
    undefined,
    JSON.stringify({ listeningMode: "push-to-talk", separatorWord: "tangerine" }),
    JSON.stringify({ listeningMode: "push-to-talk", separatorWord: "tangerine", customWords: [] }),
  ]) {
    const dbPath = resetDiskDb();
    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec("CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = 189;");
      if (initialVoiceRow !== undefined) {
        seed.prepare("INSERT INTO app_config VALUES ('voice', ?)").run(initialVoiceRow);
      }
    } finally {
      seed.close();
    }

    // Upgrade to current schema: Sidekick default is active.
    openDb();
    try {
      const upgraded = getVoiceConfig();
      assert.deepEqual(upgraded.customWords, [SIDEKICK_DEFAULT]);
      if (initialVoiceRow !== undefined) {
        assert.equal(upgraded.listeningMode, "push-to-talk");
        assert.equal(upgraded.separatorWord, "tangerine");
      }

      // Operator edits Sidekick.
      const edited = [{ word: "Sidekick", heardAs: ["side kick", "sidekicks"], boost: "normal" as const }];
      setVoiceConfig({ customWords: edited });
    } finally {
      closeDb();
    }

    // Restart: edit survives.
    openDb();
    try {
      assert.deepEqual(getVoiceConfig().customWords, [
        { word: "Sidekick", heardAs: ["side kick", "sidekicks"], boost: "normal" },
      ]);

      // Operator removes Sidekick completely.
      setVoiceConfig({ customWords: [] });
    } finally {
      closeDb();
    }

    // Restart after removal: stays empty.
    openDb();
    try {
      assert.deepEqual(getVoiceConfig().customWords, []);
    } finally {
      closeDb();
    }

    // Simulate main's schema 190, which did not have queued screenshots.
    const checkUpgrade = new DatabaseSync(dbPath);
    try {
      checkUpgrade.exec("ALTER TABLE pending_turns DROP COLUMN images_json; PRAGMA user_version = 190;");
      upgradeDatabaseToCurrentSchema(checkUpgrade);
      assert.deepEqual(
        (JSON.parse(readVoiceRow(checkUpgrade)!) as { customWords: unknown }).customWords,
        [],
      );
    } finally {
      checkUpgrade.close();
    }
  }
});

test("schema 190 appends Sidekick at 99 words and leaves a 100-word list untouched", () => {
  // Just under capacity (99 non-Sidekick words): appends Sidekick as the 100th entry.
  const almostFullList = Array.from({ length: VOICE_CUSTOM_WORDS_MAX - 1 }, (_, index) => ({
    word: `Word${index}`,
    heardAs: [`word ${index}`],
    boost: "normal" as const,
  }));
  const almostFullDb = legacyDatabase(JSON.stringify({ customWords: almostFullList }), 189);
  try {
    upgradeDatabaseToCurrentSchema(almostFullDb);
    const migrated = JSON.parse(readVoiceRow(almostFullDb)!) as { customWords: unknown[] };
    assert.equal(migrated.customWords.length, VOICE_CUSTOM_WORDS_MAX);
    assert.deepEqual(migrated.customWords, [...almostFullList, SIDEKICK_DEFAULT]);
    assert.deepEqual(VoiceConfigSchema.parse(migrated).customWords, [...almostFullList, SIDEKICK_DEFAULT]);
  } finally {
    almostFullDb.close();
  }

  // At 100-word capacity without Sidekick: left untouched rather than exceeding max or dropping a word.
  const fullList = Array.from({ length: VOICE_CUSTOM_WORDS_MAX }, (_, index) => ({
    word: `Word${index}`,
    heardAs: [`word ${index}`],
    boost: "normal",
  }));
  const fullRaw = JSON.stringify({ customWords: fullList });
  const fullDb = legacyDatabase(fullRaw, 189);
  try {
    upgradeDatabaseToCurrentSchema(fullDb);
    assert.equal(readVoiceRow(fullDb), fullRaw);
  } finally {
    fullDb.close();
  }
});

function seedQueuedTurn(db: DatabaseSync, imagesJson: string | null): void {
  db.exec(`CREATE TABLE pending_turns (
    id TEXT PRIMARY KEY, note_key TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, claimed_at INTEGER, last_error TEXT
  );
  INSERT INTO pending_turns VALUES ('queued', 'note', 0, 'keep waiting', 'queued', 3, 1, 2, NULL, NULL);`);
  if (imagesJson !== null) {
    db.exec("ALTER TABLE pending_turns ADD COLUMN images_json TEXT;");
    db.prepare("UPDATE pending_turns SET images_json = ? WHERE id = 'queued'").run(imagesJson);
  }
}

test("both schema 190 variants preserve queued turns and apply only the missing migration", () => {
  const customWords = [{ word: "MySQL", heardAs: ["my sequel"], boost: "normal" }];
  const voice = { listeningMode: "push-to-talk", customWords };
  const rawImages = JSON.stringify([{ uploadId: "shot-1a2b3c4d.png", name: "Screenshot.png" }]);
  for (const screenshotBranch of [false, true]) {
    const db = legacyDatabase(JSON.stringify(voice), 190);
    try {
      seedQueuedTurn(db, screenshotBranch ? rawImages : null);

      upgradeDatabaseToCurrentSchema(db);
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
      assert.deepEqual({ ...db.prepare("SELECT id, text, state, revision, images_json FROM pending_turns").get() }, {
        id: "queued", text: "keep waiting", state: "queued", revision: 3,
        images_json: screenshotBranch ? rawImages : null,
      });
      assert.deepEqual(JSON.parse(readVoiceRow(db)!), {
        ...voice, customWords: screenshotBranch ? [...customWords, SIDEKICK_DEFAULT] : customWords,
      });

      db.prepare("UPDATE app_config SET value = ? WHERE key = 'voice'").run(JSON.stringify(voice));
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(readVoiceRow(db), JSON.stringify(voice));
    } finally {
      db.close();
    }
  }
});

for (const source of ["main", "screenshot branch"]) {
  test(`schema 191 from ${source} upgrades queued images and work stream colors without restoring Sidekick`, () => {
    const voice = JSON.stringify({ listeningMode: "push-to-talk", customWords: [] });
    const fromMain = source === "main";
    const imagesJson = fromMain ? null : JSON.stringify([{ uploadId: "shot-1a2b3c4d.png", name: "Screenshot.png" }]);
    const oldColors = ["#e0714a", "#b9c33a", "#19b3b8", "#7b7ef0", "#cc66e0", "#ee6392"];
    const colors = fromMain ? WORK_STREAM_COLORS : oldColors;
    const expandedColor = "#ff4d5a";
    const existingColor = fromMain ? expandedColor : "#e0714a";
    const db = legacyDatabase(voice, 191);
    try {
      seedQueuedTurn(db, imagesJson);
      db.exec(`CREATE TABLE work_streams (
        id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL CHECK(color IN (${colors.map((color) => `'${color}'`).join(",")})),
        status TEXT NOT NULL CHECK(status IN ('open','archived')), first_task_at INTEGER,
        created_at INTEGER NOT NULL, archived_at INTEGER, updated_at INTEGER NOT NULL
      );`);
      db.prepare("INSERT INTO work_streams VALUES ('stream', 'Payments', 'payments', ?, 'archived', 2, 1, 4, 4)")
        .run(existingColor);

      upgradeDatabaseToCurrentSchema(db);
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
      assert.equal(readVoiceRow(db), voice);
      assert.deepEqual({ ...db.prepare("SELECT id, text, state, revision, images_json FROM pending_turns").get() }, {
        id: "queued", text: "keep waiting", state: "queued", revision: 3, images_json: imagesJson,
      });
      assert.deepEqual({ ...db.prepare("SELECT * FROM work_streams").get() }, {
        id: "stream", name: "Payments", name_key: "payments", color: existingColor,
        status: "archived", first_task_at: 2, created_at: 1, archived_at: 4, updated_at: 4,
      });
      const setColor = db.prepare("UPDATE work_streams SET color = ? WHERE id = 'stream'");
      setColor.run(expandedColor);
      assert.throws(() => setColor.run("#123456"), /CHECK constraint failed/);
    } finally {
      db.close();
    }
  });
}

test("the Sidekick migration does not rerun for main schema 190 and leaves missing or corrupt rows untouched", (t) => {
  // Already at 190 with Sidekick removed: never re-added.
  const removed = JSON.stringify({ listeningMode: "always-on", customWords: [] });
  const at190 = legacyDatabase(removed, 190);
  try {
    upgradeDatabaseToCurrentSchema(at190);
    assert.equal(readVoiceRow(at190), removed);
  } finally {
    at190.close();
  }

  // Above current schema: guard skips directly and full upgrade refuses without mutating.
  const future = legacyDatabase(removed, CURRENT_DATABASE_SCHEMA_VERSION + 1);
  try {
    migrateVoiceDefaultCustomWords(future);
    assert.equal(readVoiceRow(future), removed);
    assert.throws(() => upgradeDatabaseToCurrentSchema(future), /requires a newer Mission Control build/);
    assert.equal(readVoiceRow(future), removed);
  } finally {
    future.close();
  }

  // Missing, omitted-field, non-array, and malformed JSON stay untouched (fail closed).
  for (const bad of [
    undefined,
    "{",
    "null",
    "[]",
    JSON.stringify({ listeningMode: "always-on" }),
    JSON.stringify({ customWords: "nonsense" }),
    JSON.stringify({ customWords: null }),
  ]) {
    const db = legacyDatabase(bad, 189);
    try {
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(readVoiceRow(db), bad);
    } finally {
      db.close();
    }
  }

  // Serialization failure leaves the row untouched without aborting startup.
  const failingRaw = JSON.stringify({ customWords: [], injectSerializationFailure: true });
  const realStringify = JSON.stringify;
  let injectedThrows = 0;
  t.mock.method(JSON, "stringify", ((value: unknown, replacer?: unknown, space?: unknown) => {
    if (typeof value === "object" && value !== null && "injectSerializationFailure" in (value as Record<string, unknown>)) {
      injectedThrows += 1;
      throw new RangeError("injected serialization failure");
    }
    return realStringify(value, replacer as never, space as never);
  }) as typeof JSON.stringify);

  const failingDb = legacyDatabase(failingRaw, 189);
  try {
    upgradeDatabaseToCurrentSchema(failingDb);
    assert.equal(injectedThrows, 1);
    assert.equal(readVoiceRow(failingDb), failingRaw);
  } finally {
    failingDb.close();
  }
});
