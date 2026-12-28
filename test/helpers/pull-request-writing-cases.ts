// Both test layers use the original file contents and preview expectations.
// The browser cases represent the distinct editor interactions through import and save.
interface WritingCase {
  kind: string;
  body: string;
  headings: string[];
  ruleCount: number;
  listItems: string[];
  blockquote?: string;
  code?: string;
  paragraph?: string;
  bold?: string;
  browser?: true;
}

export const leadingRuleWritingCases: readonly WritingCase[] = [
  { kind: "sections", browser: true, body: "---\n\n## Impact\n\n---\n\n## Verification\n", headings: ["Impact", "Verification"], ruleCount: 2, listItems: [] },
  { kind: "a thematic break after an ATX heading", body: "---\n\n## Impact\n\n***\n\nDescribe the change.\n",
    headings: ["Impact"], ruleCount: 2, listItems: [], paragraph: "Describe the change." },
  { kind: "a dash list", body: "---\n\n## Impact\n\n- Describe the change\n", headings: ["Impact"], ruleCount: 1, listItems: ["Describe the change"] },
  { kind: "an asterisk list", body: "---\n\n## Impact\n\n* Describe the change: include context\n", headings: ["Impact"], ruleCount: 1,
    listItems: ["Describe the change: include context"] },
  { kind: "an asterisk list with a later rule", body: "---\n\n## Impact\n\n* Describe the change.\n\n---\n\nVerify it.\n",
    headings: ["Impact"], ruleCount: 2, listItems: ["Describe the change."], paragraph: "Verify it." },
  { kind: "a plus list with a later rule", body: "---\n\n## Impact\n\n+ Describe the change: include context.\n\n---\n\nVerify it.\n",
    headings: ["Impact"], ruleCount: 2, listItems: ["Describe the change: include context."], paragraph: "Verify it." },
  { kind: "an ordered list with a later rule", body: "---\n\n## Impact\n\n1. Describe the change: include context.\n\n---\n\nVerify it.\n",
    headings: ["Impact"], ruleCount: 2, listItems: ["Describe the change: include context."], paragraph: "Verify it." },
  { kind: "a Setext heading", body: "---\n\nImpact\n======\n\nDescribe the change.\n", headings: ["Impact"], ruleCount: 1, listItems: [] },
  { kind: "a formatted Setext heading", browser: true, body: "---\n\n**Impact**\n---\n\nDescribe the change.\n",
    headings: ["Impact"], ruleCount: 1, listItems: [], bold: "Impact", paragraph: "Describe the change." },
  { kind: "a standalone list", body: "---\n\n- Describe the change.\n", headings: [], ruleCount: 1, listItems: ["Describe the change."] },
  { kind: "a blockquote", body: "---\n\n> Describe the change.\n", headings: [], ruleCount: 1, listItems: [], blockquote: "Describe the change." },
  { kind: "a fenced code block", body: "---\n\n```text\nDescribe the change.\n```\n", headings: [], ruleCount: 1, listItems: [], code: "Describe the change." },
  { kind: "prose and a fenced delimiter", body: "---\n\nDescribe the change.\n\n```yaml\ncontext: fork\n---\n```\n\nVerify it.\n",
    headings: [], ruleCount: 1, listItems: [], code: "context: fork\n---", paragraph: "Verify it." },
  { kind: "formatted prose and a fenced delimiter", body: "---\n\n**Describe the change.**\n\n```yaml\ncontext: fork\n---\n```\n\nVerify it.\n",
    headings: [], ruleCount: 1, listItems: [], bold: "Describe the change.", code: "context: fork\n---", paragraph: "Verify it." },
  { kind: "a list and a fenced delimiter", body: "---\n\n- Describe the change.\n\n```yaml\ncontext: fork\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Describe the change."], code: "context: fork\n---" },
  { kind: "a list and blockquote before a fenced delimiter", browser: true, body: "---\n\n- Describe the change.\n\n> Verify it.\n\n```yaml\ncontext: fork\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Describe the change."], blockquote: "Verify it.", code: "context: fork\n---" },
  { kind: "prose and a list before a fenced delimiter", body: "---\n\nDescribe the change.\n\n- Verification: run the tests.\n\n```yaml\nexample: value\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Verification: run the tests."], paragraph: "Describe the change.", code: "example: value\n---" },
  { kind: "a colon paragraph and list before a fenced delimiter", body: "---\n\nVerification: run the tests.\n\n- Record the result.\n\n```yaml\nexample: value\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Record the result."], paragraph: "Verification: run the tests.", code: "example: value\n---" },
  { kind: "a colon paragraph and list before a fence without a delimiter", body: "---\n\nVerification: run the tests.\n\n- Record the result.\n\n```yaml\nexample: value\n```\n",
    headings: [], ruleCount: 1, listItems: ["Record the result."], paragraph: "Verification: run the tests.", code: "example: value" },
  { kind: "an ordinary paragraph", body: "---\n\nDescribe the change.\n", headings: [], ruleCount: 1, listItems: [], paragraph: "Describe the change." },
  { kind: "a bold paragraph", body: "---\n\n**Describe the change.**\n", headings: [], ruleCount: 1, listItems: [], bold: "Describe the change." },
  { kind: "an ATX heading followed by a bold paragraph", body: "---\n\n## Impact\n\n**Describe the change.**\n",
    headings: ["Impact"], ruleCount: 1, listItems: [], bold: "Describe the change." },
  { kind: "bold Markdown with a later rule", browser: true, body: "---\n\n**Describe the change.**\n\n---\n\nVerify it.\n",
    headings: [], ruleCount: 2, listItems: [], bold: "Describe the change.", paragraph: "Verify it." },
  { kind: "an indented code block", browser: true, body: "---\n\n    Describe the change.\n", headings: [], ruleCount: 1, listItems: [], code: "Describe the change." },
  { kind: "a second horizontal rule", body: "---\n\n---\n\nDescribe the change.\n", headings: [], ruleCount: 2, listItems: [], paragraph: "Describe the change." },
];
