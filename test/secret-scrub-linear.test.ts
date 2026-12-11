import test from "node:test";
import assert from "node:assert/strict";
import { SECRET_TOKEN_SHAPES, holdsSecretShape } from "../src/shared/secret-shapes.ts";
import { redactPrivateKeyBlocks, scrubSecrets, URL_CREDENTIAL } from "../src/server/util/scrub-secrets.ts";

// The two rules as they were before their lookbehinds. They match the same text, but retry
// every start inside one run of token characters, which is quadratic on a long run.
const REFERENCE_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const REFERENCE_URL = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
// The private key rule as a lazy regex: it rescanned to the end from every unclosed header.
const REFERENCE_PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const PEM_MARKER = "-----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----";
const jwt = new RegExp(SECRET_TOKEN_SHAPES.find(shape => shape.source.includes("eyJ"))!.source, "g");
const url = URL_CREDENTIAL;

/** Deterministic pseudo-random strings built from the pieces each rule cares about. */
function* corpus(pieces: string[], count: number) {
  let seed = 0x2156;
  const next = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let i = 0; i < count; i++) {
    let text = "";
    const length = 1 + Math.floor(next() * 24);
    for (let j = 0; j < length; j++) text += pieces[Math.floor(next() * pieces.length)];
    yield text;
  }
}

test("the linear JWT shape replaces exactly what the original shape replaced", () => {
  const pieces = ["eyJ", "eyJ-", "-", "_", ".", "a", "Z", "0", "abcdefgh", "x", " ", "/", "J", "e"];
  for (const text of corpus(pieces, 20_000))
    assert.equal(text.replace(jwt, "[R]"), text.replace(REFERENCE_JWT, "[R]"), JSON.stringify(text));
});

test("the linear URL credential rule replaces exactly what the original rule replaced", () => {
  const pieces = ["a", "b.", "-", "+", "1", "://", ":", "@", "u", "pw", " ", "/", ".", "H", "s:"];
  for (const text of corpus(pieces, 20_000))
    assert.equal(text.replace(url, "$1[R]@"), text.replace(REFERENCE_URL, "$1[R]@"), JSON.stringify(text));
  assert.equal(scrubSecrets("see https://user:hunter22@example.test/x"), "see https://[redacted]@example.test/x");
  assert.equal(scrubSecrets("-git+ssh://user:hunter22@example.test"), "-git+ssh://[redacted]@example.test");
});

test("private key blocks are redacted exactly as the lazy whole-block regex redacted them", () => {
  const pieces = ["-----BEGIN ", "-----END ", "PRIVATE KEY-----", "RSA ", "EC ", "-----", "PRIVATE ", "KEY", "x", "\n", " ", "A", "-"];
  for (const text of corpus(pieces, 20_000))
    assert.equal(redactPrivateKeyBlocks(text), text.replace(REFERENCE_PEM, PEM_MARKER), JSON.stringify(text));
});

// A 64 KB run of `eyJ-` took over two seconds and a 1 MiB one minutes; a megabyte of unclosed
// private key headers grew the same way. Each blocked the repository MCP's event loop before
// its query timer could fire.
test("scrubbing a megabyte of near-miss token text stays linear", () => {
  const megabyte = 1 << 20;
  const header = "-----BEGIN RSA PRIVATE KEY-----\n";
  const block = `${header}x\n-----END RSA PRIVATE KEY-----\n`;
  for (const text of ["eyJ-".repeat(megabyte / 4), "a.".repeat(megabyte / 2),
    header.repeat(megabyte / header.length), block + header.repeat(megabyte / header.length)]) {
    const started = performance.now();
    assert.equal(scrubSecrets(text), text.startsWith(block) ? PEM_MARKER + "\n" + text.slice(block.length) : text);
    if (!text.startsWith("-----")) assert.equal(holdsSecretShape(text), false);
    assert.ok(performance.now() - started < 1_000, `${text.slice(0, 4)} took ${performance.now() - started} ms`);
  }
  const token = `eyJ-eyJ-eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl`;
  assert.equal(scrubSecrets(`x ${token} y`), "x [redacted] y");
  assert.equal(holdsSecretShape(token), true);
});
