import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  estimateTokens,
  prunePromptTokens,
  compressContext,
  queryJevCompressor,
} from "./index.mjs";

console.log("================================================================================");
console.log("🔥 DEEP ADVERSARIAL CHALLENGE HARNESS");
console.log("================================================================================");

const findings = [];

function check(id, title, fn) {
  try {
    const res = fn();
    console.log(`[PASS] ${id}: ${title}`);
    return { id, title, pass: true, res };
  } catch (err) {
    console.log(`[FAIL/CHALLENGE] ${id}: ${title} -> ${err.message}`);
    findings.push({ id, title, error: err.message, stack: err.stack });
    return { id, title, pass: false, error: err.message };
  }
}

// ------------------------------------------------------------------------------
// Challenge 1: Raw sentinel string collision
// ------------------------------------------------------------------------------
check("CH-1", "Raw __CODE_BLOCK_0__ in text outside code blocks", () => {
  const input = "Here is mention of __CODE_BLOCK_0__ in text.\n```javascript\nconst realCode = 123;\n```";
  const res = prunePromptTokens(input);
  console.log("   Output CH-1:\n" + res.prompt);
  // If the raw text __CODE_BLOCK_0__ got replaced by the code block, it's corrupted!
  const codeOccurrences = (res.prompt.match(/const realCode = 123;/g) || []).length;
  assert.equal(codeOccurrences, 1, `Code block should appear exactly once, but appeared ${codeOccurrences} times!`);
  assert.ok(res.prompt.includes("mention of __CODE_BLOCK_0__ in text"), "Original text must be preserved without replacement");
});

// ------------------------------------------------------------------------------
// Challenge 2: Quadruple backtick markdown blocks enclosing triple backticks
// ------------------------------------------------------------------------------
check("CH-2", "Quadruple backtick markdown enclosing triple backticks", () => {
  const innerCode = '```javascript\nconsole.log("inner");\n```';
  const outerBlock = '````markdown\n' + innerCode + '\n````';
  const prompt = `Markdown documentation:\n${outerBlock}\nEnd of docs.`;
  const res = prunePromptTokens(prompt);
  console.log("   Output CH-2:\n" + res.prompt);
  assert.ok(res.prompt.includes(innerCode), "Inner triple backtick code block must be intact");
});

// ------------------------------------------------------------------------------
// Challenge 3: Python traceback line-by-line collapsing behavior
// ------------------------------------------------------------------------------
check("CH-3", "Python traceback multi-frame collapsing", () => {
  const traceback = [
    "Traceback (most recent call last):",
    '  File "/usr/lib/python3.10/site-packages/urllib3/response.py", line 123, in read',
    "    data = self._fp.read()",
    '  File "/usr/lib/python3.10/site-packages/urllib3/response.py", line 456, in _error_catcher',
    "    yield",
    '  File "/usr/lib/python3.10/site-packages/requests/models.py", line 789, in generate',
    "    for chunk in self.raw.stream():",
    '  File "my_app/main.py", line 42, in fetch_data',
    "    return requests.get(url)",
    "ConnectionError: Max retries exceeded",
  ].join("\n");

  const res = prunePromptTokens(traceback);
  console.log("   Output CH-3:\n" + res.prompt);
  // Check if each frame was collapsed individually leaving orphaned code lines or collapsed together
  const markers = (res.prompt.match(/internal runtime stack frames collapsed/g) || []).length;
  console.log(`   Internal collapse markers found: ${markers}`);
  // In a clean collapse, 3 site-packages frames should not leave 3 separate 1-frame collapse markers!
  assert.ok(markers <= 1, `Expected at most 1 consolidated collapse marker, but found ${markers}!`);
});

// ------------------------------------------------------------------------------
// Challenge 4: HTML comment stripping with WARNING / keyword later in document
// ------------------------------------------------------------------------------
check("CH-4", "Non-directive comment stripping when document contains WARNING keyword", () => {
  const prompt = [
    "<!-- this is a non-directive comment that should be stripped -->",
    "Please update the database configuration.",
    "WARNING: Make sure to backup the data before migration.",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  console.log("   Output CH-4:\n" + res.prompt);
  assert.ok(
    !res.prompt.includes("this is a non-directive comment"),
    "Non-directive comment should have been stripped even when document later contains WARNING"
  );
});

// ------------------------------------------------------------------------------
// Challenge 5: Numbered / sequential user instructions false positive collapsing
// ------------------------------------------------------------------------------
check("CH-5", "User sequential instructions false positive collapsing", () => {
  const prompt = [
    "Please follow these deployment steps in order:",
    "Execute task: step 1",
    "Execute task: step 2",
    "Execute task: step 3",
    "Execute task: step 4",
    "Execute task: step 5",
    "Notify the team when finished.",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  console.log("   Output CH-5:\n" + res.prompt);
  assert.ok(res.prompt.includes("Execute task: step 3"), "Step 3 must NOT be pruned");
  assert.ok(res.prompt.includes("Execute task: step 4"), "Step 4 must NOT be pruned");
});

// ------------------------------------------------------------------------------
// Challenge 6: Realistic developer prompt token reduction (Target 25-60%)
// ------------------------------------------------------------------------------
check("CH-6", "Realistic full developer prompt reduction (code + error dump + question)", () => {
  const userCode = [
    "```typescript",
    "export async function processQueue(items: QueueItem[]) {",
    "  for (const item of items) {",
    "    const res = await fetch(`https://api.example.com/v1/jobs/${item.id}`, {",
    "      headers: { Authorization: `Bearer ${process.env.API_KEY}` }",
    "    });",
    "    if (!res.ok) throw new Error(`Job ${item.id} failed with status ${res.status}`);",
    "  }",
    "}",
    "```",
  ].join("\n");

  const stackFrames = [];
  for (let i = 0; i < 25; i++) {
    stackFrames.push(`    at internalHandler${i} (node:internal/modules/cjs/loader.js:${100 + i}:14)`);
  }

  const prompt = [
    "I am working on the queue processor shown below:",
    userCode,
    "When I run the service in production, I get this crash:",
    "Error: Job job-9981 failed with status 503",
    "    at processQueue (C:\\project\\src\\queue.ts:6:23)",
    ...stackFrames,
    "    at Object.run (C:\\project\\src\\index.ts:18:9)",
    "Can you help me add retry with exponential backoff to handle 503 errors gracefully?",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  const reductionPct = Math.round(res.compressionRatio * 100);
  console.log(`   Realistic prompt: rawTokens=${res.rawTokens}, compressedTokens=${res.compressedTokens}, saved=${res.tokensSaved} (${reductionPct}%)`);
  assert.ok(reductionPct >= 25 && reductionPct <= 65, `Realistic prompt reduction should be 25-65%, got ${reductionPct}%`);
  assert.ok(res.prompt.includes(userCode), "User code block must be 100% preserved");
  assert.ok(res.prompt.includes("Error: Job job-9981 failed with status 503"), "Error message preserved");
  assert.ok(res.prompt.includes("Can you help me add retry with exponential backoff"), "User question preserved");
});

// ------------------------------------------------------------------------------
// Challenge 7: Inline code backtick combinations
// ------------------------------------------------------------------------------
check("CH-7", "Inline code with double backticks", () => {
  const prompt = "Use `` `foo` `` in markdown when you need backticks inside inline code.";
  const res = prunePromptTokens(prompt);
  console.log("   Output CH-7:\n" + res.prompt);
  assert.ok(res.prompt.includes("`foo`"), "Inline code with nested backticks preserved");
});

console.log("\n================================================================================");
console.log(`SUMMARY: ${findings.length} CHALLENGES / VULNERABILITIES IDENTIFIED`);
for (const f of findings) {
  console.log(`- [${f.id}] ${f.title}: ${f.error}`);
}
console.log("================================================================================");
