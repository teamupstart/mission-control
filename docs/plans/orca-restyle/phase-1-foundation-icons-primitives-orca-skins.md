# Phase 1: Design Foundation, Icon System, Shared Primitives & Orca Skins

## 1. Outcome & Value

Establishes the shared visual foundation for the entire Orca restyle and immediately gives operators two polished new selectable themes (**Orca Dark** and **Orca Light**) in **Settings > Appearance**, with zero visual regressions across the five existing skins.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Merge of this planning PR (`docs/plans/orca-restyle/` on `main`).
- **Implementation prerequisites:** None (Group A foundation phase).
- **Recommended agent/model:** `claude` / `claude-opus-5-5` (UI components standing instruction).

## 3. Scope & Explicit Non-Goals

### In Scope
1. Install `lucide-react` in `package.json` and create `src/web/components/Icon.tsx` exporting the single canonical `<Icon />` component API and `ICON_SIZES` map (`xs: 10`, `sm: 12`, `md: 14`, `lg: 16`, default `size = "md"`, `strokeWidth = 1.75`, `aria-hidden="true"`).
2. Bundle OFL-licensed `Geist-Variable.woff2` (68 KB) locally under `src/web/assets/fonts/Geist-Variable.woff2` with `src/web/fonts.css` imported before `./styles.css` in `src/web/main.tsx`.
3. Add shared Orca role tokens to `:root` in `src/web/styles.css` and tune overrides in `daylight.css`, `paper.css`, `blueprint.css`, and `neon-dusk.css` where needed so all 5 existing skins stay crisp.
4. Register `orca-dark` and `orca-light` in `src/shared/skins.ts`, create `src/web/skins/orca-dark.css` and `src/web/skins/orca-light.css`, and import them in registry order in `src/web/skins/index.css`. Keep skin files strictly to `:root[data-skin="..."]` tokens plus the flat `body` background override (removing Default's ambient radial gradients).
5. Modernize global shared primitives in `src/web/styles.css` per the committed Baseline Surface Specification in [plan.md](plan.md):
   - Neutral `.btn` borders (replacing the blue-mixed `--working` border on generic buttons), primary CTA `.btn-primary` via `--primary-fill` / `--primary-ink`, quiet `.btn-ghost`, clean `.kb-hint` keycaps.
   - `.modal` / `.modal-head` / `.modal-foot` dialog surface, hairline border, and subtle top inset rim (preserving `--modal-inset` and `.modal-bleed`).
   - Shared dropdowns (`select`), context menus (`.ctx-menu-pop`), tooltips (`.tt-pop`), and sleek neutral scrollbars.
   - Soften Default's body ambient glow cleanly while keeping Blueprint's drafting grid and Neon Dusk's synth backdrop untouched.
6. Update `e2e/specs/settings-skins.spec.ts` and add unit tests for `Icon.tsx` and the new Orca skins.

### Explicit Non-Goals
- Do **not** alter Topbar height/layout, `.dispatch-btn`, Line Strip, Console rail/detail layout, Board columns, `.tile`, or individual route pages (owned by Phases 2-5). Do **not** add temporary `.dispatch-btn` or `.tile` paint overrides to `orca-dark.css` or `orca-light.css` (Phase 2 owns both globally in `styles.css`).
- Do **not** change `DEFAULT_SKIN` (approved decision: keep `default` for untouched profiles).
- Do **not** add a parallel CSS feature flag (explicit operator waiver recorded in [plan.md](plan.md)).
- Do **not** relax any contrast threshold in `test/skins.test.ts`, `test/styles-contrast.test.ts`, or paint-only rules in `test/skin-decoration.test.ts`.

## 4. Repository Findings & Inherited Contracts

- `src/shared/skins.ts` is append-only: `SKINS` must preserve `["default", "daylight", "paper", "blueprint", "neon-dusk"]` first, then append `orca-dark` and `orca-light`.
- `test/skins.test.ts` resolves `--bg`, `--panel`, `--panel-2`, `--fg`, `--muted`, `--dim`, `--working`, `--idle`, `--attention`, `--danger`, `--held` (`--purple`), `--achievement-ink`, and `--exited` to **6-digit hex colors** and enforces >= 4.5:1 (>= 3:1 for `--exited`) against `--bg`, `--panel`, and `--panel-2`.
- Pre-verified WCAG AA hex palette for `orca-dark.css`:
  - Surfaces: `--bg: #0a0a0a`, `--bg-2: #141414`, `--panel: #171717`, `--panel-2: #262626`
  - Text ramp: `--fg: #f0f0f0` (13.28:1), `--muted: #acacac` (6.67:1), `--dim: #969696` (5.12:1)
  - State tones: `--working: #60a5fa` (5.95:1), `--idle: #4ade80` (8.68:1), `--attention: #fb923c` (6.69:1), `--danger: #ff6b6e` (5.46:1), `--purple: #b891fa` (6.10:1), `--achievement-ink: #facc15` (9.88:1), `--exited: #7a7a7a` (3.53:1)
- Pre-verified WCAG AA hex palette for `orca-light.css`:
  - Surfaces: `--bg: #f5f5f5`, `--bg-2: #fafafa`, `--panel: #ffffff`, `--panel-2: #f0f0f0`
  - Text ramp: `--fg: #0a0a0a` (17.37:1), `--muted: #525252` (6.86:1), `--dim: #5e5e5e` (5.69:1)
  - State tones: `--working: #0969da` (4.56:1), `--idle: #147638` (5.01:1), `--attention: #b84208` (4.82:1), `--danger: #cf1322` (4.89:1), `--purple: #6d39d1` (5.84:1), `--achievement-ink: #7a5400` (5.95:1), `--exited: #737373` (4.16:1)
- `test/skin-decoration.test.ts` permits only paint properties (`background*`, `box-shadow`, `text-shadow`, `text-transform`, `color`, `border-color`) outside `:root[data-skin="<id>"]`. Never put padding, margin, width, height, or font-size in skin files.
- `test/styles-tokens.test.ts` requires every `var(--x)` in `styles.css` to be declared in `:root` (or have a fallback). `test/style-literals.test.ts` bans color literals below `:root`.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Generate a self-contained git-ignored Dark & Light HTML specimen under `docs/mockups/orca-restyle-phase-1/primitives.html` covering all Phase 1 shared primitives (buttons: default, primary, ghost, destructive; native selects/comboboxes; context menus; tooltips; form inputs in default/focus/error states; keycaps; modal shell with `--modal-inset`; scrollbars; and notification toasts) across Orca Dark, Orca Light, Default, and Daylight.
   - Present the mockup checkout-relative path and ask for sign-off via `request_input`. Revise until approved.
2. **Add dependencies & offline Geist font:**
   - Install `lucide-react` (`npm install lucide-react`).
   - Add OFL-licensed `Geist-Variable.woff2` (plus license notice) at `src/web/assets/fonts/Geist-Variable.woff2` and declare `@font-face` in `src/web/fonts.css`.
   - Import `./fonts.css` before `./styles.css` in `src/web/main.tsx`. Verify `npm run build` copies/hashes the font into `dist/web/assets/` with zero external requests.
3. **Create the canonical `Icon.tsx` primitive:**
   - Create `src/web/components/Icon.tsx` implementing this exact exported API so Phases 2-5 consume one uniform contract:
     ```tsx
     import type { LucideIcon } from "lucide-react";

     export const ICON_SIZES = { xs: 10, sm: 12, md: 14, lg: 16 } as const;
     export type IconSize = keyof typeof ICON_SIZES;

     export interface IconProps {
       icon: LucideIcon;
       size?: IconSize;
       strokeWidth?: number;
       className?: string;
     }

     export function Icon({ icon: Glyph, size = "md", strokeWidth = 1.75, className }: IconProps) {
       return <Glyph size={ICON_SIZES[size]} strokeWidth={strokeWidth} aria-hidden="true" className={className} />;
     }
     ```
4. **Declare new shared role tokens in `:root` of `src/web/styles.css`:**
   - Add `--shell-frame`, `--surface-hover`, `--surface-active`, `--surface-active-border`, `--primary-fill`, `--primary-ink`, `--primary-fill-hover`, `--dialog-surface`, `--dialog-border`, `--dialog-rim`, `--elevation-floating`, `--radius-sm: 6px`, `--radius-md: 8px`, `--radius-lg: 10px`, and set `--sans: "Geist", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;`.
   - Add matching overrides to `src/web/skins/daylight.css`, `paper.css`, `blueprint.css`, and `neon-dusk.css` where dark defaults would paint poorly on light surfaces.
5. **Register `orca-dark` and `orca-light` skins:**
   - Append `orca-dark` ("Orca Dark") and `orca-light` ("Orca Light") to `SKINS` in `src/shared/skins.ts` with exact swatch hexes matching their CSS files.
   - Create `src/web/skins/orca-dark.css` and `src/web/skins/orca-light.css` with all `REQUIRED` tokens, role tokens, `--select-chevron` data URI restated in each skin's `--muted`, React Flow `--canvas-*` tokens, and only the flat `body` background paint override (no `.dispatch-btn` or `.tile` rules here; Phase 2 owns both globally in `styles.css`).
   - Append `@import "./orca-dark.css";` and `@import "./orca-light.css";` to `src/web/skins/index.css`.
6. **Restyle shared global primitives in `src/web/styles.css`:**
   - Update `.btn` (`/* ---- actions ---- */`) to use neutral `--border` at rest and subtle `--surface-hover` on hover rather than blue-tinted borders; add `.btn-primary` using `--primary-fill` / `--primary-ink`.
   - Update `.modal`, `.modal-head`, `.modal-foot`, `.ctx-menu-pop`, `.tt-pop`, `.kb-hint`, native `select`, and scrollbar rules to consume the new Orca role tokens while preserving `--modal-inset`, `.modal-bleed`, and existing bar heights so Phase 2 geometry ladders stay untouched until Phase 2.
7. **Update unit & Playwright E2E coverage:**
   - Extend `e2e/specs/settings-skins.spec.ts` with `"Orca Dark"` and `"Orca Light"` entries (including live repaint, reload persistence, and `DECORATED_SKINS` geometry checks).
   - Add unit tests for `Icon.tsx` (`renderToStaticMarkup` verifying `aria-hidden="true"`, default `size="md"` -> `14`, and `xs/sm/md/lg` sizing) and verify all skin/token/contrast tests pass.

## 6. Data, API & Compatibility

- Persisted `app_config.ui.skin` gains two append-only IDs (`orca-dark`, `orca-light`). Existing stored configs stay valid; downgrades gracefully fall back to `default` via `skinById`.
- `src/server/window-background.ts` and `src/server/dashboard-document.ts` read `SKINS` automatically; no server migration is needed.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/skins.test.ts test/skin-decoration.test.ts test/skin-apply.test.ts test/skin-served-seed.test.ts test/style-literals.test.ts test/styles-contrast.test.ts test/styles-tokens.test.ts test/ui-config-skin-refresh.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npx playwright test e2e/specs/settings-skins.spec.ts
```

## 8. Merge & Exit Criteria

- Operator approved Phase 1 primitives mockup before code edits; zero files under `docs/mockups/` are staged or committed.
- `Orca Dark` and `Orca Light` appear in Settings > Appearance, repaint live without reload, persist across restarts, and pass all contrast, literal, and Electron geometry tests.
- Redacted Dark & Light screenshots of Settings > Appearance and the dashboard in `Orca Dark` and `Orca Light` are attached to the PR.

## 9. Downstream Handoff (Contracts for Phases 2-5)

- **May rely on:** `lucide-react`, `<Icon icon={...} size="xs|sm|md|lg" />` + `ICON_SIZES` from `src/web/components/Icon.tsx`, bundled `Geist` font in `--sans`, all shared Orca role tokens in `:root`, `.btn-primary`, and both `orca-dark` / `orca-light` skins.
- **Must not change:** Do not rename/remove any Phase 1 token or `SKINS` entry; do not add color literals below `:root` in `styles.css`; do not put non-paint CSS rules inside `src/web/skins/*.css`.

## 10. Cross-Phase Audit Record

- Revision 2: Verified against `plan.md`, `phased-plan.md`, and all skin/token/contrast test guards; every hex contrast pair mathematically verified >= 4.56:1 (AA) and >= 3.53:1 (`--exited`).
- Revision 3 (Inspector round 1 reconciliation): Pinned single `<Icon />` exported API + TypeScript usage snippet; removed duplicate `.dispatch-btn` and `.tile` overrides from `orca-*.css` so Phase 2 is the sole owner of both rules in `styles.css`; expanded Step 1 primitives mockup to be self-contained without assuming git-ignored local mockups exist in fresh worktrees.
