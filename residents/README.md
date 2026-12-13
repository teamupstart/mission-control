# residents/

The resident profiles Mission Control ships. Each document here is a **built-in resident**:
it is installed on every machine, opened read-only on the Residents page, and replaced by
the new build's copy when Mission Control upgrades. Operators customize one with
**Duplicate to edit**, which makes an ordinary profile they own.

Each document is compiled into the build: `npm run residents` embeds its exact bytes in
`src/server/residents/builtin-residents.generated.ts`. Edit the Markdown here, run the
generator, and commit the generated module. Never hand-edit it.

- The filename is the durable half of the profile id (`builtin:<filename>`). Never rename or
  remove a shipped document: running residents and their history name that id.
- The first level-one heading is the profile's name and the paragraph under it is its
  description. The whole document becomes the profile's instructions.
- Every other setting (harness, model, loop, authority) lives beside the document's slug in
  `src/server/residents/builtin-residents.ts`.
- A built-in whose role is a shipped Persona has no document here. Its entry in
  `builtin-residents.ts` names the Persona's slug in `persona`, takes its name and description from
  that Persona, and ships with empty instructions, so anything an operator adds to a duplicate
  follows the Persona's guidance. The entry's slug is still the durable half of its id. Sidekick
  is the one built-in shipped this way: its role is [`personas/sidekick.md`](../personas/sidekick.md).
- Name the person a resident works for "the operator". A document is public: never put a
  personal name, handle or email address in one.

The shipped documents are [Agent Shepherd](agent-shepherd.md) and
[Bug Fix Inspector](bug-fix-inspector.md).

See [docs/residents.md](../docs/residents.md#built-in-residents).
