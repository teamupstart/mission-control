import { RepositoryCapabilityError, type RepositoryProvider } from "./contracts.ts";

/**
 * Phase 2 stub for the Antigravity CLI (`headless` / `agy acp`) Gemini Local Inspector provider.
 * Phase 4 replaces this with the `agy acp` stdio protocol and permission allowlist adapter.
 */
export const runGeminiAgyRepositoryWorkload: RepositoryProvider = async () => {
  throw new RepositoryCapabilityError("unsupported_transport");
};
