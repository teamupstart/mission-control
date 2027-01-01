import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GhRun } from "../../src/server/repo-clone/gh.ts";
import type { GitPluginDeps } from "../../src/server/ui-plugins/git-source.ts";
import { FIXTURE_GIT_ENV } from "./fixture-git-env.ts";
import { writeFiles } from "./ui-plugin-folder.ts";

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];

/** One repository a link can lead to: a bare copy that is served, and the checkout that fills it. */
export class ServedRepo {
  constructor(readonly bare: string, readonly work: string) {
    mkdirSync(dirname(bare), { recursive: true });
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare], { env: FIXTURE_GIT_ENV });
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", work], { env: FIXTURE_GIT_ENV });
  }

  git(...args: string[]): string {
    return execFileSync("git", ["-C", this.work, ...IDENTITY, ...args], { stdio: "pipe", encoding: "utf8", env: FIXTURE_GIT_ENV }).trim();
  }

  /** Write files, commit everything and push it to `branch`. Returns the commit. */
  commit(files: Record<string, string | Buffer>, branch = "main"): string {
    writeFiles(this.work, files);
    this.git("add", "--all");
    return this.push("change", branch);
  }

  /** Commit what is staged, or nothing at all, and push it to `branch`. */
  push(message: string, branch = "main"): string {
    this.git("commit", "--quiet", "--allow-empty", "-m", message);
    this.git("push", "--quiet", "--force", this.bare, `HEAD:refs/heads/${branch}`);
    return this.git("rev-parse", "HEAD");
  }

  tag(name: string, ...options: string[]): void {
    this.git("tag", ...options, name);
    this.git("push", "--quiet", this.bare, `refs/tags/${name}`);
  }
}

/** A folder standing in for the web: `https://host/path` is the bare repository at `host/path`. */
export class GitWeb {
  private made = 0;
  /** What every command asked Git to read, in order. */
  readonly asked: string[] = [];

  constructor(private readonly root: string) {}

  repo(path: string): ServedRepo {
    return new ServedRepo(join(this.root, "web", path), join(this.root, `work-${++this.made}`));
  }

  /** Take a repository away from an address. */
  drop(path: string): void {
    rmSync(join(this.root, "web", path), { recursive: true, force: true });
  }

  transport(config: readonly string[] = []): NonNullable<GitPluginDeps["transport"]> {
    return {
      protocol: "file",
      address: (address) => {
        this.asked.push(address);
        return `file://${join(this.root, "web", address.replace("https://", "").replace(/\.git$/, ""))}`;
      },
      config,
    };
  }
}

/** Temporary repositories a reading left behind in this worker's own temp folder. There must never be one. */
export const leftoverRepos = (): string[] => readdirSync(process.env.TMPDIR!).filter((name) => name.startsWith("mission-plugin-git-"));

/**
 * `gh api` for the two questions Mission Control asks. GitHub answers for an old name until
 * another repository takes it, and a number never changes.
 */
export class FakeGitHub {
  signedIn = true;
  readonly names = new Map<string, number>();
  readonly repositories = new Map<number, string>();

  add(id: number, name: string): void {
    this.repositories.set(id, name);
    this.names.set(name, id);
  }

  /** Rename a repository or move it to another owner. Its old name keeps leading to it. */
  move(id: number, name: string): void { this.add(id, name); }

  readonly gh = async (args: string[]): Promise<GhRun> => {
    const answer = (code: number, stdout: string, stderr = ""): GhRun => ({ code, stdout, stderr, signal: null, timedOut: false, aborted: false, notStarted: false });
    if (!this.signedIn) return answer(4, "", "To get started with GitHub CLI, please run:  gh auth login");
    const [, path = ""] = args;
    const id = path.startsWith("repositories/") ? Number(path.slice("repositories/".length)) : this.names.get(path.slice("repos/".length));
    const name = id === undefined ? undefined : this.repositories.get(id);
    return name ? answer(0, JSON.stringify({ id, full_name: name })) : answer(1, "", "gh: Not Found (HTTP 404)");
  };
}
