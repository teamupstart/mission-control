import { useEffect, useState } from "react";
import { WorktreePreservePathsSchema } from "@shared/protocol.ts";
import type { WorktreeRepositoryView } from "@shared/worktrees.ts";

export interface RepositoryPolicyDraft {
  /** One glob per line, as typed. */
  paths: string;
  setPaths: (next: string) => void;
  preservePaths: string[];
  pathsValid: boolean;
  pathsChanged: boolean;
  setup: string[];
  setSetup: (next: string[] | ((current: string[]) => string[])) => void;
  setupChanged: boolean;
}

/** Unsaved edits to one repository's kept paths and setup command. A saved change replaces them. */
export function useRepositoryPolicyDraft(policy: WorktreeRepositoryView["policy"]): RepositoryPolicyDraft {
  const savedPaths = policy.preservePaths?.join("\n") ?? "";
  const [paths, setPaths] = useState(savedPaths);
  useEffect(() => setPaths(savedPaths), [savedPaths]);
  // Compared by content: each inventory read brings a new array, and that must not drop an edit.
  const savedSetup = JSON.stringify(policy.setupArgv ?? []);
  const [setup, setSetup] = useState<string[]>(policy.setupArgv ?? []);
  useEffect(() => setSetup(JSON.parse(savedSetup) as string[]), [savedSetup]);
  const preservePaths = paths.split("\n").filter(Boolean);
  return {
    paths, setPaths, preservePaths,
    pathsValid: WorktreePreservePathsSchema.safeParse(preservePaths).success,
    pathsChanged: paths !== savedPaths,
    setup, setSetup,
    setupChanged: JSON.stringify(setup) !== savedSetup,
  };
}
