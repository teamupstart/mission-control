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

## Shape: one package or a monorepo

| Signal | Reads as |
|---|---|
| `package.json` `workspaces`, `pnpm-workspace.yaml`, `lerna.json`, `nx.json` | JavaScript workspace: each package directory with its own `package.json` and source |
| `settings.gradle(.kts)` `include(...)`, `pom.xml` `<modules>` | JVM subprojects: each included directory with code |
| `go.work` | several Go modules |
| `Cargo.toml` `[workspace]` | several Rust crates |
| several `pyproject.toml` files, each next to code | several Python packages |
| `workspace.toml` with `bases/`, `components/`, `projects/` (Polylith) | usually one package: the projects reassemble shared bricks and hold no code of their own |
| `turbo.json` alone, with no workspaces | one package with a build cache |
| a second app in its own directory with its own manifest (for example a web client inside a service repository) | a second package |

## Language and framework

| Ecosystem | Manifest | Framework evidence |
|---|---|---|
| Python | `pyproject.toml`, `requirements*.txt`, `setup.cfg`, `poetry.lock`, `uv.lock` | `django`, `fastapi`, `flask` in the dependencies |
| JVM | `build.gradle(.kts)`, `gradle/libs.versions.toml`, `pom.xml` | `spring-boot`, `ktor`, `micronaut`, or a server's plugin SPI (for example `keycloak-server-spi`) |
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
