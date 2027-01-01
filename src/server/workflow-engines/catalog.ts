import type { BuiltinWorkflow } from "../workflows/builtin-workflows.ts";
import { BUILTIN_WORKFLOWS_FOR_BINDING, WorkflowStore } from "../workflows/store.ts";
import { BUILTIN_WORKFLOWS_V2 } from "../workflows-v2/builtins.ts";

// The Library holds both engines' workflows in one store. V1's folder can't import V2's, so what
// ships with Mission Control for either is put together here.

const BUILTIN_WORKFLOWS_OF_BOTH: readonly BuiltinWorkflow[] = [...BUILTIN_WORKFLOWS_FOR_BINDING, ...BUILTIN_WORKFLOWS_V2];

/** The store the daemon gives everything that reads the Library. */
export const createWorkflowLibraryStore = (): WorkflowStore => new WorkflowStore(undefined, undefined, BUILTIN_WORKFLOWS_OF_BOTH);
