import { PersonaWorkloadRequestSchema, type PersonaWorkloadResult } from "@shared/repository-access.ts";
import {
  REPOSITORY_PROVIDERS, repositoryProviderError, repositoryWorkerResult, type RepositoryProviderLaunch,
} from "../server/workflows/persona-workload/providers.ts";

// The daemon sends one request through the supervisor's private stdin after recording its identity.
let result: PersonaWorkloadResult;
try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input: Pick<RepositoryProviderLaunch, "request" | "binary" | "mcp"> = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const request = PersonaWorkloadRequestSchema.parse(input.request);
  const output = await REPOSITORY_PROVIDERS[request.execution.provider]({
    ...input, request, cwd: process.cwd(), env: process.env as Record<string, string>,
    signal: AbortSignal.timeout(Math.max(1, request.deadline - Date.now())),
  });
  // Returned: invalid content is reported as a returned reply, never as a provider failure.
  result = repositoryWorkerResult(request, output);
} catch (error) {
  result = repositoryProviderError(error);
}
process.stdout.write(JSON.stringify(result));
