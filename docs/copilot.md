# Copilot

Copilot is Mission Control's built-in guide: an agent that answers "how do I" questions about
Mission Control and cites the docs it answers from. It is being built in phases behind the
`copilot` preview flag; the plan is in [`docs/plans/copilot/`](plans/copilot/plan.md).

This release ships the first phase: the knowledge Copilot will read, and the two tools it looks
things up with. Nothing in the dashboard changes yet, and no session is given the tools.

## Knowledge pack

Copilot's knowledge is generated from Mission Control's own docs and code, so it cannot drift from
the build it describes. `npm run copilot-knowledge` writes two outputs:

- **The digest**, `src/server/copilot/knowledge.generated.ts`. It exports `COPILOT_DIGEST`, the
  text Copilot loads with its standing instructions, and `COPILOT_DIGEST_HASH`, its sha256. The
  file is committed. The app version is not in it, so a release version bump never makes it stale.
- **The docs index**, `dist/copilot/docs-index.json`. It holds every `docs/*.md` file split at its
  headings, one entry per heading keyed `docs/<file>.md#<anchor>`. It is about 3.6 MB, too large
  for a prompt, so Copilot reads it through its tools. `npm run build` writes it, because `docs/` is
  not in the packaged app, and `npm run smoke` fails without it.

### What the digest holds

[`copilot/manifest.json`](../copilot/manifest.json) lists the digest's sections in order. Each
section has a title, a token budget and one source:

| Source | What it renders |
| --- | --- |
| `{ "doc": "docs/<file>.md", "anchors": [...] }` | Those sections of the doc, subsections included. An anchor written `{ "anchor": "...", "intro": true }` takes only the text before its first subsection. With no anchors, the whole file. |
| `{ "doc": ..., "anchors": [...], "outline": true }` | The titles and keys of each listed section's subsections, as an index to read later. The troubleshooting symptoms use it. |
| `{ "registry": "keyboard" }` | Every shortcut in `ACTIONS`, with its shipped default key. |
| `{ "registry": "flags" }` | Every flag in `FEATURE_FLAGS`, with its label, stage and description. |
| `{ "registry": "settings" }` | One line per Settings category and its `#/settings/<id>` route. |
| `{ "registry": "residents" }` | Each built-in resident, its model, loop and spend cap. |
| `{ "registry": "routes" }` | Each dashboard page's hash route and what the page is for. |
| `{ "registry": "docs" }` | Each `docs/*.md` file and its title. |
| `{ "recipes": "copilot/recipes" }` | The recipes, in filename order. |

Registries are rendered sorted, so the same code always produces the same bytes. The generator
selects; it never writes content of its own, apart from one line introducing each registry.

[`copilot/rules.md`](../copilot/rules.md) holds Copilot's own rules: cite the docs, look things up
when the digest is not enough, say plainly when Mission Control does not do something, and leave
watching and steering other sessions to Sidekick.

### Recipes

`copilot/recipes/*.md` holds 30 to 50 short "how do I" recipes. Each is a `# ` title, numbered
steps, and a last line citing the docs it rests on:

```markdown
# How do I turn on voice?

1. Open **Settings > Feature flags** and switch **Voice addressing** on.
2. Open **Settings > Setup > Voice** for microphone access and the speech model.

Source: docs/voice.md#turning-voice-on
```

A `Source:` line may cite several sections, separated by commas. Every citation must name a heading
that exists, by the same anchor rule as the CI link check (`scripts/doc-anchors.mjs`), or the
generator fails.

### The cap

The digest may be at most **45,000 estimated tokens**. The generator warns above 40,000 and fails
above 45,000, and it fails any section over its own budget, so one growing doc cannot crowd out the
others. The estimate is `ceil(bytes / 3)`, chosen so the cap holds in real tokens: a docs fixture
measured once with Claude's tokenizer came to 2,761 tokens, about 3.02 bytes a token, and three
bytes a token estimates it at 2,779. The test pins the divisor against that one measurement and
fails if the estimate would undercount it. It cannot notice the tokenizer changing, so measure
again if that is in doubt. Tests never call a tokenizer service.

### Keeping it fresh

`test/copilot-knowledge.test.ts` renders the digest again and compares it with the committed
module, so `npm test` fails when any source has changed without regenerating. It also fails when a
recipe cites an anchor that no longer exists, when a section is over its budget, and when the whole
is over the cap.

After editing a doc the manifest names, a recipe, `copilot/rules.md`, a keyboard action, a feature
flag, a Settings category, a built-in resident or a dashboard route, run:

```sh
npm run copilot-knowledge
```

and commit `src/server/copilot/knowledge.generated.ts`. When a section outgrows its budget, choose
a smaller anchor (or an `intro`) rather than raising the budget past the cap.

## Looking things up

Two read-only Mission MCP tools answer from the docs index of the build the daemon is running:

| Tool | Route | What it returns |
| --- | --- | --- |
| `copilot_search_docs({ query, limit? })` | `POST /mcp/copilot/docs/search` | Up to eight sections, best first, each with its title, `docs/<file>.md#<anchor>` key and a 300-character excerpt |
| `copilot_read_doc({ path, anchor, page? })` | `POST /mcp/copilot/docs/read` | One section with its subsections, in pages of at most 6,000 estimated tokens, with the page count |

Search is local lexical ranking (BM25 over each heading's own text, with the heading and file name
weighted higher). It uses no embeddings and no network. A read names a section by the path and
anchor of its key; anything that is not a key in the index, a `../` path included, is refused with
404.

Both routes answer 404 while the `copilot` flag is off, and 403 unless the caller is a live session
Mission Control registered, identified by its signed credential. While the index file is missing
they answer 503. No task kind is given these tools yet; the Copilot resident will be the first.
