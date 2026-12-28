# AGENTS.md templates and refine rules

## A new root AGENTS.md

Fill in what you read and what the user confirmed. Leave out a section that would be empty,
rather than writing a placeholder. Aim for a page: under about 150 lines, and fewer is
better. Every line an agent reads costs it attention on every task.

````markdown
# AGENTS.md

<One or two sentences: what this repository is, and what it is for.>

Read .agents/memory/MEMORY.md (this repository's agent memory) before starting work, and load the lessons relevant to your task.

## Commands

```sh
<install>          # set up dependencies
<build>
<lint>             # the strict form, even if CI tolerates failures
<type-check>
<test>             # all tests
<one test>         # a single test, with the placeholder the runner expects
<run>              # run it locally
```

## Constraints

- <A rule an agent must follow here: a generated file and the command that regenerates it,
  a path not to edit by hand, a check to run before handing over, a convention reviewers
  enforce.>

## Layout

- `<directory>/`: <what lives there. Only the directories an agent needs to find its way.>

## Patterns

Decided with the maintainers. Follow these in new and changed code. Leave existing code that differs as it is, unless the task says to change it.

- **<Topic>:** <the rule the user chose, word for word. Only when the root is a package: it holds code of its own.>

## More

- [README.md](README.md): <what it covers>
- [<document>](<path>): <what it covers>
````

## A package AGENTS.md, in a monorepo

Only what differs from the root. Aim for 60 lines. Once setup adds to a package file, it
holds at most 100 lines and 6 KiB, and the root file, any `AGENTS.md` between and the package
file together stay within 24 KiB. One rule is one bullet line of at most 240 characters.

````markdown
# AGENTS.md: <package>

<One sentence: what this package is.> The repository-wide rules are in the
[root AGENTS.md](<relative path to the root>/AGENTS.md).

## Commands

```sh
<the package's own commands, with where to run them from>
```

## Constraints

- <only the rules that apply to this package and not to the rest>

## Patterns

Decided with the maintainers. Follow these in new and changed code. Leave existing code that differs as it is, unless the task says to change it.

- **<Topic>:** <the rule the user chose, word for word, in the catalog order>
````

The Patterns section is the format of [patterns.md](patterns.md#the-patterns-section): the
fixed opening line, one bullet per decided topic, and nothing else.

## Refining one that exists

- Keep the maintainers' words, headings, order and formatting. Do not restyle it.
- Add a missing command to the section that already lists commands. With no such section,
  add `## Commands` after the opening paragraph.
- Add a missing constraint to the section that already lists rules, or add `## Constraints`.
- Change a statement only when a conflict showed it is wrong and the user agreed. Show the
  old and the new text in the summary.
- Do not delete a section, even a long one. If a section is long enough to belong in
  `docs/`, suggest that in the summary and leave it.
- A file that duplicates the README or another doc stays as it is; suggest a link in the
  summary.
- Never copy text from another agent's rule file into `AGENTS.md`. Link to it.
- A topic that already has a rule, in a `## Patterns` section or in the maintainers' own
  words, is decided: do not ask about it again, and do not add a second rule for it.
- Add new rules to an existing `## Patterns` section in the catalog order. Never rewrap,
  reorder or reword the lines already there.
- Never trim an existing file to make room. Past the limits above, step 4 of the skill asks
  the user first.

## What never goes in

- Secrets, tokens, passwords, API keys, or a credential, even a local default.
- Personal data, such as a real user's identifier in an example.
- Paths that exist on one machine only, such as a home directory.
- Shared standards text. It belongs to its own source, which task shaping can deliver to agents
  when it is configured to, so a copy here would only drift.
