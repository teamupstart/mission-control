import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-voice-on-screen-upgrade-");
process.env.MISSION_HOME = home;

const {
  CURRENT_DATABASE_SCHEMA_VERSION,
  closeDb,
  migrateVoiceOnScreenDefaults,
  openDb,
  upgradeDatabaseToCurrentSchema,
} = await import("../src/server/db.ts");
const { getUiConfig, setUiConfig, setVoiceConfirmation, setVoiceIndicator, storedVoiceUi } = await import("../src/server/ui-config.ts");
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { VOICE_CONFIG_DEFAULTS, VOICE_UI_DEFAULTS, VoiceConfigSchema, VoiceUiConfigPatchSchema, VoiceUiConfigSchema } = await import("../src/shared/voice.ts");
const { UiConfigSchema } = await import("../src/shared/protocol.ts");

test.after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function legacyDatabase(rows: { voice?: string; ui?: string }, version = 159): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = ${version};`);
  if (rows.voice !== undefined) db.prepare("INSERT INTO app_config VALUES ('voice', ?)").run(rows.voice);
  if (rows.ui !== undefined) db.prepare("INSERT INTO app_config VALUES ('ui', ?)").run(rows.ui);
  return db;
}

function readRow(db: DatabaseSync, key: "voice" | "ui"): string | undefined {
  return (db.prepare("SELECT value FROM app_config WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

test("fresh installs and missing fields default to Floating capsule, Corner toast, status line, edge light, and 50 transcript words", () => {
  assert.equal(VOICE_CONFIG_DEFAULTS.transcriptStyle, "capsule");
  assert.equal(VOICE_CONFIG_DEFAULTS.transcriptWords, 50);
  assert.equal(VOICE_UI_DEFAULTS.confirmation, "toast");
  assert.deepEqual(VOICE_UI_DEFAULTS.indicators, ["status-line", "edge"]);
  assert.equal(VoiceConfigSchema.parse({}).transcriptStyle, "capsule");
  assert.equal(VoiceConfigSchema.parse({}).transcriptWords, 50);
  assert.deepEqual(VoiceUiConfigSchema.parse({}), { confirmation: "toast", indicators: ["status-line", "edge"] });
  assert.deepEqual(UiConfigSchema.parse({}).voice, { confirmation: "toast", indicators: ["status-line", "edge"] });

  const db = openDb();
  try {
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 160);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    const voice = getVoiceConfig();
    assert.equal(voice.transcriptStyle, "capsule");
    assert.equal(voice.transcriptWords, 50);
    assert.deepEqual(getUiConfig(false).voice, { confirmation: "toast", indicators: ["status-line", "edge"] });
    assert.deepEqual(storedVoiceUi(), { confirmation: "toast", indicators: ["status-line", "edge"] });
  } finally {
    closeDb();
  }
});

test("schema 160 migrates existing users with different on-screen settings once while preserving unrelated preferences", () => {
  const cases = [
    {
      name: "previous defaults",
      voice: {
        listeningMode: "push-to-talk",
        muted: true,
        hotkey: "cmd+shift+v",
        showTranscript: false,
        transcriptStyle: "card",
        transcriptCorner: "bottom-left",
        transcriptWords: 20,
        endOfSpeechMs: 5000,
        separatorWord: "mango",
      },
      ui: {
        layout: "console",
        skin: "daylight",
        richText: false,
        keybindings: { select: "shift+Tab" },
        voice: { confirmation: "pill", indicators: ["status-line"] },
      },
      expectedIndicators: ["status-line", "edge"],
    },
    {
      name: "custom non-default values with other indicators and status line off",
      voice: {
        listeningMode: "always-on",
        transcriptStyle: "card",
        transcriptWords: 12,
        planFormsByVoice: false,
        heardLog: false,
      },
      ui: {
        layout: "board",
        groupBoardByRepo: false,
        voice: { confirmation: "popover", indicators: ["topbar", "composer"] },
      },
      expectedIndicators: ["topbar", "composer", "status-line", "edge"],
    },
    {
      name: "capsule with custom word limit and all indicators disabled",
      voice: {
        transcriptStyle: "capsule",
        transcriptWords: 95,
        focusBringsForward: true,
      },
      ui: {
        layout: "console",
        voice: { confirmation: "pill", indicators: [] },
      },
      expectedIndicators: ["status-line", "edge"],
    },
    {
      name: "legacy ui record with retired grid layout and unshipped skin still migrates voice",
      voice: {
        transcriptStyle: "card",
        transcriptWords: 33,
      },
      ui: {
        layout: "grid",
        skin: "future-skin",
        voice: { confirmation: "popover", indicators: ["edge"] },
      },
      expectedIndicators: ["edge", "status-line"],
    },
  ];

  for (const scenario of cases) {
    const db = legacyDatabase({
      voice: JSON.stringify(scenario.voice),
      ui: JSON.stringify(scenario.ui),
    });
    try {
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(
        (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        CURRENT_DATABASE_SCHEMA_VERSION,
        scenario.name,
      );

      const migratedVoice = JSON.parse(readRow(db, "voice")!) as Record<string, unknown>;
      assert.deepEqual(
        migratedVoice,
        { ...scenario.voice, transcriptStyle: "capsule", transcriptWords: 50 },
        `${scenario.name}: only transcriptStyle and transcriptWords change in voice`,
      );
      VoiceConfigSchema.parse(migratedVoice);

      const migratedUi = JSON.parse(readRow(db, "ui")!) as Record<string, unknown>;
      assert.deepEqual(
        migratedUi,
        {
          ...scenario.ui,
          voice: { confirmation: "toast", indicators: scenario.expectedIndicators },
        },
        `${scenario.name}: only ui.voice confirmation and required indicators change`,
      );
      VoiceUiConfigSchema.parse(migratedUi.voice);
    } finally {
      db.close();
    }
  }
});

test("subsequent user edits after schema 160 persist across restarts without being reset", () => {
  const dbPath = join(home, "harness.db");
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });

  // Seed a pre-160 database on disk with old values and unrelated settings.
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec("CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = 159;");
    seed.prepare("INSERT INTO app_config VALUES ('voice', ?)").run(JSON.stringify({
      listeningMode: "push-to-talk",
      transcriptStyle: "card",
      transcriptWords: 18,
      separatorWord: "tangerine",
    }));
    seed.prepare("INSERT INTO app_config VALUES ('ui', ?)").run(JSON.stringify({
      layout: "console",
      richText: false,
      voice: { confirmation: "popover", indicators: ["topbar"] },
    }));
  } finally {
    seed.close();
  }

  // First open: schema 160 migration applies the new defaults once.
  openDb();
  try {
    const migratedVoice = getVoiceConfig();
    assert.equal(migratedVoice.transcriptStyle, "capsule");
    assert.equal(migratedVoice.transcriptWords, 50);
    assert.equal(migratedVoice.listeningMode, "push-to-talk");
    assert.equal(migratedVoice.separatorWord, "tangerine");

    const migratedUi = getUiConfig();
    assert.equal(migratedUi.layout, "console");
    assert.equal(migratedUi.richText, false);
    assert.equal(migratedUi.voice.confirmation, "toast");
    assert.deepEqual(migratedUi.voice.indicators, ["topbar", "status-line", "edge"]);

    // User subsequently changes all five settings away from the new defaults.
    setVoiceConfig({ transcriptStyle: "card", transcriptWords: 25 });
    setVoiceConfirmation("pill");
    setVoiceIndicator("edge", false);
    setVoiceIndicator("status-line", false);
    setUiConfig({ layout: "board" });
  } finally {
    closeDb();
  }

  // Second open (simulated daemon restart): user changes survive and are not reset.
  openDb();
  try {
    const afterVoice = getVoiceConfig();
    assert.equal(afterVoice.transcriptStyle, "card");
    assert.equal(afterVoice.transcriptWords, 25);
    assert.equal(afterVoice.listeningMode, "push-to-talk");
    assert.equal(afterVoice.separatorWord, "tangerine");

    const afterUi = getUiConfig();
    assert.equal(afterUi.layout, "board");
    assert.equal(afterUi.richText, false);
    assert.equal(afterUi.voice.confirmation, "pill");
    assert.deepEqual(afterUi.voice.indicators, ["topbar"]);
  } finally {
    closeDb();
  }
});

test("schema 160 never reruns on databases already at or past 160 and leaves missing or corrupt rows untouched", () => {
  const alreadyMigratedVoice = JSON.stringify({ transcriptStyle: "card", transcriptWords: 15 });
  const alreadyMigratedUi = JSON.stringify({ layout: "console", voice: { confirmation: "pill", indicators: [] } });
  const current = legacyDatabase({ voice: alreadyMigratedVoice, ui: alreadyMigratedUi }, 160);
  try {
    upgradeDatabaseToCurrentSchema(current);
    assert.equal(readRow(current, "voice"), alreadyMigratedVoice);
    assert.equal(readRow(current, "ui"), alreadyMigratedUi);
  } finally {
    current.close();
  }

  // Above the current schema version: the >= 160 guard skips migration directly, and full upgrade refuses newer schemas without mutating rows.
  const future = legacyDatabase({ voice: alreadyMigratedVoice, ui: alreadyMigratedUi }, CURRENT_DATABASE_SCHEMA_VERSION + 1);
  try {
    migrateVoiceOnScreenDefaults(future);
    assert.equal(readRow(future, "voice"), alreadyMigratedVoice);
    assert.equal(readRow(future, "ui"), alreadyMigratedUi);
    assert.throws(() => upgradeDatabaseToCurrentSchema(future), /requires a newer Mission Control build/);
    assert.equal(readRow(future, "voice"), alreadyMigratedVoice);
    assert.equal(readRow(future, "ui"), alreadyMigratedUi);
  } finally {
    future.close();
  }

  // Already matching defaults and missing voice key trigger no UPDATE and preserve exact formatting.
  const alreadyMatchingVoice = '{  "listeningMode": "always-on",  "transcriptStyle": "capsule",  "transcriptWords": 50  }';
  const noVoiceUi = '{  "layout": "console",  "richText": false  }';
  const matching = legacyDatabase({ voice: alreadyMatchingVoice, ui: noVoiceUi }, 159);
  try {
    matching.exec(`
      CREATE TRIGGER forbid_noop_update BEFORE UPDATE ON app_config
      BEGIN
        SELECT RAISE(ABORT, 'unexpected app_config update');
      END;
    `);
    upgradeDatabaseToCurrentSchema(matching);
    assert.equal(readRow(matching, "voice"), alreadyMatchingVoice);
    assert.equal(readRow(matching, "ui"), noVoiceUi);
  } finally {
    matching.close();
  }

  // Indicator lists at the pre-160 32-entry limit (including a known unrelated indicator at the
  // tail) preserve every existing entry while enabling status-line and edge within VOICE_INDICATORS_MAX.
  const pre160Max = 32;
  const capacityCases = [
    {
      name: "32 entries (pre-160 max) missing both required indicators with known indicator at tail",
      indicators: [...Array.from({ length: pre160Max - 1 }, (_, i) => `future-${i}`), "topbar"],
      expected: [...Array.from({ length: pre160Max - 1 }, (_, i) => `future-${i}`), "topbar", "status-line", "edge"],
    },
    {
      name: "32 entries (pre-160 max) missing status-line only",
      indicators: ["edge", ...Array.from({ length: pre160Max - 2 }, (_, i) => `future-${i}`), "topbar"],
      expected: ["edge", ...Array.from({ length: pre160Max - 2 }, (_, i) => `future-${i}`), "topbar", "status-line"],
    },
  ];
  for (const scenario of capacityCases) {
    const db = legacyDatabase({
      ui: JSON.stringify({ layout: "console", voice: { confirmation: "pill", indicators: scenario.indicators } }),
    }, 159);
    try {
      upgradeDatabaseToCurrentSchema(db);
      const migratedUi = JSON.parse(readRow(db, "ui")!) as { voice: unknown };
      const parsed = VoiceUiConfigSchema.parse(migratedUi.voice);
      assert.deepEqual(parsed.indicators, scenario.expected, `${scenario.name}: preserves every existing entry and adds required defaults`);
    } finally {
      db.close();
    }
  }

  // Missing, over-pre-160-bound, and corrupt rows stay untouched (fail closed).
  for (const bad of [
    { voice: undefined, ui: undefined },
    { voice: "{", ui: "null" },
    {
      voice: JSON.stringify({ transcriptStyle: "card", transcriptWords: 999 }),
      ui: JSON.stringify({ voice: { confirmation: "pill", indicators: [123] } }),
    },
    {
      voice: undefined,
      ui: JSON.stringify({
        layout: "console",
        voice: { confirmation: "pill", indicators: Array.from({ length: pre160Max + 1 }, (_, i) => `future-${i}`) },
      }),
    },
  ]) {
    const db = legacyDatabase(bad, 159);
    try {
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(readRow(db, "voice"), bad.voice);
      assert.equal(readRow(db, "ui"), bad.ui);
    } finally {
      db.close();
    }
  }

  // Malformed JSON in the UI row stays byte-for-byte intact while a valid voice row still migrates.
  const malformedUi = "{";
  const validVoice = JSON.stringify({ listeningMode: "push-to-talk", transcriptStyle: "card", transcriptWords: 15 });
  const malformedUiDb = legacyDatabase({ voice: validVoice, ui: malformedUi }, 159);
  try {
    upgradeDatabaseToCurrentSchema(malformedUiDb);
    assert.equal(
      (malformedUiDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      CURRENT_DATABASE_SCHEMA_VERSION,
    );
    assert.equal(readRow(malformedUiDb, "ui"), malformedUi, "malformed ui JSON remains byte-for-byte intact");
    assert.deepEqual(JSON.parse(readRow(malformedUiDb, "voice")!), {
      listeningMode: "push-to-talk",
      transcriptStyle: "capsule",
      transcriptWords: 50,
    });
  } finally {
    malformedUiDb.close();
  }
});

test("schema 160 rolls back both voice and ui writes when the second update fails, allowing a clean retry", () => {
  const initialVoice = JSON.stringify({
    listeningMode: "push-to-talk",
    transcriptStyle: "card",
    transcriptWords: 15,
  });
  const initialUi = JSON.stringify({
    layout: "console",
    voice: { confirmation: "popover", indicators: ["topbar"] },
  });
  const db = legacyDatabase({ voice: initialVoice, ui: initialUi }, 159);
  try {
    db.exec(`
      CREATE TRIGGER fail_ui_update BEFORE UPDATE ON app_config
      WHEN NEW.key = 'ui'
      BEGIN
        SELECT RAISE(ABORT, 'injected ui write failure');
      END;
    `);
    assert.throws(() => upgradeDatabaseToCurrentSchema(db), /injected ui write failure/);
    assert.equal(readRow(db, "voice"), initialVoice, "voice update rolled back when ui update failed");
    assert.equal(readRow(db, "ui"), initialUi, "ui row retains its original value");
    assert.equal(
      (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      159,
      "schema version stays at 159 so the next start retries the migration",
    );

    db.exec("DROP TRIGGER fail_ui_update;");
    upgradeDatabaseToCurrentSchema(db);
    assert.equal(
      (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      CURRENT_DATABASE_SCHEMA_VERSION,
    );
    assert.deepEqual(JSON.parse(readRow(db, "voice")!), {
      listeningMode: "push-to-talk",
      transcriptStyle: "capsule",
      transcriptWords: 50,
    });
    assert.deepEqual(JSON.parse(readRow(db, "ui")!), {
      layout: "console",
      voice: { confirmation: "toast", indicators: ["topbar", "status-line", "edge"] },
    });
  } finally {
    db.close();
  }
});

test("VoiceUiConfigSchema and VoiceUiConfigPatchSchema accept exactly 34 indicators and reject 35", () => {
  const exactMax = Array.from({ length: 34 }, (_, i) => `indicator-${i}`);
  const overMax = Array.from({ length: 35 }, (_, i) => `indicator-${i}`);

  for (const schema of [VoiceUiConfigSchema, VoiceUiConfigPatchSchema]) {
    const accepted = schema.safeParse({ confirmation: "toast", indicators: exactMax });
    assert.equal(accepted.success, true);
    if (accepted.success) {
      assert.deepEqual(accepted.data.indicators, exactMax);
    }

    const rejected = schema.safeParse({ confirmation: "toast", indicators: overMax });
    assert.equal(rejected.success, false);
    if (!rejected.success) {
      const issue = rejected.error.issues.find((entry) => entry.path.join(".") === "indicators");
      assert.ok(issue, "expected an indicators validation issue");
      assert.equal(issue.code, "too_big");
      assert.equal(issue.maximum, 34);
    }
  }
});

for (const failingRow of ["voice", "ui"] as const) {
  test(`schema 160 recovers from an injected serialization failure in the ${failingRow} row, keeping it intact and migrating the other row`, (t) => {
    const voiceJson = JSON.stringify({
      listeningMode: "push-to-talk",
      transcriptStyle: "card",
      transcriptWords: 15,
      ...(failingRow === "voice" ? { injectSerializationFailure: true } : {}),
    });
    const uiJson = JSON.stringify({
      layout: "console",
      voice: { confirmation: "popover", indicators: ["topbar"] },
      ...(failingRow === "ui" ? { injectSerializationFailure: true } : {}),
    });

    const realStringify = JSON.stringify;
    let injectedThrows = 0;
    t.mock.method(JSON, "stringify", ((value: unknown, replacer?: unknown, space?: unknown) => {
      if (typeof value === "object" && value !== null && "injectSerializationFailure" in (value as Record<string, unknown>)) {
        injectedThrows += 1;
        throw new RangeError("injected serialization failure");
      }
      return realStringify(value, replacer as never, space as never);
    }) as typeof JSON.stringify);

    const db = legacyDatabase({ voice: voiceJson, ui: uiJson }, 159);
    try {
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(injectedThrows, 1, "exercised the serialization catch handler for the injected failure");
      assert.equal(
        (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        CURRENT_DATABASE_SCHEMA_VERSION,
      );

      if (failingRow === "voice") {
        assert.equal(readRow(db, "voice"), voiceJson, "voice row remains byte-for-byte intact after injected serialization failure");
        assert.deepEqual(JSON.parse(readRow(db, "ui")!), {
          layout: "console",
          voice: { confirmation: "toast", indicators: ["topbar", "status-line", "edge"] },
        });
      } else {
        assert.equal(readRow(db, "ui"), uiJson, "ui row remains byte-for-byte intact after injected serialization failure");
        assert.deepEqual(JSON.parse(readRow(db, "voice")!), {
          listeningMode: "push-to-talk",
          transcriptStyle: "capsule",
          transcriptWords: 50,
        });
      }
    } finally {
      db.close();
    }
  });
}

test("schema 160 migrates partially populated voice and ui.voice records while resolving omitted companion fields to the new defaults", () => {
  const wordsAndConfirmationOnly = legacyDatabase({
    voice: JSON.stringify({ listeningMode: "push-to-talk", transcriptWords: 15 }),
    ui: JSON.stringify({ layout: "console", voice: { confirmation: "popover" } }),
  }, 159);
  try {
    upgradeDatabaseToCurrentSchema(wordsAndConfirmationOnly);
    assert.equal(
      (wordsAndConfirmationOnly.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      CURRENT_DATABASE_SCHEMA_VERSION,
    );

    const storedVoice = JSON.parse(readRow(wordsAndConfirmationOnly, "voice")!) as Record<string, unknown>;
    assert.deepEqual(storedVoice, { listeningMode: "push-to-talk", transcriptWords: 50 });
    assert.equal(VoiceConfigSchema.parse(storedVoice).transcriptStyle, "capsule");

    const storedUi = JSON.parse(readRow(wordsAndConfirmationOnly, "ui")!) as Record<string, unknown>;
    assert.deepEqual(storedUi, { layout: "console", voice: { confirmation: "toast" } });
    assert.deepEqual(VoiceUiConfigSchema.parse(storedUi.voice).indicators, ["status-line", "edge"]);
  } finally {
    wordsAndConfirmationOnly.close();
  }

  const styleAndIndicatorsOnly = legacyDatabase({
    voice: JSON.stringify({ separatorWord: "mango", transcriptStyle: "card" }),
    ui: JSON.stringify({ richText: false, voice: { indicators: ["topbar"] } }),
  }, 159);
  try {
    upgradeDatabaseToCurrentSchema(styleAndIndicatorsOnly);
    const storedVoice = JSON.parse(readRow(styleAndIndicatorsOnly, "voice")!) as Record<string, unknown>;
    assert.deepEqual(storedVoice, { separatorWord: "mango", transcriptStyle: "capsule" });
    assert.equal(VoiceConfigSchema.parse(storedVoice).transcriptWords, 50);

    const storedUi = JSON.parse(readRow(styleAndIndicatorsOnly, "ui")!) as Record<string, unknown>;
    assert.deepEqual(storedUi, { richText: false, voice: { indicators: ["topbar", "status-line", "edge"] } });
    assert.equal(VoiceUiConfigSchema.parse(storedUi.voice).confirmation, "toast");
  } finally {
    styleAndIndicatorsOnly.close();
  }
});

test("schema 160 validates only its own historical fields so future changes to unrelated settings cannot skip migration", () => {
  // Unrelated field (`endOfSpeechMs: 1234`) fails the live VoiceConfigSchema, yet schema 160
  // still migrates the transcript fields and preserves the unrelated field verbatim.
  const voiceWithChangedUnrelatedField = {
    endOfSpeechMs: 1234,
    transcriptStyle: "card",
    transcriptWords: 15,
  };
  assert.equal(VoiceConfigSchema.safeParse(voiceWithChangedUnrelatedField).success, false);
  const uiWithExtraVoiceField = {
    layout: "console",
    voice: { confirmation: "popover", indicators: ["topbar"], retiredFlag: "legacy" },
  };
  const db = legacyDatabase({
    voice: JSON.stringify(voiceWithChangedUnrelatedField),
    ui: JSON.stringify(uiWithExtraVoiceField),
  }, 159);
  try {
    upgradeDatabaseToCurrentSchema(db);
    assert.deepEqual(JSON.parse(readRow(db, "voice")!), {
      endOfSpeechMs: 1234,
      transcriptStyle: "capsule",
      transcriptWords: 50,
    });
    assert.deepEqual(JSON.parse(readRow(db, "ui")!), {
      layout: "console",
      voice: { confirmation: "toast", indicators: ["topbar", "status-line", "edge"], retiredFlag: "legacy" },
    });
  } finally {
    db.close();
  }

  // Invalid values on the fields schema 160 actually modifies still fail closed untouched.
  for (const invalid of [
    { voice: JSON.stringify({ transcriptStyle: "banner", transcriptWords: 15 }), ui: undefined },
    { voice: undefined, ui: JSON.stringify({ voice: { confirmation: "banner", indicators: ["topbar"] } }) },
    { voice: undefined, ui: JSON.stringify({ voice: { confirmation: "pill", indicators: [""] } }) },
    { voice: undefined, ui: JSON.stringify({ voice: { confirmation: "pill", indicators: ["x".repeat(65)] } }) },
  ]) {
    const badDb = legacyDatabase(invalid, 159);
    try {
      upgradeDatabaseToCurrentSchema(badDb);
      assert.equal(readRow(badDb, "voice"), invalid.voice);
      assert.equal(readRow(badDb, "ui"), invalid.ui);
    } finally {
      badDb.close();
    }
  }
});
