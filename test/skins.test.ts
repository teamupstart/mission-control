import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_SKIN, SKIN_IDS, SKINS, skinById } from "../src/shared/skins.ts";
import { WORK_STREAM_PALETTE } from "../src/shared/work-stream.ts";

// What is at stake: a skin repaints every surface of the dashboard, and nothing else in the
// repository would notice one that made text unreadable or left a state colour invisible.
//
// This is the contract every skin is held to - Default included, and every skin a later
// change registers, with no new case: the registry and the files agree, each skin declares
// the tokens it must, and its text and state tones clear WCAG contrast on the surfaces they
// are drawn on. A skin that fails it is fixed, never the thresholds relaxed.

const STYLES = readFileSync(fileURLToPath(new URL("../src/web/styles.css", import.meta.url)), "utf8");
const SKINS_DIR = new URL("../src/web/skins/", import.meta.url);
const skinPath = (id: string): string => fileURLToPath(new URL(`${id}.css`, SKINS_DIR));

/** The body of the first `<selector> { ... }` block, or null. */
function block(css: string, selector: string): string | null {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) return null;
  const open = css.indexOf("{", start);
  const close = css.indexOf("\n}", open);
  return close === -1 ? null : css.slice(open + 1, close);
}

/** `--name: value;` declarations at the top level of a block (comments stripped). */
function declarations(body: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const plain = body.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of plain.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) tokens.set(m[1]!, m[2]!.trim());
  return tokens;
}

const ROOT = (() => {
  const body = block(STYLES, ":root");
  assert.ok(body, "styles.css has no leading :root block");
  return declarations(body);
})();

/** A skin's tokens over `:root`'s: what the page resolves while that skin is in force. */
function tokensOf(id: string): Map<string, string> {
  if (id === DEFAULT_SKIN) return new Map(ROOT);
  const own = block(readFileSync(skinPath(id), "utf8"), `:root[data-skin="${id}"]`);
  assert.ok(own, `src/web/skins/${id}.css has no :root[data-skin="${id}"] block`);
  return new Map([...ROOT, ...declarations(own)]);
}

/** A token as `#rrggbb`, following `var()` aliases (`--held: var(--purple)`). */
function hex(tokens: Map<string, string>, name: string, seen: string[] = []): string {
  const value = tokens.get(name);
  assert.ok(value, `${name} is not declared`);
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  if (alias) {
    assert.ok(!seen.includes(name), `${name} aliases itself through ${seen.join(" -> ")}`);
    return hex(tokens, alias[1]!, [...seen, name]);
  }
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  assert.match(value, /^#[0-9a-f]{6}$/i, `${name} (${value}) must be a hex colour or a var() alias of one`);
  return value.toLowerCase();
}

function luminance(colour: string): number {
  const channel = (i: number): number => {
    const c = parseInt(colour.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["--bg", "--panel", "--panel-2"];
/** Text and state tones that must read as small text. `--held` aliases `--purple`. */
const AA_TONES = ["--fg", "--muted", "--dim", "--working", "--idle", "--attention", "--danger", "--held", "--achievement-ink", "--remote"];
/** `--exited` marks a finished session and is meant to recede: 3:1, not 4.5:1. Default's own
 *  measures 3.94:1 on `--panel-2`, so 4.5:1 would force a change to today's look. */
const RECEDING_TONES = ["--exited"];

/** What a skin file must state, because Default's dark value would paint wrong under it. */
const REQUIRED = [
  "--bg", "--bg-2", "--panel", "--panel-2", "--border", "--border-soft",
  "--fg", "--muted", "--dim",
  "--working", "--idle", "--attention", "--danger", "--exited", "--purple",
  "--radius", "--shadow",
];

test("ids are unique, kebab-case, and Default comes first", () => {
  assert.equal(SKINS[0].id, DEFAULT_SKIN, "Default must stay first; ids are append-only");
  assert.deepEqual(SKIN_IDS, SKINS.map((s) => s.id));
  assert.equal(new Set(SKIN_IDS).size, SKIN_IDS.length, "a skin id is registered twice");
  for (const id of SKIN_IDS) assert.match(id, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, `${id} is not kebab-case`);
  for (const skin of SKINS) {
    assert.ok(skin.label.trim(), `${skin.id} has no label`);
    assert.ok(skin.description.trim(), `${skin.id} has no description`);
  }
  // The shipped order is persisted on machines; Phase 3 appends after these.
  assert.deepEqual(SKIN_IDS.slice(0, 2), ["default", "daylight"]);
  assert.equal(skinById("not-a-skin").id, DEFAULT_SKIN);
});

test("every non-default skin has its file, and index.css imports exactly those, in order", () => {
  const index = readFileSync(fileURLToPath(new URL("index.css", SKINS_DIR)), "utf8");
  const imported = [...index.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@import\s+"\.\/([\w-]+)\.css"\s*;/g)]
    .map((m) => m[1]);
  const expected = SKIN_IDS.filter((id) => id !== DEFAULT_SKIN);
  assert.deepEqual(imported, expected, "src/web/skins/index.css and the registry disagree");
  for (const id of expected) assert.ok(existsSync(skinPath(id)), `src/web/skins/${id}.css is missing`);
  assert.equal(existsSync(skinPath(DEFAULT_SKIN)), false, "Default is :root itself and has no file");
});

test("every skin file declares every required token and scopes every rule to itself", () => {
  for (const id of SKIN_IDS.filter((s) => s !== DEFAULT_SKIN)) {
    const css = readFileSync(skinPath(id), "utf8");
    const own = block(css, `:root[data-skin="${id}"]`);
    assert.ok(own, `${id}.css has no :root[data-skin="${id}"] block`);
    const declared = declarations(own);
    const missing = REQUIRED.filter((name) => !declared.has(name));
    assert.deepEqual(missing, [], `${id}.css does not restate ${missing.join(", ")}`);
    // A selector that is not scoped to this skin would restyle every other skin too.
    const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(^|})\s*([^{}@][^{}]*)\{/g)]
      .flatMap((m) => m[2]!.split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    for (const selector of selectors) {
      assert.ok(selector.startsWith(`:root[data-skin="${id}"]`), `${id}.css has an unscoped rule: ${selector}`);
    }
  }
});

test("the registry declares a colour scheme that matches its skin file", () => {
  for (const skin of SKINS) {
    if (skin.id === DEFAULT_SKIN) {
      assert.match(block(STYLES, ":root")!, /color-scheme:\s*dark\s*;/);
      assert.equal(skin.colorScheme, "dark");
      continue;
    }
    const own = block(readFileSync(skinPath(skin.id), "utf8"), `:root[data-skin="${skin.id}"]`)!;
    const declared = /color-scheme:\s*(dark|light)\s*;/.exec(own)?.[1] ?? "dark";
    assert.equal(declared, skin.colorScheme, `${skin.id}.css says ${declared}, the registry ${skin.colorScheme}`);
  }
});

test("text and state tones clear WCAG contrast on every surface, in every skin", () => {
  const failures: string[] = [];
  for (const id of SKIN_IDS) {
    const tokens = tokensOf(id);
    for (const surface of SURFACES) {
      const bg = hex(tokens, surface);
      for (const [tones, floor] of [[AA_TONES, 4.5], [RECEDING_TONES, 3]] as const) {
        for (const tone of tones) {
          const ratio = contrast(hex(tokens, tone), bg);
          if (ratio < floor) failures.push(`${id}: ${tone} on ${surface} is ${ratio.toFixed(2)}:1, under ${floor}:1`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("the picker's swatches are the skin's own token values", () => {
  const map = { bg: "--bg", panel: "--panel", fg: "--fg", working: "--working", idle: "--idle", attention: "--attention" } as const;
  for (const skin of SKINS) {
    const tokens = tokensOf(skin.id);
    for (const [key, token] of Object.entries(map) as [keyof typeof map, string][]) {
      assert.equal(skin.swatches[key], hex(tokens, token), `${skin.id} swatch ${key} disagrees with ${token}`);
    }
  }
});

function hexToLab(colour: string): [number, number, number] {
  const lin = (i: number): number => {
    const c = parseInt(colour.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = [lin(1), lin(3), lin(5)];
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE00(aHex: string, bHex: string): number {
  const [L1, a1, b1] = hexToLab(aHex);
  const [L2, a2, b2] = hexToLab(bHex);
  const rad = Math.PI / 180;
  const deg = 180 / Math.PI;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = (Math.atan2(b1, a1p) * deg + 360) % 360;
  const h2p = (Math.atan2(b2, a2p) * deg + 360) % 360;
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    const diff = h2p - h1p;
    dhp = Math.abs(diff) <= 180 ? diff : diff > 180 ? diff - 360 : diff + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * rad);
  const Lbp = (L1 + L2) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hbp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
    else if (h1p + h2p < 360) hbp = (h1p + h2p + 360) / 2;
    else hbp = (h1p + h2p - 360) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hbp - 30) * rad) +
    0.24 * Math.cos(2 * hbp * rad) +
    0.32 * Math.cos((3 * hbp + 6) * rad) -
    0.20 * Math.cos((4 * hbp - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dTheta * rad) * Rc;
  return Math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh));
}

const WS_SURFACES = ["--bg", "--bg-2", "--panel", "--panel-2", "--shell-frame", "--control-surface"];

test("all 18 work stream colours stay readable and mutually distinct in every skin", () => {
  assert.ok(WORK_STREAM_PALETTE.length >= 18);
  const failures: string[] = [];

  for (const skin of SKINS) {
    const tokens = tokensOf(skin.id);
    const checkInk = hex(tokens, "--ws-swatch-check");
    const surfaces = WS_SURFACES.filter((s) => tokens.has(s)).map((s) => [s, hex(tokens, s)] as const);
    const stateTones = new Set(["--working", "--idle", "--attention", "--danger", "--purple"].map((t) => hex(tokens, t)));
    const resolved: Array<{ name: string; value: string }> = [];

    for (const entry of WORK_STREAM_PALETTE) {
      const tokenName = `--ws-color-${entry.id}`;
      const value = hex(tokens, tokenName);
      const expected = skin.colorScheme === "light" ? entry.lightColor : entry.color;
      if (value !== expected) {
        failures.push(`${skin.id}: ${tokenName} is ${value}, expected ${expected}`);
      }
      if (stateTones.has(value)) {
        failures.push(`${skin.id}: ${tokenName} (${value}) collides with a state colour`);
      }
      for (const [surfaceName, bg] of surfaces) {
        const ratio = contrast(value, bg);
        if (ratio < 3) {
          failures.push(`${skin.id}: ${tokenName} (${value}) on ${surfaceName} (${bg}) is ${ratio.toFixed(2)}:1, under 3:1`);
        }
      }
      const checkRatio = contrast(value, checkInk);
      if (checkRatio < 4.5) {
        failures.push(`${skin.id}: --ws-swatch-check (${checkInk}) on ${tokenName} (${value}) is ${checkRatio.toFixed(2)}:1, under 4.5:1`);
      }
      resolved.push({ name: entry.name, value });
    }

    for (let i = 0; i < resolved.length; i += 1) {
      for (let j = i + 1; j < resolved.length; j += 1) {
        const dE = deltaE00(resolved[i]!.value, resolved[j]!.value);
        if (dE < 12) {
          failures.push(
            `${skin.id}: ${resolved[i]!.name} (${resolved[i]!.value}) and ${resolved[j]!.name} (${resolved[j]!.value}) are too close (dE00=${dE.toFixed(2)} < 12)`,
          );
        }
      }
    }
  }

  assert.deepEqual(failures, [], failures.join("\n  "));
});
