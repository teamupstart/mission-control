import { RepositoryCapabilityError, type RepositoryProvider } from "./contracts.ts";

/**
 * Phase 2 stub for the Gen AI SDK (`sdk`) Gemini Local Inspector provider.
 * Phase 3 replaces this with the `@google/genai` + MCP client tool loop.
 */
export const runGeminiSdkRepositoryWorkload: RepositoryProvider = async () => {
  throw new RepositoryCapabilityError("unsupported_transport");
};
