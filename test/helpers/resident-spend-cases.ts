// Real launches and the unknown-model recovery remain browser journeys. Every
// model also goes through the profile routes and saved editor in the Node suite.
export const residentSpendCases = [
  { agent: "codex", model: "gpt-6.1-sol", launch: true },
  { agent: "codex", model: "gpt-6.1-terra", launch: false },
  { agent: "codex", model: "gpt-6.2-sol", launch: true },
  { agent: "codex", model: "gpt-6.2-astra", launch: true },
  { agent: "claude", model: "claude-fable-5-1", launch: false },
  { agent: "claude", model: "claude-opus-5-5", launch: false },
  { agent: "claude", model: "claude-sonnet-5-5", launch: false },
  { agent: "claude", model: "claude-haiku-5-5", launch: false },
  { agent: "claude", model: "claude-opus-5-6", launch: true },
  { agent: "claude", model: "claude-sonnet-5-6", launch: true },
  { agent: "codex", model: "unpriced-future-model", launch: false },
] as const;
