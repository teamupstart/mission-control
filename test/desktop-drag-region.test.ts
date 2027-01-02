/**
 * What is at stake: in the desktop shell the topbar IS the title bar, so it carries
 * `-webkit-app-region: drag`. That region is built by the compositor out of element
 * geometry, and the initial value of the property is `none`, not `no-drag` - only an
 * explicit `no-drag` subtracts from it. A layer painted OVER the bar therefore does not
 * take its own clicks back: the OS keeps the mousedown and the renderer never sees it.
 *
 * The failure is silent and looks like flakiness rather than a rectangle, because the
 * bar's height varies (the foldable usage row, and wrapping on a narrow window). It cost
 * the settings and dispatch modals their ✕ and the alerts popover its top strip - each
 * hovering correctly and refusing to fire, with nothing in the console.
 *
 * So the no-drag list in `styles.css` is not allowed to fall behind the floating layers.
 * Every rule that floats a layer out of flow has to be covered by it or exempted here
 * with a reason, and the exemption has to still be true.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CSS_PATH = fileURLToPath(new URL("../src/web/styles.css", import.meta.url));
const css = readFileSync(CSS_PATH, "utf8");
// The topbar's markup, which `App` renders through `components/Topbar.tsx`.
const topbar = readFileSync(
  fileURLToPath(new URL("../src/web/components/Topbar.tsx", import.meta.url)),
  "utf8",
);

/** Comments carry `position: fixed` in prose, so they go before anything is parsed. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ");
}

const bare = stripComments(css);

interface Rule {
  selectors: string[];
  body: string;
}

function rules(source: string): Rule[] {
  const out: Rule[] = [];
  // styles.css has no preprocessor and no nesting, so the flat pass is exact. The body
  // group is `[^{}]*`, so an `@media` wrapper - whose body is more rules, braces and
  // all - can never match and is dropped; only the rules nested inside it come back,
  // which is exactly what we want, since the wrapper declares nothing itself.
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const selectors = (m[1] ?? "")
      .split(",")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter(Boolean);
    out.push({ selectors, body: m[2] ?? "" });
  }
  return out;
}

const ALL = rules(bare);

/**
 * The class tokens of a selector's SUBJECT - the compound after the last combinator,
 * which is the element the rule actually styles. `.is-desktop .modal-backdrop` is a
 * rule about `.modal-backdrop`; reading `is-desktop` out of it would make every
 * `.is-desktop`-scoped rule look covered, which is the drift this file exists to catch.
 * A subject compound can carry several classes, so `.alert-pop.mode-pop` still names
 * `.alert-pop`.
 */
function subjectClasses(selector: string): string[] {
  const subject = selector.split(/\s*[>+~]\s*|\s+/).filter(Boolean).pop() ?? "";
  return [...subject.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((m) => m[1] as string);
}

/**
 * Layers that float over the bar but cannot take a click, so they have nothing to lose
 * to the drag region. Each needs the property that makes it inert to still hold - the
 * scan re-checks it rather than trusting the comment.
 */
const EXEMPT: Record<string, { because: string; declares: RegExp }> = {
  tooltip: {
    because: "pointer-events: none - it never receives a click to begin with",
    declares: /pointer-events:\s*none/,
  },
  "plugin-background": {
    because: "pointer-events: none - it holds plugins' background pages, which nobody can see or click",
    declares: /pointer-events:\s*none/,
  },
  "workflow-alignment-guide": {
    because: "pointer-events: none - it is a visual canvas guide, never a control",
    declares: /pointer-events:\s*none/,
  },
  "vi-edge-line": {
    because: "the edge light is a pointer-transparent strip; its child mute button declares no-drag",
    declares: /pointer-events:\s*none/,
  },
};

/**
 * Every floating selector a stylesheet leaves outside the no-drag rule, plus any
 * exemption whose stated reason has stopped being true. Takes its source as an
 * argument so the guard itself can be tested against a stylesheet with a known hole.
 */
function scan(source: string): { uncovered: string[]; staleExemptions: string[] } {
  // Stripped HERE rather than trusted to have arrived stripped. `rules()` keeps a whole rule
  // body, so `.floating { /* -webkit-app-region: no-drag */ z-index: 11 }` would otherwise
  // read as a rule that declares no-drag - to the coverage index below and to the self-skip
  // inside the loop alike - and a real violation would be waved through by a comment about
  // one. Both current callers already pass stripped source; this is what keeps a future one
  // from having to know that.
  const all = rules(stripComments(source));
  const noDrag = new Set(
    all
      .filter((r) => /-webkit-app-region:\s*no-drag/.test(r.body))
      .flatMap((r) => r.selectors)
      .flatMap(subjectClasses),
  );

  const topbarZ = 10; // `.topbar { z-index: 10 }` - anything above it can paint over the bar.
  const uncovered: string[] = [];
  const staleExemptions: string[] = [];

  for (const rule of all) {
    const floats =
      /position:\s*fixed/.test(rule.body) ||
      Number(/z-index:\s*(-?\d+)/.exec(rule.body)?.[1] ?? "0") > topbarZ;
    if (!floats) continue;
    // A rule that subtracts ITSELF from the drag region is covered by definition. The index
    // above answers that for a subject carrying a class, and cannot for one that does not -
    // the tour skin frames its active element by `[aria-controls="driver-popover-content"]`
    // as well as by Driver's class, because React rewrites `className` on a target whose
    // classes come from state the stop it is spotlighting just changed. Reading the rule's
    // own body is the same question the class index is a shortcut for.
    if (/-webkit-app-region:\s*no-drag/.test(rule.body)) continue;

    for (const selector of rule.selectors) {
      const classes = subjectClasses(selector);
      if (classes.some((c) => noDrag.has(c))) continue;

      const exempt = classes.map((c) => EXEMPT[c]).find(Boolean);
      if (exempt) {
        if (!exempt.declares.test(rule.body)) {
          staleExemptions.push(
            `"${selector}" is exempt because ${exempt.because}, but no longer declares it`,
          );
        }
        continue;
      }
      uncovered.push(selector);
    }
  }

  return { uncovered, staleExemptions };
}

test("the desktop shell still makes the topbar the draggable title bar", () => {
  // The premise of every other assertion here. If the shell ever gets a native title
  // bar back, this file is the thing that should be deleted, loudly and on purpose.
  const dragRules = ALL.filter((r) => /-webkit-app-region:\s*drag\b/.test(r.body));
  assert.deepEqual(
    dragRules.flatMap((r) => r.selectors),
    [".is-desktop .topbar", ".is-desktop .app > .vi-edge-line ~ header.topbar::before"],
    "the drag region moved or multiplied; the covered list below is scoped to the topbar",
  );
});

test("the page segment lives in the topbar's explicit no-drag button coverage", () => {
  // The one control that says which page you are on. It replaced a single ghost button, and
  // it is still plain `<button>`s inside the bar - so the blanket rule below is what keeps
  // the desktop shell's drag region from eating the clicks that switch homes.
  assert.match(topbar, /className={`page-seg-btn/);
  assert.ok(
    ALL.some(
      (rule) =>
        rule.selectors.includes(".is-desktop .topbar button") &&
        /-webkit-app-region:\s*no-drag/.test(rule.body),
    ),
    "the page segment's buttons would be swallowed by the desktop drag region",
  );
});

test("every floating layer cancels the topbar's drag region", () => {
  const { uncovered, staleExemptions } = scan(bare);

  assert.deepEqual(staleExemptions, []);
  assert.deepEqual(
    uncovered,
    [],
    "these float over the topbar with no `-webkit-app-region: no-drag`, so the OS eats " +
      "their clicks in the desktop shell. Add them to the `.is-desktop` no-drag rule in " +
      "styles.css, or exempt them here with the reason they cannot be clicked.",
  );
});

test("a new desktop-only floating layer is not excused by the scope it is written under", () => {
  // The shape a future floating layer takes: scoped to `.is-desktop`, painted above the
  // bar, and nowhere in the no-drag rule. Matching on class tokens anywhere in the
  // selector would read `is-desktop` as covered and wave it through in silence.
  const { uncovered } = scan(`${bare}\n.is-desktop .toast { position: fixed; z-index: 200; }`);
  assert.deepEqual(uncovered, [".is-desktop .toast"]);
});

test("a commented-out no-drag excuses nothing, on its own rule or on anyone else's", () => {
  // The scan reads whole rule BODIES, so the word and the declaration look alike to a regex.
  // A rule may be skipped for declaring no-drag itself, and a class may be indexed as covered
  // because some rule declared it - a comment must buy neither.
  const { uncovered: self } = scan(
    `${bare}\n.is-desktop .toast { /* -webkit-app-region: no-drag */ position: fixed; }`,
  );
  assert.deepEqual(self, [".is-desktop .toast"], "a comment skipped the rule it sits in");

  const { uncovered: indexed } = scan(
    `${bare}\n.mc-comment-probe { /* -webkit-app-region: no-drag */ color: red; }\n`
      + `.is-desktop .mc-comment-probe { position: fixed; }`,
  );
  assert.deepEqual(
    indexed,
    [".is-desktop .mc-comment-probe"],
    "a comment put a class into the covered index",
  );
});
