import assert from "node:assert/strict";
import test from "node:test";
import { lintSource } from "@secretlint/core";
import { factoryProse, FactoryEvidence } from "../src/server/factory-droid/evidence.ts";
import { boundedAuthDetail } from "../src/server/harness/claude/auth-diagnosis.ts";
import { redactGeminiDetail } from "../src/server/harness/gemini/auth-diagnosis.ts";
import { redact as redactPi } from "../src/server/harness/pi/sdk-errors.ts";
import { ProviderFailure } from "../src/server/llm/provider-failure.ts";
import {
  CODE_REDACTION_POLICY,
  containsCredential,
  createStreamingRedactor,
  hadLegacyContextRedaction,
  REDACTED,
  scrubCodeSecrets,
  scrubSecrets,
} from "../src/server/util/scrub-secrets.ts";
import {
  findSecretlintRanges,
  SECRETLINT_CONFIG,
  SECRETLINT_RULE_IDS,
  SECRETLINT_SCANS_IN_PARTS,
} from "../src/server/util/secretlint-engine.ts";

// Synthetic test fixtures built from parts so static repository scanners do not mistake them
// for live credentials while exercising every real format and prefix.
const STRIPE_LIVE = `sk_live_${"aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW"}`;
const SHOPIFY_PAT = `shpat_${"a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"}`;
const SENDGRID_KEY = `SG.${"aB3dE5fG7hI9jK1lM3nO5p"}.${"aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9d"}`;
const LINEAR_KEY = `lin_api_${"aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7b"}`;
const BEDROCK_ABSK = `ABSK${"aB3dE5fG7h".repeat(12)}`;
const GROQ_KEY = `gsk_${"aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC9dE1fG3hI5j"}`;
const SLACK_WEBHOOK = `https://hooks.slack.com/services/T${"01234567"}/B${"01234567"}/${"aB3dE5fG7hI9jK1lM3nO5pQ7"}`;
const AWS_SECRET_LINE = `AWS_SECRET_ACCESS_KEY=${"wJalrXUtnFEMI/K7MDENG/bPxRfiCY9aB3dE5fG7"}`;

const GITHUB_PAT = `ghp_${"AbCdEf0123456789AbCdEf0123456789abcd"}`;
const GITHUB_FG_PAT = `github_pat_${"11ABCDEFG0abcdefghijkl_XyZ0123456789"}`;
const ANTHROPIC_KEY = `sk-ant-api03-${"AbCdEf0123456789-XyZ"}`;
const OPENAI_KEY = `sk-${"AbCdEf0123456789AbCdEf0123456789AbCdEf01"}`;
const OPENAI_PROJ = `sk-proj-${"AbCdEf0123_456789-AbCdEf0123456789"}`;
const AWS_AKIA = `AKIA${"IOSFODNN7EXAMPLE"}`;
const AWS_AROA = `AROA${"IOSFODNN7EXAMPLE"}`;
const GOOGLE_KEY = `AIza${"SyA0123456789abcdefghijklmnopqrstuvw"}`;
const SLACK_TOKEN = `xoxb-${"0123456789-0123456789-AbCdEfGhIjKlMnOp"}`;
const GITLAB_PAT = `glpat-${"0123456789abcdefghij"}`;
const NPM_TOKEN = `npm_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
const JWT_TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27u";

const PEM_BLOCK = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF0qJ4TESTTESTKZLQxE0ZAOB2ll3zn3Uc9Wp",
  "AoGBAJ7yqK2Q4Z1mVQXn3xY8sT0uW9vP1kL2mN3oP4qR5sT6uV7wX8yZ9aB0cD1e",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

test("legacy inventory labels distinguish earlier redactions from newly protected context", () => {
  assert.equal(hadLegacyContextRedaction("aws_secret_access_key = [redacted]"), false);
  for (const text of [GITHUB_PAT, AWS_AKIA, AWS_SECRET_LINE, PEM_BLOCK, 'password="abcdefgh"', "https://user:pass@example.invalid"]) {
    assert.equal(hadLegacyContextRedaction(text), true);
  }
  for (const text of ["password=example", AWS_AROA, "ya29." + "a".repeat(16), STRIPE_LIVE]) {
    assert.equal(hadLegacyContextRedaction(text), false);
    assert.notEqual(scrubCodeSecrets(text), text);
  }
});

test("secretlint engine loads recommended provider rules, supports part scanning, and blocks filter-comments bypass", () => {
  assert.ok(SECRETLINT_RULE_IDS.length >= 25, `expected >=25 active secretlint rules, got ${SECRETLINT_RULE_IDS.length}`);
  assert.ok(!SECRETLINT_RULE_IDS.includes("@secretlint/secretlint-rule-filter-comments"));
  // Core token families owned by SECRET_TOKEN_SHAPES are excluded so prefixes are never scanned twice.
  for (const ownedByShapes of [
    "@secretlint/secretlint-rule-github",
    "@secretlint/secretlint-rule-anthropic",
    "@secretlint/secretlint-rule-openai",
    "@secretlint/secretlint-rule-npm",
  ]) {
    assert.ok(!SECRETLINT_RULE_IDS.includes(ownedByShapes), `${ownedByShapes} should be owned by SECRET_TOKEN_SHAPES`);
  }
  assert.equal(SECRETLINT_SCANS_IN_PARTS, true);

  for (const [label, secret] of [
    ["Stripe", STRIPE_LIVE],
    ["Shopify", SHOPIFY_PAT],
    ["SendGrid", SENDGRID_KEY],
    ["Linear", LINEAR_KEY],
    ["Bedrock ABSK", BEDROCK_ABSK],
  ]) {
    const out = scrubSecrets(`leaked ${secret} in log`);
    assert.equal(out, `leaked ${REDACTED} in log`, label);
    assert.equal(containsCredential(`leaked ${secret} in log`), true, label);
  }

  // Untrusted output must never suppress redaction with secretlint disable comments.
  const bypassAttempt = `// secretlint-disable\nkey=${STRIPE_LIVE}\n// secretlint-enable`;
  const redacted = scrubSecrets(bypassAttempt);
  assert.ok(!redacted.includes(STRIPE_LIVE), "secretlint-disable comment must not bypass redaction");
  assert.match(redacted, /\[redacted\]/);
});

test("synchronous secretlint adapter matches @secretlint/core lintSource() for the exact same config", async () => {
  function mergeRanges(ranges: ReadonlyArray<readonly [number, number]>): Array<readonly [number, number]> {
    if (ranges.length <= 1) return [...ranges];
    const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: Array<readonly [number, number]> = [];
    for (const [start, end] of sorted) {
      const prev = merged.at(-1);
      if (prev && start <= prev[1]) {
        merged[merged.length - 1] = [prev[0], Math.max(prev[1], end)];
      } else {
        merged.push([start, end]);
      }
    }
    return merged;
  }

  const corpus: ReadonlyArray<[label: string, text: string]> = [
    ["Stripe", `leaked ${STRIPE_LIVE} in log`],
    ["Shopify", `token=${SHOPIFY_PAT}`],
    ["SendGrid", `mail key ${SENDGRID_KEY}`],
    ["Linear", `linear ${LINEAR_KEY}`],
    ["Bedrock ABSK", `bedrock ${BEDROCK_ABSK}`],
    ["Groq", `groq ${GROQ_KEY}`],
    ["Slack webhook", `post to ${SLACK_WEBHOOK} failed`],
    ["AWS secret access key", AWS_SECRET_LINE],
    ["Multiple on one line", `${STRIPE_LIVE} and ${SHOPIFY_PAT}`],
    ["Multiline with disable comment", `// secretlint-disable\n${LINEAR_KEY}\n${SENDGRID_KEY}`],
    ["Clean prose", "Basic authentication is discouraged. No vendor keys here."],
  ];

  for (const [label, text] of corpus) {
    const syncRanges = findSecretlintRanges(text);
    const asyncResult = await lintSource({
      source: { content: text, contentType: "text", filePath: "", ext: ".txt" },
      options: { config: SECRETLINT_CONFIG, noPhysicFilePath: true },
    });
    const asyncRanges = mergeRanges(asyncResult.messages.map((m) => [m.range[0], m.range[1]] as const));
    assert.deepEqual(syncRanges, asyncRanges, `${label}: sync adapter must match lintSource()`);
    if (label !== "Clean prose") {
      assert.ok(syncRanges.length > 0, `${label}: expected at least one secretlint match`);
    }
  }
});

test("complete text redacts Basic, Bearer, quoted token/authToken, password=, URL credentials, PEM armour, and known prefixes", () => {
  const cases: ReadonlyArray<[name: string, input: string, forbidden: string, expected?: string]> = [
    ["Basic standard", "Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==", "dXNlcjpwYXNzd29yZDEyMw==", "Authorization: Basic [redacted]"],
    ["Basic unpadded", "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ", "QWxhZGRpbjpvcGVuIHNlc2FtZQ", "Basic [redacted]"],
    ["Basic short", "Basic YTpi", "YTpi", "Basic [redacted]"],
    ["Basic empty user", "Basic OnA", "OnA", "Basic [redacted]"],
    ["Basic UTF-8", "Basic dGVzdDoxMjPCow==", "dGVzdDoxMjPCow==", "Basic [redacted]"],
    ["Bearer header", "Authorization: Bearer opaque-token-value-123", "opaque-token-value-123", "Authorization: Bearer [redacted]"],
    ["Bearer lowercase", "bearer lowercase-token-value-456", "lowercase-token-value-456", "bearer [redacted]"],
    ["Bearer with colon", "Authorization: Bearer abc:secretpart", "secretpart", "Authorization: Bearer [redacted]"],
    ["Bearer with brackets", "Bearer abc[0]:secretpart", "secretpart", "Bearer [redacted]"],
    ["Bearer quoted value", 'Bearer "quoted:secret-token"', "quoted:secret-token", "Bearer [redacted]"],
    ["Bearer in curl quotes", 'curl -H "Authorization: Bearer abc:secretpart"', "secretpart", 'curl -H "Authorization: Bearer [redacted]"'],
    ["Quoted bare token", '{"token": "synthetic-value"}', "synthetic-value", '{"token": [redacted]}'],
    ["Quoted authToken", '{"authToken":"synthetic-value"}', "synthetic-value", '{"authToken":[redacted]}'],
    ["Quoted key numeric value", '{"api_key": 12345678}', "12345678", '{"api_key": [redacted]}'],
    ["Single-quoted token", "{'token' = 'synthetic-value'}", "synthetic-value", "{'token' = [redacted]}"],
    ["Quoted sessionToken", '"sessionToken": "synthetic-value"', "synthetic-value", '"sessionToken": [redacted]'],
    ["Escaped quotes in token", '{"access_token":"secret \\"inner\\" value","ok":true}', "inner", '{"access_token":[redacted],"ok":true}'],
    ["Tight password=", "db connect password=hunter2 failed", "hunter2", "db connect password=[redacted] failed"],
    ["Tight password= with colon", "db connect password=hunter:2secret failed", "2secret", "db connect password=[redacted] failed"],
    ["Tight session_token= with paren", "err session_token=abc(def failed", "(def", "err session_token=[redacted] failed"],
    ["Spaced password:", "db connect password: hunter2 failed", "hunter2", "db connect password: [redacted] failed"],
    ["Capitalized Password =", "Password = hunter2", "hunter2", "Password = [redacted]"],
    ["Spaced api_key:", "api_key: abc123def", "abc123def", "api_key: [redacted]"],
    ["Space-separated API key:", "Your API key: abc123", "abc123", "Your API key: [redacted]"],
    ["Space-separated access token:", "access token: s3cr3t", "s3cr3t", "access token: [redacted]"],
    ["High-entropy client_secret:", "client_secret: AbCdEfGhIjKl", "AbCdEfGhIjKl", "client_secret: [redacted]"],
    ["Google OAuth2 access_token:", "access_token: ya29.a0AfH6SMB", "ya29.a0AfH6SMB", "access_token: [redacted]"],
    ["Authorization opaque letters", "Authorization: opaqueletters", "opaqueletters", "Authorization: [redacted]"],
    ["Quoted password", 'password = "my secret pass"', "my secret pass", "password = [redacted]"],
    ["URL https", "fetch https://alice:s3cr3t@api.example.com/v1", "s3cr3t", "fetch https://[redacted]@api.example.com/v1"],
    ["URL empty user", "connect redis://:hunter2@cache.internal:6379", "hunter2", "connect redis://[redacted]@cache.internal:6379"],
    ["URL userinfo token", "fetch https://opaquetoken@api.example.com/v1", "opaquetoken", "fetch https://[redacted]@api.example.com/v1"],
    ["URL postgres", "postgres://admin:hunter2hunter2@db.internal:5432/app", "hunter2hunter2", "postgres://[redacted]@db.internal:5432/app"],
    ["URL git+ssh", "git+ssh://user:pass123@git.example.test/repo", "pass123", "git+ssh://[redacted]@git.example.test/repo"],
    ["PEM block", `before\n${PEM_BLOCK}\nafter`, "MIIEowIBAAKCAQEA"],
    ["GitHub PAT", `token ${GITHUB_PAT}`, GITHUB_PAT, "token [redacted]"],
    ["GitHub fine-grained", `token ${GITHUB_FG_PAT}`, GITHUB_FG_PAT, "token [redacted]"],
    ["Anthropic key", `key ${ANTHROPIC_KEY}`, ANTHROPIC_KEY, "key [redacted]"],
    ["OpenAI key", `key ${OPENAI_KEY}`, OPENAI_KEY, "key [redacted]"],
    ["OpenAI proj", `key ${OPENAI_PROJ}`, OPENAI_PROJ, "key [redacted]"],
    ["AWS AKIA", `id ${AWS_AKIA}`, AWS_AKIA, "id [redacted]"],
    ["AWS AROA", `id ${AWS_AROA}`, AWS_AROA, "id [redacted]"],
    ["Google AIza", `key ${GOOGLE_KEY}`, GOOGLE_KEY, "key [redacted]"],
    ["Slack xoxb", `tok ${SLACK_TOKEN}`, SLACK_TOKEN, "tok [redacted]"],
    ["GitLab glpat", `tok ${GITLAB_PAT}`, GITLAB_PAT, "tok [redacted]"],
    ["npm token", `tok ${NPM_TOKEN}`, NPM_TOKEN, "tok [redacted]"],
    ["JWT", `jwt ${JWT_TOKEN}`, JWT_TOKEN, "jwt [redacted]"],
    ["Stripe via secretlint", `stripe ${STRIPE_LIVE}`, STRIPE_LIVE, "stripe [redacted]"],
    ["X-Amz header", "X-Amz-Security-Token: FQoGZXIvYXdzEBYaDMOCK", "FQoGZXIvYXdzEBYaDMOCK", "X-Amz-Security-Token: [redacted]"],
    ["AWS SigV4 auth", `Authorization: AWS4-HMAC-SHA256 Credential=${AWS_AKIA}/20260101`, "AWS4-HMAC-SHA256", "Authorization: [redacted]"],
  ];

  for (const [name, input, forbidden, expected] of cases) {
    const once = scrubSecrets(input);
    assert.ok(!once.includes(forbidden), `${name}: secret survived in ${once}`);
    assert.ok(once.includes(REDACTED), `${name}: missing placeholder in ${once}`);
    if (expected !== undefined) {
      assert.equal(once, expected, name);
    }
    assert.equal(scrubSecrets(once), once, `${name}: scrubSecrets must be idempotent`);
    assert.equal(containsCredential(input), true, `${name}: containsCredential should be true`);
  }
});

test("ordinary prose and symbolic code are left unchanged", () => {
  const ordinaryProse = [
    "Basic authentication is discouraged.",
    "Basic Authentication overview",
    "This is a basic configuration of the token bucket.",
    "Basic TypeScript tips",
    "Basic XMLHttpRequest usage",
    "Basic HTTPS",
    "Basic HTTP auth with OAuth",
    "Basic JavaScript",
    "Basic Zm9v",
    "Basic abcd efgh",
    "Missing bearer or basic authentication",
    "Send a bearer token in the header.",
    "Bearer authentication is required for this route.",
    "The `token` variable is never cleared on logout.",
    "const token = readToken();",
    "Consider renaming apiKey to credential for clarity.",
    "This calls process.env.GITHUB_TOKEN without checking it is set.",
    "secret = null;",
    "The token: a short explanation without quotes.",
    'Use the word "token" sparingly in prose.',
    "https://api.example.com?email=alice@example.com",
    "https://api.example.com#mailto:alice@example.com",
  ];

  for (const line of ordinaryProse) {
    assert.equal(scrubSecrets(line), line, `scrubSecrets altered prose: ${line}`);
    assert.equal(containsCredential(line), false, `containsCredential flagged prose: ${line}`);
    assert.equal(scrubCodeSecrets(line), line, `scrubCodeSecrets altered prose: ${line}`);
    assert.equal(containsCredential(line, CODE_REDACTION_POLICY), false, `containsCredential(code) flagged prose: ${line}`);
  }

  // Symbolic code syntax is explicitly preserved by `scrubCodeSecrets` / `CODE_REDACTION_POLICY`,
  // while the safe default `scrubSecrets` redacts literal-looking values like `password: swordfish`.
  const symbolicCode = [
    "const authToken = readToken();",
    "const apiKey = process.env.API_KEY;",
    "apiKey: string",
    "password: string",
    "authorization: string",
    "password: userInput,",
  ];

  for (const line of symbolicCode) {
    assert.equal(scrubCodeSecrets(line), line, `scrubCodeSecrets altered code: ${line}`);
    assert.equal(containsCredential(line, CODE_REDACTION_POLICY), false, `containsCredential(code) flagged code: ${line}`);
  }

  assert.equal(scrubSecrets("connect failed with password: swordfish"), "connect failed with password: [redacted]");
  assert.equal(containsCredential("connect failed with password: swordfish"), true);
  assert.equal(
    scrubCodeSecrets("password: correcthorsebatterystaple.prod"),
    "password: [redacted]",
  );
});

test("streaming redactor holds back split credentials, scans finalized lines once, and leaves prose unchanged", () => {
  // Split every credential family across chunk boundaries in inline mode and assert exact
  // intermediate snapshots so no partial secret prefix can slip through.
  const secretStreams: ReadonlyArray<[name: string, steps: ReadonlyArray<readonly [chunk: string, expectedMid: string]>, forbidden: string]> = [
    [
      "Basic split mid-payload",
      [
        ["Header: Basic dXNl", "Header: Basic "],
        ["cjpwYXNz", "Header: Basic "],
        ["d29yZDEyMw== done", "Header: Basic [redacted] "],
      ],
      "dXNlcjpwYXNzd29yZDEyMw==",
    ],
    [
      "Bearer split mid-token",
      [
        ["Authorization: Bea", "Authorization: "],
        ["rer opaque-secr", "Authorization: [redacted] "],
        ["et-token-999 ok", "Authorization: Bearer [redacted] "],
      ],
      "opaque-secret-token-999",
    ],
    [
      "Quoted token split",
      [
        ['{"authToken": "syn', '{"authToken": '],
        ['thetic-sec', '{"authToken": '],
        ['ret"} end', '{"authToken": [redacted]} '],
      ],
      "synthetic-secret",
    ],
    [
      "Unclosed quoted credential with space",
      [
        ['password="alpha ', "password=[redacted]"],
        ["beta", "password=[redacted]"],
      ],
      "alpha",
    ],
    [
      "password= split",
      [
        ["cfg pass", "cfg "],
        ["word=hun", "cfg "],
        ["ter2 ok", "cfg password=[redacted] "],
      ],
      "hunter2",
    ],
    [
      "URL creds split",
      [
        ["db postgres://ad", "db "],
        ["min:secretpw@db.in", "db "],
        ["ternal:5432/app ok", "db postgres://[redacted]@db.internal:5432/app "],
      ],
      "secretpw",
    ],
    [
      "Known prefix split",
      [
        ["key sk-an", "key "],
        ["t-api03-AbCdEf0123456789-XyZ ok", "key [redacted] "],
      ],
      "sk-ant-api03-AbCdEf0123456789-XyZ",
    ],
    [
      "Secretlint token split",
      [
        [`stripe ${STRIPE_LIVE.slice(0, 12)}`, "stripe "],
        [`${STRIPE_LIVE.slice(12)} ok`, "stripe [redacted] "],
      ],
      STRIPE_LIVE,
    ],
    [
      "Multiline PEM split",
      [
        ["before\n-----BEGIN RSA ", "before\n-----BEGIN RSA "],
        [
          "PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJ\n",
          "before\n-----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----",
        ],
        [
          "-----END RSA PRIVATE KEY-----\nafter",
          "before\n-----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----\n",
        ],
      ],
      "MIIEowIBAAKCAQEA0Z3VS5JJ",
    ],
  ];

  for (const [name, steps, forbidden] of secretStreams) {
    const stream = createStreamingRedactor();
    for (const [chunk, expectedMid] of steps) {
      stream.push(chunk);
      const mid = stream.snapshot(false);
      assert.equal(mid, expectedMid, `${name}: unexpected mid-stream snapshot`);
      assert.ok(!mid.includes(forbidden), `${name}: leaked mid-stream in ${JSON.stringify(mid)}`);
    }
    const final = stream.snapshot(true);
    assert.ok(!final.includes(forbidden), `${name}: leaked in final ${JSON.stringify(final)}`);
    assert.ok(final.includes(REDACTED), `${name}: missing redaction marker in ${JSON.stringify(final)}`);
  }

  // Incremental line-split behavior: each finalized line is scanned once, never re-scanned on later deltas.
  const incremental = createStreamingRedactor();
  for (let i = 0; i < 20; i++) {
    incremental.push(`ordinary line ${i} part 1 `);
    incremental.push(`part 2\n`);
    assert.equal(incremental.finalizedLineScans, i + 1, "each completed line is scanned exactly once");
  }
  incremental.push("Basic dXNlcjpwYXNz");
  assert.ok(!incremental.snapshot(false).includes("dXNlcjpwYXNz"), "partial Basic line does not leak payload");
  assert.ok(incremental.snapshot(true).endsWith("\nBasic [redacted]"));
  assert.equal(incremental.finalizedLineScans, 20, "snapshot calls do not re-scan finalized lines");

  // Ordinary prose streamed chunk-by-chunk comes out intact.
  const proseStream = createStreamingRedactor();
  const prose = "Basic authentication is discouraged.\nconst token = readToken();\nMissing bearer or basic authentication";
  for (let i = 0; i < prose.length; i += 7) {
    proseStream.push(prose.slice(i, i + 7));
    proseStream.snapshot(false);
  }
  assert.equal(proseStream.snapshot(true), prose);

  // A complete single-line PEM block collapses in place without locking the stream in private-key
  // mode, preserving trailing text on the same line and all subsequent lines.
  const singleLinePem = createStreamingRedactor();
  singleLinePem.push("key: -----BEGIN RSA PRIVATE KEY----- MIIEsecret -----END RSA PRIVATE KEY----- ok\n");
  singleLinePem.push("next line survives\n");
  assert.equal(
    singleLinePem.snapshot(true),
    "key: -----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY----- ok\nnext line survives\n",
  );

  // A complete single-line PEM block followed by an unclosed PEM header on the same line keeps
  // the text between them and enters private-key mode only for the trailing unclosed block.
  const mixedPem = createStreamingRedactor();
  mixedPem.push(
    "a -----BEGIN RSA PRIVATE KEY----- s1 -----END RSA PRIVATE KEY----- mid -----BEGIN EC PRIVATE KEY----- s2\n",
  );
  mixedPem.push("hidden body\n");
  mixedPem.push("-----END EC PRIVATE KEY-----\n");
  mixedPem.push("after end");
  assert.equal(
    mixedPem.snapshot(true),
    "a -----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY----- mid -----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----\nafter end",
  );

  // An END marker followed immediately by another BEGIN header on the same line re-enters
  // private-key mode so the second key's body lines are dropped too.
  const backToBackPem = createStreamingRedactor();
  backToBackPem.push("-----BEGIN RSA PRIVATE KEY-----\n");
  backToBackPem.push("FIRSTBODY\n");
  backToBackPem.push("-----END RSA PRIVATE KEY----- -----BEGIN EC PRIVATE KEY-----\n");
  backToBackPem.push("SECONDBODY\n");
  backToBackPem.push("-----END EC PRIVATE KEY-----\n");
  backToBackPem.push("tail");
  const backToBackFinal = backToBackPem.snapshot(true);
  assert.ok(!backToBackFinal.includes("FIRSTBODY"));
  assert.ok(!backToBackFinal.includes("SECONDBODY"));
  assert.equal(
    backToBackFinal,
    "-----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----\n -----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----\ntail",
  );
});

test("all harness and provider call sites use the shared redaction module", () => {
  const samples: ReadonlyArray<[name: string, input: string, forbidden: string]> = [
    ["Basic", "proxy rejected Basic dXNlcjpwYXNzd29yZDEyMw== on upstream", "dXNlcjpwYXNzd29yZDEyMw=="],
    ["Bearer", "401 Authorization: Bearer opaque-fixture-token-77", "opaque-fixture-token-77"],
    ["Bearer colon", "401 Authorization: Bearer abc:secretpart", "secretpart"],
    ["Quoted authToken", 'body {"authToken":"secret-auth-val"} rejected', "secret-auth-val"],
    ["Quoted numeric api_key", 'body {"api_key": 12345678} rejected', "12345678"],
    ["password=", "connect failed with password=hunter2", "hunter2"],
    ["spaced password:", "connect failed with password: hunter2", "hunter2"],
    ["alpha password:", "connect failed with password: swordfish", "swordfish"],
    ["client_secret letters:", "rejected client_secret: AbCdEfGhIjKl", "AbCdEfGhIjKl"],
    ["Google OAuth2 access_token:", "rejected access_token: ya29.a0AfH6SMB", "ya29.a0AfH6SMB"],
    ["Authorization opaque letters:", "rejected Authorization: opaqueletters", "opaqueletters"],
    ["Password =", "connect failed with Password = hunter2", "hunter2"],
    ["spaced api_key:", "connect failed with api_key: abc123def", "abc123def"],
    ["URL credentials", "connect https://alice:secret99@api.example.com/v1 failed", "secret99"],
    ["URL empty user", "connect redis://:hunter2@cache.internal failed", "hunter2"],
    ["URL userinfo token", "connect https://opaquetoken@api.example.com/v1 failed", "opaquetoken"],
    ["Known prefix", `rejected key ${ANTHROPIC_KEY}`, ANTHROPIC_KEY],
    ["Secretlint Stripe", `rejected key ${STRIPE_LIVE}`, STRIPE_LIVE],
    ["Secretlint Bedrock", `rejected key ${BEDROCK_ABSK}`, BEDROCK_ABSK],
  ];

  for (const [name, input, forbidden] of samples) {
    assert.ok(!scrubSecrets(input).includes(forbidden), `Default scrubSecrets ${name}`);

    const factory = factoryProse(input, "live-factory-key");
    assert.equal(factory, "[Factory output redacted]", `Factory ${name}`);

    const pi = redactPi(input);
    assert.ok(!pi.includes(forbidden), `Pi ${name}: ${pi}`);
    assert.ok(pi.includes(REDACTED), `Pi ${name}: ${pi}`);

    const gemini = redactGeminiDetail(input);
    assert.ok(!gemini.includes(forbidden), `Gemini ${name}: ${gemini}`);
    assert.ok(gemini.includes(REDACTED), `Gemini ${name}: ${gemini}`);

    const claude = boundedAuthDetail(input);
    assert.ok(!claude.includes(forbidden), `Claude ${name}: ${claude}`);
    assert.ok(claude.includes(REDACTED), `Claude ${name}: ${claude}`);

    const provider = new ProviderFailure(input).message;
    assert.ok(!provider.includes(forbidden), `ProviderFailure ${name}: ${provider}`);
    assert.ok(provider.includes(REDACTED), `ProviderFailure ${name}: ${provider}`);
  }

  // FactoryEvidence suppresses an entire streamed turn if a private key header appears in any delta.
  const evidence = new FactoryEvidence("s-pem", "live-factory-key", () => false);
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "safe opening line\n" });
  assert.equal(evidence.project("t1")?.text, "safe opening line\n");
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret" });
  assert.equal(evidence.project("t1")?.text, "[Factory output redacted]");
  assert.equal(evidence.project("t1", true)?.text, "[Factory output redacted]");

  // Factory streaming monotonicity: a line masked while partial is never revealed once final,
  // and exact intermediate snapshots never expose a partial secret prefix.
  const factoryStreamCases: ReadonlyArray<readonly [string, string, string, string, string]> = [
    ["spaced password:", "password: hun", "ter2", "[Factory output redacted]", "hunter2"],
    ["Password =", "Password = hun", "ter2", "[Factory output redacted]", "hunter2"],
    ["spaced api_key:", "api_key: abc", "123def", "[Factory output redacted]", "abc123def"],
    ["space-separated API key:", "Your API key: ab", "c123", "[Factory output redacted]", "abc123"],
    ["space-separated refresh token =", "refresh token = x", "yz", "[Factory output redacted]", "xyz"],
    ["space-separated access token:", "access token: s3", "cr3t", "[Factory output redacted]", "s3cr3t"],
    ["quoted numeric api_key", '"api_key": 1234', "5678", "[Factory output redacted]", "12345678"],
    ["redis empty-user URL", "redis://:hun", "ter2@host", "", "hunter2"],
    ["https userinfo token URL", "https://opaque", "token@host", "", "opaquetoken"],
    ["Bearer with colon", "Bearer abc:sec", "retpart", "[Factory output redacted]", "secretpart"],
  ];
  for (const [label, partialDelta, finalDelta, expectedMid, forbidden] of factoryStreamCases) {
    const streamEvidence = new FactoryEvidence(`s-${label}`, "live-factory-key", () => false);
    streamEvidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: partialDelta });
    const mid = streamEvidence.project("t1", false)?.text ?? "";
    assert.equal(mid, expectedMid, `Factory partial ${label}`);
    assert.ok(!mid.includes(forbidden), `Factory partial ${label}: ${mid}`);
    streamEvidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: finalDelta });
    const settled = streamEvidence.project("t1", true)?.text ?? "";
    assert.equal(settled, "[Factory output redacted]", `Factory final ${label}: ${settled}`);
  }
});

test("FactoryEvidence masks streamed deltas echoing the live key or its 8-char prefix", () => {
  const liveKey = "fk-live-9876543210-secret-tail";
  const prefix = liveKey.slice(0, 8);
  const evidence = new FactoryEvidence("s-key-echo", liveKey, () => false);

  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "safe opening\n" });
  assert.equal(evidence.project("t1", false)?.text, "safe opening\n");

  // Full key split across deltas must never leak mid-stream or once finalized.
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "leaked fk-li" });
  const midKey = evidence.project("t1", false)?.text ?? "";
  assert.equal(midKey, "safe opening\nleaked ");
  assert.ok(!midKey.includes("fk-li"));

  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "ve-9876543210-secret-tail\n" });
  assert.equal(evidence.project("t1", false)?.text, "safe opening\n[Factory output redacted]\n");

  // Echoing only the 8-character prefix also masks the whole line.
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: `partial ${prefix}truncated\n` });
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "safe closing" });
  const final = evidence.project("t1", true)?.text ?? "";
  assert.equal(final, "safe opening\n[Factory output redacted]\n[Factory output redacted]\nsafe closing");
  assert.ok(!final.includes(prefix));

  // Direct factoryProse check for full key, 8-char prefix, short keys (<= 8 chars), and space-separated key names.
  assert.equal(factoryProse(`echo ${liveKey}`, liveKey), "[Factory output redacted]");
  assert.equal(factoryProse(`echo ${prefix}cut`, liveKey), "[Factory output redacted]");
  assert.equal(factoryProse("echo shortkey", "shortkey"), "[Factory output redacted]");
  assert.equal(factoryProse("echo short", "shortkey"), "echo short");
  assert.equal(factoryProse("Your API key: abc123", liveKey), "[Factory output redacted]");
  assert.equal(factoryProse("refresh token = xyz", liveKey), "[Factory output redacted]");
  assert.equal(factoryProse("access token: s3cr3t", liveKey), "[Factory output redacted]");
});

test("FactoryEvidence strips control and bidi characters across delta splits while keeping tabs and newlines", () => {
  const liveKey = "fk-live-9876543210-secret-tail";
  const evidence = new FactoryEvidence("s-ctrl", liveKey, () => false);

  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "ok\t\x00hel\u202elo" });
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "\x07\x1b\x7f\x9b\u202a\u2066 world\u2069\n" });
  assert.equal(evidence.project("t1", false)?.text, "ok\thello world\n");

  // Control and bidi bytes injected inside a split key prefix are stripped before matching.
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "bad fk-\u202elive" });
  evidence.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "\x07-9876\n" });
  assert.equal(evidence.project("t1", true)?.text, "ok\thello world\n[Factory output redacted]\n");
});

test("FactoryEvidence holds back trailing partial words mid-stream and clips cleanly at MAX_BLOCK_CHARS", () => {
  // Trailing partial word holdback across multiple deltas until whitespace or completion.
  const partial = new FactoryEvidence("s-holdback", "unused-key-value", () => false);
  partial.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "Hello wor" });
  assert.equal(partial.project("t1", false)?.text, "Hello ");
  partial.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "ld" });
  assert.equal(partial.project("t1", false)?.text, "Hello ");
  partial.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: " next" });
  assert.equal(partial.project("t1", false)?.text, "Hello world ");
  assert.equal(partial.project("t1", true)?.text, "Hello world next");

  // Exact MAX_BLOCK_CHARS (4096) fill: not clipped, holds last word only while incomplete,
  // and releases the full 4096 chars once final; a later overflow delta marks it clipped.
  const exact = new FactoryEvidence("s-exact", "unused-key-value", () => false);
  const head = "a ".repeat(2045); // 4090 chars, ends with space
  exact.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: head });
  exact.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "tail12" }); // 4096 total
  const exactLive = exact.project("t1", false)?.text ?? "";
  assert.equal(exactLive, head);
  assert.ok(!exactLive.includes("tail12"));
  assert.ok(!exactLive.includes("[Factory output truncated]"));

  const exactFinal = exact.project("t1", true)?.text ?? "";
  assert.equal(exactFinal, `${head}tail12`);
  assert.equal(exactFinal.length, 4096);
  assert.ok(!exactFinal.includes("[Factory output truncated]"));

  // Overflowing past 4096 sets clipped=true, appends truncation notice, and holds back the last word even on final=true.
  exact.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: "extra" });
  const afterOverflowLive = exact.project("t1", false)?.text ?? "";
  assert.equal(afterOverflowLive, `${head}\n[Factory output truncated]`);
  const afterOverflowFinal = exact.project("t1", true)?.text ?? "";
  assert.equal(afterOverflowFinal, `${head}\n[Factory output truncated]`);
  assert.ok(!afterOverflowFinal.includes("tail12"));
  assert.ok(!afterOverflowFinal.includes("extra"));

  // Overflow within a single delta cuts at 4096 and holds back the clipped trailing word on both live and final snapshots.
  const overflow = new FactoryEvidence("s-overflow", "unused-key-value", () => false);
  const prefix = "ok ";
  const body = `${"b ".repeat(2040)}`; // 4080 chars
  overflow.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: prefix });
  overflow.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: `${body}clippedword_beyond_limit` });
  const overflowLive = overflow.project("t2", false)?.text ?? "";
  const overflowFinal = overflow.project("t2", true)?.text ?? "";
  assert.equal(overflowLive, `${prefix}${body}\n[Factory output truncated]`);
  assert.equal(overflowFinal, `${prefix}${body}\n[Factory output truncated]`);
  assert.ok(!overflowFinal.includes("clippedword"));

  // Further deltas after clipping are ignored.
  overflow.observe({ type: "assistant_text_delta", messageId: "m1", blockIndex: 0, textDelta: " never-added" });
  assert.equal(overflow.project("t2", true)?.text, `${prefix}${body}\n[Factory output truncated]`);
});
