# Where to look

Read these with the file tools you have. Nothing here needs a command that installs, builds
or runs the code. Start from `git ls-files`, so that what you read is what the repository
tracks.

## Agent guidance

```sh
git ls-files | grep -iE '(^|/)(AGENTS|CLAUDE|GEMINI)\.md$|(^|/)\.cursorrules$|^\.cursor/rules/|copilot-instructions\.md$|^\.github/instructions/|(^|/)\.windsurfrules$|(^|/)memory-bank/|MEMORY_BANK\.md$|^\.claude/'
```

| File | What it is |
|---|---|
| `AGENTS.md`, at any depth | read by most agents; a nested one governs its directory |
| `CLAUDE.md` | read by Claude Code; may be a symbolic link to `AGENTS.md`, or import it with a line `@AGENTS.md` |
| `CLAUDE.local.md` | one person's notes, normally not committed: never edit it |
| `.cursorrules`, `.cursor/rules/*.mdc` | Cursor rules |
| `.github/copilot-instructions.md`, `.github/instructions/` | GitHub Copilot instructions |
| `GEMINI.md` | Gemini CLI instructions |
| `MEMORY_BANK.md`, `memory-bank/` | a memory-bank convention: notes agents are told to keep current |
| `.claude/` | Claude Code commands and settings for the repository |
| `.agents/repo-facts.json`, `.agents/memory/` | earlier setup output |

`README.md`, `CONTRIBUTING.md`, a `docs/` site and ownership files (`CODEOWNERS`, an
ownership or service catalog file) are not agent files, but they are what `AGENTS.md` links
to instead of copying.

## Code packages

Step 3 of the skill builds the package inventory from this section. Work from `git ls-files`
and from manifests and workspace declarations alone: open no package source to find a
package.

### What counts as a code package

A **code package** is a directory that meets all three conditions:

- it is a declared member of a workspace or build, or it carries its own manifest;
- it holds first-party source files that git tracks;
- no exclusion below applies to it.

The repository root is a package when it holds tracked source of its own outside every
member package. In a repository with one package, the root is that package. Each tracked
file belongs to exactly one package: the deepest package directory that contains it. A
**source file** is a file in one of the package's programming languages: not documentation,
data, images, lockfiles or the manifest itself.

### Detection order

Start from one list of every tracked manifest and build file, at any depth, and work through
all of it. Do not search only for the kinds you expect: a Swift package under `scripts/` or a
native add-on beside a JavaScript app is found the same way.

```sh
git ls-files | grep -E '(^|/)(package\.json|pnpm-workspace\.yaml|lerna\.json|nx\.json|project\.json|settings\.gradle(\.kts)?|build\.gradle(\.kts)?|pom\.xml|go\.mod|go\.work|Cargo\.toml|pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|Gemfile|composer\.json|Package\.swift|[^/]+\.(sln|csproj|fsproj)|binding\.gyp|CMakeLists\.txt|meson\.build|workspace\.toml|turbo\.json)$'
```

1. **Declared members.** Resolve every workspace and build declaration, and honour its own
   exclude list, such as a `!` pattern in `workspaces` or an `exclude` key in a Cargo
   `[workspace]`:

   | Declaration | Members |
   |---|---|
   | `package.json` `workspaces`, `pnpm-workspace.yaml`, `lerna.json`, `nx.json` with `project.json` files | JavaScript: each matched directory with its own `package.json` |
   | `settings.gradle(.kts)` `include(...)`, `pom.xml` `<modules>` | JVM: each included directory |
   | `go.work` `use` | Go: each listed module |
   | `Cargo.toml` `[workspace]` `members` | Rust: each listed crate |
   | a Python workspace table, such as `[tool.uv.workspace]` in `pyproject.toml` | Python: each listed member |
   | `Package.swift` | Swift: one package per manifest |
   | a `.sln` solution file | .NET: each project it lists, by its `.csproj` or `.fsproj` |
   | `binding.gyp`, or the top `CMakeLists.txt` or `meson.build` of a tree | native code: the directory that holds it |

2. **Undeclared packages.** Any other tracked manifest, from the table above or from
   [Language and framework](#language-and-framework), whose directory holds tracked source
   of its own: for example a web client inside a service repository, or a tool in its own
   directory.
3. **Record** each candidate: its path; its ecosystem; its manifest; how it was found (the
   declaration that names it, or its own manifest); its tracked source file count, leaving
   out the files that belong to a deeper package and the files excluded below; and whether
   it has an `AGENTS.md`.

Two shapes stay one package, as they are:

- `turbo.json` alone, with no workspaces: one package with a build cache.
- `workspace.toml` with `bases/`, `components/` and `projects/` (Polylith): the projects
  reassemble shared bricks and hold no code of their own.

### What is excluded

Imported libraries, vendored code and generated code are never covered. Check each
candidate against the exclusions in this order; the first that applies is its reason, and
the user sees every exclusion with its reason.

| # | Excluded | Evidence | Certainty |
|---|---|---|---|
| E1 | Installed dependencies, build output, virtual environments | not in `git ls-files` | firm |
| E2 | Git submodules | gitlink entries, mode `160000` in `git ls-files -s`, and the paths in `.gitmodules` | firm |
| E3 | Directories marked vendored or generated | `git check-attr linguist-vendored linguist-generated -- <paths>` reports `set` or `true` | firm |
| E4 | Tool-managed dependency directories that are tracked | a path segment `node_modules`, `bower_components`, `Pods`, `Carthage`, `.yarn` or `site-packages`, or a `vendor` directory with its tool's record, such as `vendor/modules.txt` beside `go.mod` or `vendor/autoload.php` beside `composer.json` | firm |
| E5 | Other vendoring directories | a path segment `vendor`, `vendored`, `third_party`, `third-party`, `external` or `extern` | borderline |
| E6 | A local copy of someone else's library | a vendoring metadata file in the directory (such as `vendor.json`, `README.vendor` or an `UPSTREAM` file naming another repository), a manifest whose origin is another repository, or a dependency override that points a published library's name at the directory | borderline |
| E7 | Generated-only packages | every source file carries a generated marker, or the directory is a generator's output | firm |
| E8 | Directories with a manifest and no source of their own | wrappers, documentation sites with content only, configuration-only packages | borderline |
| E9 | Fixture packages | under `fixtures`, `__fixtures__`, `testdata` or `test-data` | firm |
| E10 | Sample packages | under `examples`, `samples` or `templates` | borderline |

- **Firm** means the directory is left out, and the inventory question lists it with its
  reason.
- **Borderline** means the evidence can mislead: a team's own code can sit in an `external/`
  directory, and a sample can be the product. Each borderline directory is an option in the
  inventory question, and it is covered only when the user ticks it.
- A **generated marker** is a header such as `Code generated ... DO NOT EDIT.`, `@generated`
  or `<auto-generated>`, or a name such as `*.generated.*`, `*_pb2.py` or `*.pb.go`. A
  **generator's output** is a directory that a script or configuration in the repository
  names as where it writes.
- Read `.gitmodules` and `.gitattributes` from the working tree. Never read them, or
  anything else, through `git show`.

Inside an included package, the files that meet E3, E4, E5 or E7 evidence on their own, such
as a generated client or a vendored helper directory, are left out of its source count and
of every pattern count. They cannot create a pattern or a conflict. Judge a file's path from
the package's own directory down: a package the user ticked in spite of a borderline
exclusion, such as `external/api`, keeps its source, and only E5 evidence below it counts.

## Language and framework

| Ecosystem | Manifest | Framework evidence |
|---|---|---|
| Python | `pyproject.toml`, `requirements*.txt`, `setup.cfg`, `poetry.lock`, `uv.lock` | `django`, `fastapi`, `flask` in the dependencies |
| JVM | `build.gradle(.kts)`, `gradle/libs.versions.toml`, `pom.xml` | `spring-boot`, `ktor`, `micronaut` |
| JavaScript and TypeScript | `package.json`, with the lockfile naming the package manager (`package-lock.json` npm, `yarn.lock` yarn, `pnpm-lock.yaml` pnpm, `bun.lock` bun) and `tsconfig.json` for TypeScript | `next`, `react`, `vue`, `express`, `@nestjs/core` |
| Go | `go.mod` | `gin`, `echo`, `chi`, `google.golang.org/grpc` |
| Rust | `Cargo.toml` | `axum`, `actix-web`, `tonic` |
| Ruby | `Gemfile` | `rails`, `sinatra` |

The language is the one most of the repository's own code is in, not the one its build
scripts or tooling use.

## API style

Count only the interface the repository itself serves or consumes as its own entry point.
Calling another service's API is not this repository's API style.

| Value | Evidence |
|---|---|
| `grpc` | `.proto` files with `service` definitions and a server that registers them |
| `rest` | HTTP route declarations: framework routers, JAX-RS `@Path`, Spring `@RestController`, an OpenAPI document the service publishes |
| `graphql` | `.graphql` schema files and a GraphQL server library |
| `events` | a queue or stream consumer as an entry point (Kafka, SQS, Pub/Sub), or events the service publishes as its contract |

A frontend's own route handlers that only serve its pages are part of the frontend. Ask
before giving a frontend an API style.

## Archetype

| Value | Evidence |
|---|---|
| `service` | a long-running server or worker, with an image (`Dockerfile`) and deployment configuration (Helm charts, Kubernetes manifests, a deploy pipeline) |
| `frontend` | a user interface application: a UI framework, pages or routes, and a static, edge or hosting deployment |
| `library` | published for others to import: a package name and version meant for a registry, and no deployment |

## Commands

| Where | What to read |
|---|---|
| `Makefile`, `justfile`, `Taskfile.yml`, and the files they include | the targets developers run |
| `package.json` `scripts` | the scripts, and which package manager runs them |
| Gradle or Maven build files | the tasks the build defines, and plugins such as `detekt`, `ktlint` or `spotless` |
| `tox.ini`, `noxfile.py`, `[tool.*]` sections of `pyproject.toml` | Python test and lint runners |
| `.pre-commit-config.yaml` | the checks that run before each commit |
| CI: `.github/workflows/*.yml`, `Jenkinsfile`, `.circleci/config.yml`, `.gitlab-ci.yml`, `.buildkite/` | the commands that gate a merge |
| `README.md`, `CONTRIBUTING.md`, `docs/` | setup steps and the commands people document |

Record which commands CI runs. When CI tolerates a failure (`|| true`, `|| exit 0`,
`continue-on-error: true`, a stage marked unstable instead of failed), say so, and give
agents the strict command so that their changes do not add to it.

Runtime versions live in `.tool-versions`, `.node-version`, `.nvmrc`, `.python-version`,
`Dockerfile` base images and the build's toolchain settings. Two of these that disagree are a
conflict.

## Domain

Rarely written down. Hints: the team named in `CODEOWNERS` or an ownership file, a service
catalog entry, and the README's first paragraph. Propose `domain` and `sub_domain` as
questions for the user, with the standards source's folder names as the choices when you
can read them.
