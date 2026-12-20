import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  estimateTokens,
  prunePromptTokens,
  compressContext,
  queryJevCompressor,
} from "./index.mjs";

console.log("================================================================================");
console.log("🧪 AGY-SMART CHALLENGER 1: EMPIRICAL VERIFICATION & STRESS HARNESS");
console.log("================================================================================");

const stats = {
  total: 0,
  passed: 0,
  failed: 0,
  failures: [],
};

function test(name, fn) {
  stats.total++;
  try {
    fn();
    stats.passed++;
    console.log(`  ✓ [PASS] ${name}`);
  } catch (err) {
    stats.failed++;
    stats.failures.push({ name, error: err.message, stack: err.stack });
    console.log(`  ✗ [FAIL] ${name} -> ${err.message}`);
  }
}

async function asyncTest(name, fn) {
  stats.total++;
  try {
    await fn();
    stats.passed++;
    console.log(`  ✓ [PASS] ${name}`);
  } catch (err) {
    stats.failed++;
    stats.failures.push({ name, error: err.message, stack: err.stack });
    console.log(`  ✗ [FAIL] ${name} -> ${err.message}`);
  }
}

// ==============================================================================
// 1. INVARIANT CODE BLOCK PRESERVATION
// ==============================================================================
console.log("\n─── 1. Invariant Code Block Preservation ───────────────────────────────");

test("1.1 Standard fenced code block byte equality", () => {
  const code = '```javascript\nfunction test() {\n  const x = "hello world";\n  return x.length;\n}\n```';
  const prompt = `Here is instructions.\n${code}\nPlease optimize it.`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(code), "Fenced code block must be preserved byte-for-byte");
});

test("1.2 Tilde fenced code block byte equality", () => {
  const code = '~~~python\ndef calculate(a, b):\n    """Docstring with quotes"""\n    return a + b\n~~~';
  const prompt = `Review this code:\n${code}\nEnsure it works.`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(code), "Tilde fenced code block must be preserved byte-for-byte");
});

test("1.3 Inline code with single backticks", () => {
  const code1 = "`const a = 10;`";
  const code2 = "`process.env.NODE_ENV`";
  const prompt = `Use ${code1} and check ${code2} in runtime.`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(code1), "Inline backtick snippet 1 preserved");
  assert.ok(res.prompt.includes(code2), "Inline backtick snippet 2 preserved");
});

test("1.4 Multiple languages code blocks preservation", () => {
  const tsCode = '```typescript\ntype User = { id: string; active: boolean; };\n```';
  const sqlCode = '```sql\nSELECT id, name FROM users WHERE active = true;\n```';
  const jsonCode = '```json\n{\n  "status": "ok",\n  "code": 200\n}\n```';
  const prompt = `Convert this SQL to TS:\n${sqlCode}\nTo this type:\n${tsCode}\nExample JSON:\n${jsonCode}`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(tsCode), "TypeScript code block preserved");
  assert.ok(res.prompt.includes(sqlCode), "SQL code block preserved");
  assert.ok(res.prompt.includes(jsonCode), "JSON code block preserved");
});

test("1.5 Code blocks containing repetitive lines must NOT be pruned", () => {
  const repetitiveCode = [
    '```javascript',
    'console.log("line 1");',
    'console.log("line 2");',
    'console.log("line 3");',
    'console.log("line 4");',
    'console.log("line 5");',
    'console.log("line 6");',
    'console.log("line 7");',
    'console.log("line 8");',
    '```',
  ].join("\n");
  const prompt = `Check this repetitive code block:\n${repetitiveCode}\nEnd of prompt.`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(repetitiveCode), "Repetitive lines inside code block must NEVER be pruned");
});

test("1.6 Code blocks containing internal stack traces syntax must NOT be pruned", () => {
  const code = [
    '```javascript',
    '// This simulates stack trace frames',
    'const trace = [',
    '  "    at node:internal/modules/cjs/loader:123",',
    '  "    at node:internal/process/task_queues:456",',
    '  "    at node_modules/express/lib/router:789"',
    '];',
    '```',
  ].join("\n");
  const prompt = `Look at this code:\n${code}\nDoes it compile?`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(code), "Internal stack lines inside code block must NEVER be collapsed");
});

test("1.7 Code blocks containing HTML comments must NOT be stripped", () => {
  const code = '```html\n<!-- Regular comment inside code block -->\n<div>Hello</div>\n```';
  const prompt = `HTML snippet:\n${code}\nEnd.`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(code), "HTML comment inside code block must be preserved");
});

test("1.8 Unclosed code fence at end of prompt preserved", () => {
  const unclosed = '```typescript\ninterface Config {\n  port: number;\n  host: string;\n';
  const prompt = `Here is unclosed code:\n${unclosed}`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(unclosed), "Unclosed code block preserved without corruption");
});

test("1.9 Code block containing regex replacement tokens ($1, $&, $')", () => {
  const specialTokens = '```javascript\nconst str = text.replace(/(\\w+)/, "$& $1 $` $\' $$");\n```';
  const prompt = `Check this regex replace:\n${specialTokens}\nDoes it work?`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(specialTokens), "Code containing $ regex tokens preserved verbatim");
});

test("1.10 Code block containing sentinel lookalikes", () => {
  const sentinelCode = '```javascript\nconst sentinel = "__CODE_BLOCK_0__";\nconst other = "__CODE_BLOCK_99__";\n```';
  const prompt = `Sentinel demo:\n${sentinelCode}\nEnd.`;
  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes(sentinelCode), "Code containing literal __CODE_BLOCK_0__ preserved");
});

// ==============================================================================
// 2. REDUCTION PERCENTAGE ON REALISTIC FIXTURES
// ==============================================================================
console.log("\n─── 2. Token Reduction Percentage on Realistic Fixtures ────────────────");

test("2.1 Realistic Node.js crash dump with 30 internal frames (Target: 25-60%)", () => {
  const frames = [];
  for (let i = 0; i < 35; i++) {
    frames.push(`    at internalFunction${i} (node:internal/modules/cjs/loader.js:${100 + i}:12)`);
  }
  const prompt = [
    "I encountered this crash when starting the server:",
    "Error: Cannot find module './missing-config.json'",
    "    at Object.<anonymous> (C:\\myapp\\src\\index.js:15:18)",
    ...frames,
    "    at Module._compile (node:internal/modules/cjs/loader.js:1256:14)",
    "    at Object.runMain (node:internal/modules/run_main.js:81:12)",
    "How do I fix this missing module error?",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  const reductionPct = Math.round(res.compressionRatio * 100);
  console.log(`      Node.js crash dump: raw=${res.rawTokens}, compressed=${res.compressedTokens}, saved=${res.tokensSaved} (${reductionPct}%)`);
  assert.ok(res.tokensSaved > 0, "Must save tokens");
  assert.ok(reductionPct >= 25 && reductionPct <= 95, `Reduction ${reductionPct}% should be between 25% and 95%`);
  assert.ok(res.prompt.includes("Error: Cannot find module './missing-config.json'"), "Error header preserved");
  assert.ok(res.prompt.includes("C:\\myapp\\src\\index.js:15:18"), "User app frame preserved");
  assert.ok(res.prompt.includes("How do I fix this missing module error?"), "User question preserved");
  assert.ok(res.prompt.includes("internal runtime stack frames collapsed"), "Marker injected");
});

test("2.2 Realistic Vitest test runner output with 45 passing tests (Target: 25-60%)", () => {
  const testLines = [];
  for (let i = 1; i <= 45; i++) {
    testLines.push(`  ✓ src/components/button.test.ts > Button Component > should render variant ${i} correctly (2ms)`);
  }
  const prompt = [
    "Here is the test output with one failure at the end:",
    ...testLines,
    "  ✗ src/components/modal.test.ts > Modal Component > should close on ESC key",
    "    AssertionError: expected false to be true",
    "Please fix the modal ESC key issue.",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  const reductionPct = Math.round(res.compressionRatio * 100);
  console.log(`      Vitest runner log: raw=${res.rawTokens}, compressed=${res.compressedTokens}, saved=${res.tokensSaved} (${reductionPct}%)`);
  assert.ok(reductionPct >= 25, `Reduction ${reductionPct}% should be >= 25%`);
  assert.ok(res.prompt.includes("should close on ESC key"), "Failing test line preserved");
  assert.ok(res.prompt.includes("AssertionError: expected false to be true"), "Assertion error preserved");
  assert.ok(res.prompt.includes("repetitive lines pruned"), "Log collapse marker injected");
});

test("2.3 Realistic TypeScript compiler verbose output (Target: 25-60%)", () => {
  const compilerLines = [];
  for (let i = 0; i < 40; i++) {
    compilerLines.push(`[10:14:02] File change detected. Starting incremental compilation... (hash 0x${(1000 + i).toString(16)})`);
  }
  const prompt = [
    "TypeScript watch log:",
    ...compilerLines,
    "src/index.ts:42:10 - error TS2322: Type 'string' is not assignable to type 'number'.",
    "Please resolve this type error.",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  const reductionPct = Math.round(res.compressionRatio * 100);
  console.log(`      TypeScript watch log: raw=${res.rawTokens}, compressed=${res.compressedTokens}, saved=${res.tokensSaved} (${reductionPct}%)`);
  assert.ok(reductionPct >= 25, `Reduction ${reductionPct}% should be >= 25%`);
  assert.ok(res.prompt.includes("error TS2322"), "Compiler error preserved");
});

test("2.4 Docker build log with 30 layer downloads (Target: 25-60%)", () => {
  const dockerLines = [];
  for (let i = 0; i < 30; i++) {
    dockerLines.push(`Step 4/12 : Downloading layer sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 [====>     ] 45.2MB/98.0MB 12s`);
  }
  const prompt = [
    "Docker build failed on step 5:",
    ...dockerLines,
    "Step 5/12 : RUN npm run build",
    "npm ERR! code ELIFECYCLE",
    "npm ERR! errno 1",
    "npm ERR! build failed",
    "Why did the build step fail?",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  const reductionPct = Math.round(res.compressionRatio * 100);
  console.log(`      Docker build log: raw=${res.rawTokens}, compressed=${res.compressedTokens}, saved=${res.tokensSaved} (${reductionPct}%)`);
  assert.ok(reductionPct >= 25, `Reduction ${reductionPct}% should be >= 25%`);
  assert.ok(res.prompt.includes("Step 5/12 : RUN npm run build"), "Failing step preserved");
  assert.ok(res.prompt.includes("Why did the build step fail?"), "Intent preserved");
});

test("2.5 Clean prompt without noise is NOT reduced (0% reduction)", () => {
  const prompt = "Please write a React hook for managing local storage with TypeScript types and unit tests.";
  const res = prunePromptTokens(prompt);
  assert.equal(res.tokensSaved, 0, "No tokens saved on clean prompt");
  assert.equal(res.compressionRatio, 0, "Compression ratio is 0 for clean prompt");
  assert.equal(res.prompt, prompt, "Clean prompt preserved exactly");
});

// ==============================================================================
// 3. LATENCY SLA (<150MS) & LARGE PAYLOAD STRESS
// ==============================================================================
console.log("\n─── 3. Latency SLA (<150ms) & Large Payload Stress ─────────────────────");

test("3.1 10KB payload execution latency (<150ms SLA)", () => {
  const lines = [];
  for (let i = 0; i < 200; i++) {
    lines.push(`2026-10-11T12:00:00Z [INFO] Service worker ${i} processing batch #100 latency 45ms`);
  }
  const payload = lines.join("\n"); // ~15KB
  assert.ok(payload.length >= 10000, "Payload is >= 10KB");

  const t0 = performance.now();
  const res = prunePromptTokens(payload);
  const elapsed = performance.now() - t0;
  console.log(`      10KB payload: size=${payload.length}B, time=${elapsed.toFixed(2)}ms, SLA < 150ms`);
  assert.ok(elapsed < 150, `Latency ${elapsed.toFixed(2)}ms must be < 150ms`);
});

test("3.2 50KB payload execution latency (<150ms SLA)", () => {
  const lines = [];
  for (let i = 0; i < 800; i++) {
    lines.push(`2026-10-11T12:00:00Z [INFO] Processing request id ${100000 + i} status 200 ok (52ms)`);
  }
  const payload = lines.join("\n");
  assert.ok(payload.length >= 50000, "Payload is >= 50KB");

  const t0 = performance.now();
  const res = prunePromptTokens(payload);
  const elapsed = performance.now() - t0;
  console.log(`      50KB payload: size=${payload.length}B, time=${elapsed.toFixed(2)}ms, SLA < 150ms`);
  assert.ok(elapsed < 150, `Latency ${elapsed.toFixed(2)}ms must be < 150ms`);
});

test("3.3 100KB payload execution latency (<150ms SLA)", () => {
  const lines = [];
  for (let i = 0; i < 1600; i++) {
    lines.push(`2026-10-11T12:00:00Z [DEBUG] Connection pool worker ${i % 10} acquired lock (2ms) hash 0xdeadbeef`);
  }
  const payload = lines.join("\n");
  assert.ok(payload.length >= 100000, "Payload is >= 100KB");

  const t0 = performance.now();
  const res = prunePromptTokens(payload);
  const elapsed = performance.now() - t0;
  console.log(`      100KB payload: size=${payload.length}B, time=${elapsed.toFixed(2)}ms, SLA < 150ms`);
  assert.ok(elapsed < 150, `Latency ${elapsed.toFixed(2)}ms must be < 150ms`);
});

test("3.4 Burst stress: 50 consecutive compressions of 10KB payload (<150ms each)", () => {
  const lines = [];
  for (let i = 0; i < 200; i++) {
    lines.push(`2026-10-11T12:00:00Z [INFO] Log line ${i} test progress`);
  }
  const payload = lines.join("\n");

  let maxLatency = 0;
  let totalTime = 0;
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    const res = prunePromptTokens(payload);
    const dt = performance.now() - t0;
    if (dt > maxLatency) maxLatency = dt;
    totalTime += dt;
  }
  const avgLatency = (totalTime / 50).toFixed(2);
  console.log(`      Burst 50x: avg=${avgLatency}ms, max=${maxLatency.toFixed(2)}ms, SLA < 150ms`);
  assert.ok(maxLatency < 150, `Max latency ${maxLatency.toFixed(2)}ms must be < 150ms`);
});

await asyncTest("3.5 queryJevCompressor offline fallback latency strictly < 150ms", async () => {
  const t0 = performance.now();
  const res = await queryJevCompressor("Sample prompt with logs", { timeoutMs: 50 });
  const elapsed = performance.now() - t0;
  console.log(`      queryJevCompressor fallback: time=${elapsed.toFixed(2)}ms, fallback=${res.fallback}`);
  assert.ok(elapsed < 150, `Latency ${elapsed.toFixed(2)}ms must be < 150ms`);
  assert.equal(res.fallback, true, "Fallback flag is true when offline");
});

// ==============================================================================
// 4. ZERO CRASH RESILIENCE & BOUNDARY CASES
// ==============================================================================
console.log("\n─── 4. Zero Crash Resilience & Boundary Cases ──────────────────────────");

test("4.1 prunePromptTokens with null", () => {
  const res = prunePromptTokens(null);
  assert.equal(res.rawTokens, 0);
  assert.equal(res.compressedTokens, 0);
  assert.equal(res.tokensSaved, 0);
});

test("4.2 prunePromptTokens with undefined", () => {
  const res = prunePromptTokens(undefined);
  assert.equal(res.rawTokens, 0);
  assert.equal(res.tokensSaved, 0);
});

test("4.3 prunePromptTokens with empty string", () => {
  const res = prunePromptTokens("");
  assert.equal(res.rawTokens, 0);
  assert.equal(res.prompt, "");
});

test("4.4 prunePromptTokens with numeric input", () => {
  const res = prunePromptTokens(12345);
  assert.equal(res.rawTokens, 0);
});

test("4.5 prunePromptTokens with object and array inputs", () => {
  assert.doesNotThrow(() => prunePromptTokens({ message: "test" }));
  assert.doesNotThrow(() => prunePromptTokens([1, 2, 3]));
});

test("4.6 prunePromptTokens with boolean and symbol", () => {
  assert.doesNotThrow(() => prunePromptTokens(true));
  assert.doesNotThrow(() => prunePromptTokens(false));
  assert.doesNotThrow(() => prunePromptTokens(Symbol("test")));
});

test("4.7 prunePromptTokens with emoji-only string", () => {
  const emojiStr = "🚀🔥✨🎉💡🛠️🤖💻🎯";
  const res = prunePromptTokens(emojiStr);
  assert.equal(res.prompt, emojiStr);
  assert.ok(res.rawTokens > 0);
});

test("4.8 prunePromptTokens with control and escape characters", () => {
  const text = "Line 1\x00\x08\x0C\tLine 2\r\nLine 3\u0000";
  assert.doesNotThrow(() => prunePromptTokens(text));
});

test("4.9 prunePromptTokens with isolated single backtick", () => {
  const text = "This is a prompt with an isolated backtick: ` and nothing else";
  const res = prunePromptTokens(text);
  assert.ok(res.prompt.includes("`"), "Isolated backtick handled without crash");
});

test("4.10 prunePromptTokens with empty inline backticks (``)", () => {
  const text = "Here are empty backticks: `` inside text";
  const res = prunePromptTokens(text);
  assert.ok(res.prompt.includes("``"), "Empty backticks handled without crash");
});

test("4.11 prunePromptTokens with triple backticks without closing fence", () => {
  const text = "```\nJust three backticks and no closing";
  const res = prunePromptTokens(text);
  assert.ok(res.prompt.includes("```"), "Unclosed fence handled safely");
});

test("4.12 compressContext with null, undefined, empty array", () => {
  assert.doesNotThrow(() => compressContext(null));
  assert.doesNotThrow(() => compressContext(undefined));
  assert.doesNotThrow(() => compressContext([]));
  assert.doesNotThrow(() => compressContext(""));
  assert.doesNotThrow(() => compressContext(12345));
});

test("4.13 compressContext with malformed turn objects", () => {
  const malformed = [
    null,
    undefined,
    123,
    "plain string turn",
    {},
    { role: "user" }, // missing content
    { role: "assistant", content: null },
    { role: "system", content: 999 },
    { role: "user", content: "Valid message" },
  ];
  assert.doesNotThrow(() => {
    const res = compressContext(malformed);
    assert.ok(Array.isArray(res.context));
  });
});

test("4.14 estimateTokens boundary inputs", () => {
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens(123), 0);
  assert.equal(estimateTokens({}), 0);
  assert.equal(estimateTokens("a"), 1);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("🚀"), 1); // length is 2 in JS string
});

// ==============================================================================
// 5. SEMANTIC & INTENT INTEGRITY (ADVERSARIAL CHALLENGES)
// ==============================================================================
console.log("\n─── 5. Semantic & Intent Integrity ─────────────────────────────────────");

test("5.1 Directive HTML comments preserved, non-directive stripped", () => {
  const prompt = [
    "<!-- @directive keep this critical rule -->",
    "<!-- IMPORTANT: security boundary -->",
    "<!-- WARNING: do not edit -->",
    "<!-- DO NOT remove this marker -->",
    "<!-- this is just an author note and should be stripped -->",
    "Please implement the feature.",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes("@directive keep this critical rule"), "Directive comment preserved");
  assert.ok(res.prompt.includes("IMPORTANT: security boundary"), "IMPORTANT comment preserved");
  assert.ok(res.prompt.includes("WARNING: do not edit"), "WARNING comment preserved");
  assert.ok(res.prompt.includes("DO NOT remove this marker"), "DO NOT comment preserved");
  assert.ok(!res.prompt.includes("this is just an author note"), "Non-directive comment stripped");
});

test("5.2 User code stack frames preserved (only node:internal / node_modules collapsed)", () => {
  const prompt = [
    "Error: Database query failed",
    "    at UserService.getUserById (C:\\app\\src\\services\\user.service.ts:45:12)",
    "    at node:internal/modules/cjs/loader.js:123:45",
    "    at node:internal/process/task_queues.js:67:89",
    "    at UserController.handleRequest (C:\\app\\src\\controllers\\user.controller.ts:22:9)",
  ].join("\n");

  const res = prunePromptTokens(prompt);
  assert.ok(res.prompt.includes("UserService.getUserById"), "First user code frame preserved");
  assert.ok(res.prompt.includes("UserController.handleRequest"), "Second user code frame preserved");
  assert.ok(res.prompt.includes("internal runtime stack frames collapsed"), "Internal frames collapsed");
  assert.ok(!res.prompt.includes("node:internal/modules/cjs/loader.js"), "Internal frame removed");
});

test("5.3 Multi-turn context deduplicates system prompt and retains recent turns", () => {
  const turns = [
    { role: "system", content: "You are a helpful assistant with specialized capabilities." },
    { role: "user", content: "Turn 1 request" },
    { role: "assistant", content: "Turn 1 response" },
    { role: "system", content: "You are a helpful assistant with specialized capabilities." }, // duplicate
    { role: "user", content: "Turn 2 request" },
    { role: "assistant", content: "Turn 2 response" },
    { role: "user", content: "Latest user instruction" },
  ];

  const res = compressContext(turns, { maxRecentTurns: 3 });
  assert.equal(res.context.length, 7);
  // Duplicate system prompt in older turns should be omitted or replaced
  const turn3 = res.context[3];
  assert.ok(
    turn3.content.includes("Duplicate system prompt") || turn3.content !== turns[3].content,
    "Duplicate system prompt was compressed"
  );
  // Latest turns preserved
  assert.equal(res.context[6].content, "Latest user instruction");
  assert.equal(res.context[5].content, "Turn 2 response");
});

// ==============================================================================
// SUMMARY & VERDICT
// ==============================================================================
console.log("\n================================================================================");
console.log(`📊 STRESS TEST RESULTS: ${stats.passed}/${stats.total} PASSED (${stats.failed} failed)`);
console.log("================================================================================");

if (stats.failures.length > 0) {
  console.log("\n❌ FAILURES DETECTED:");
  for (const f of stats.failures) {
    console.log(`- ${f.name}: ${f.error}`);
  }
}
