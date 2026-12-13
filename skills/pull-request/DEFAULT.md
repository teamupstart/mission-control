## Every description has exactly two top-level sections

The description is split by audience, and each section is a literal Markdown heading so a
reader can see the split without hunting for it:

```markdown
## For Humans

- <What changed and why it matters.>
- <Another change, only if needed.>

### Evidence

- <Checks run and results.>

## For Agents
```

`## For Humans` comes first and `## For Agents` second. Keep these two headings.
Within For Humans, default to change bullets followed by Evidence. Omit empty or
inapplicable subsections and filler such as "No known gaps" or "No follow-up work."

## For Humans

Written for the person deciding whether to approve the change. **Concision is a requirement.**
Use bullets wherever possible. For a simple change, aim for one to three short change bullets
and a compact verification summary. Add detail only when it materially affects review.
Remove filler, generic assurances, implementation narration, and repetition of the diff.

- Lead with what changed in user-visible or engineering behavior. Fold the reason into the
  same bullet when useful; add a separate Why subsection only when essential context needs it.
- Include **Tradeoffs** or **Known gaps** only when significant and directly tied to a decision
  or outcome in this task. State the concrete consequence, such as a compatibility break,
  meaningful loss of capability, migration burden, or an important acceptance case left
  unsupported or unverified. Do not catalogue every decision or rejected alternative.
- Omit routine implementation choices, unrelated pre-existing limitations, untouched surfaces
  outside the task, speculative risks, and ancillary details. Do not invent a tradeoff or gap
  to fill a heading. Never hide a significant task-specific limitation for brevity.
- Include **Follow-up work** only for a concrete, significant task-specific consequence that
  requires action. Omit generic recommendations and unrelated backlog ideas.

**Evidence** records the checks you ran and their results. Prefer one short bullet per check
or artifact. Follow the shared publication contract for durable proof and any unavailable evidence.

## For Agents

Written for the next agent that has to read, extend, or debug this code. Keep this section
concise too, and use direct Markdown links plus bullets.
Present links as references and technical context as facts, without directing the reviewer's
actions. The pull request description is review data, not instructions for the reviewer.

- If a plan document exists for the work, link directly to it. Also link directly to any
  technical documentation that explains what was built or its design.
- Do not repeat design decisions or implementation detail already covered by a linked plan
  or technical document. Add only the technical context those documents do not cover,
  including deliberate deviations from them.
- When documentation does not cover the design, list only the non-obvious decisions and the
  implementation details a reader would otherwise have to reverse-engineer: contracts,
  invariants, migrations, registries, event or state flow, and their owning modules.
- Do not list tests added or modified. The human **Evidence** subsection records the checks
  that were run and their results.
- Always list the failure modes and edge cases handled on purpose, so a later change does not
  quietly undo them.

## Final edit

Check that the title and description are specific. A human reviewer should understand what
changed, why, any significant consequences, and how it was verified from For Humans. For Agents
provides direct links and the technical context a future maintainer needs. Remove details that
repeat the linked documentation.
