// Imported lazily: the service resolves the state directory at import, after a test sets its home.

/** Finish, or replay, every removal the artifact store at `root` started. A removal keeps its
 * guard directory non-searchable until then, so deleting the fixture fails with EACCES. */
export async function settleRepositoryArtifacts(root?: string): Promise<void> {
  const { WorkflowRepositoryArtifactService } = await import("../../src/server/workflows/repository-artifact/service.ts");
  const { WorkflowStore } = await import("../../src/server/workflows/store.ts");
  const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
  await service.settled();
  await service.reconcile();
  await service.settled();
}
