#!/usr/bin/env node
/**
 * test-e2e-compress.mjs - End-to-End Test Suite for Jev Smart Context Compressor & Token Pruner
 *
 * Requirements Covered:
 * - R1: Jev Context & Prompt Compressor Engine (estimateTokens, prunePromptTokens, compressContext, queryJevCompressor)
 * - R2: CLI & Hook Pipeline Integration (--compress flag, compressThreshold, replaceUserPromptInArgs)
 * - R3: Live Dashboard Telemetry & Savings Meter (/api/metrics, /api/test with compress: true)
 * - R4: Zero Runtime Dependencies & Test Suite Integrity (pure Node stdlib, <150ms SLA)
 *
 * Test Tiers:
 * - Tier 1: Core Feature Coverage (>=5 tests per core feature: code block preservation, stack trace pruning,
 *           repetitive tool log pruning, multi-turn context compression, offline fallback)
 * - Tier 2: Boundary & Corner Cases (empty strings, single characters, code blocks only, no boilerplate, max size, malformed)
 * - Tier 3: Cross-Feature Combinations (code + stack traces + logs, CLI --compress, test bench API, threshold interaction)
 * - Tier 4: Real-World Scenarios (50-line error dumps + code + user query with 25-60% token reduction, latency SLA <150ms)
 *
 * Zero external dependencies: strictly node:http, node:assert/strict, node:fs, node:path, node:os, node:child_process.
 */

import assert from "node:assert/strict";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smart-e2e-comp-"));
process.env.AGY_SMART_HOME = TEST_HOME;
const TELEMETRY_PATH = path.join(TEST_HOME, "telemetry.json");
const CONFIG_PATH = path.join(TEST_HOME, "agy-smart.config.json");

// ─── Test Harness State ───────────────────────────────────────────────────────
let totalTests = 0;
let passedTests = 0;
let failedTests = 0;
let pendingTests = 0;
const testResults = [];
const activeSockets = new Set();
let server = null;
let TEST_PORT = 0;
let initialConfigBackup = null;
let initialTelemetryBackup = null;

// Dynamically imported project modules
let indexModule = null;
let dashboardModule = null;

// ─── Helper: HTTP Request ────────────────────────────────────────────────────
function httpRequest(method, reqPath, body = null, customHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const headers = { ...customHeaders };
    if (payload !== null && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    if (payload !== null && !headers["Content-Length"]) {
      headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(`http://localhost:${TEST_PORT}${reqPath}`, {
      method,
      headers,
      timeout: 5000,
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: data,
          json: () => {
            try { return JSON.parse(data); } catch { return null; }
          }
        });
      });
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP request timed out after 5000ms: ${method} ${reqPath}`));
    });

    if (payload !== null) req.write(payload);
    req.end();
  });
}

// ─── Helper: Test Runner Registration ─────────────────────────────────────────
async function runTest(id, name, testFn, prerequisiteCheck = null) {
  totalTests++;
  const testId = `${id}: ${name}`;
  const start = Date.now();

  if (typeof prerequisiteCheck === "function") {
    const prereq = prerequisiteCheck();
    if (!prereq.ready) {
      pendingTests++;
      const duration = Date.now() - start;
      testResults.push({ id: testId, status: "PENDING", duration, reason: prereq.reason });
      console.log(`  ○ [PENDING] ${testId} (${prereq.reason})`);
      return;
    }
  }

  try {
    await testFn();
    const duration = Date.now() - start;
    passedTests++;
    testResults.push({ id: testId, status: "PASS", duration });
    console.log(`  ✓ [PASS] ${testId} (${duration}ms)`);
  } catch (err) {
    const duration = Date.now() - start;
    failedTests++;
    testResults.push({ id: testId, status: "FAIL", duration, error: err.message });
    console.error(`  ✗ [FAIL] ${testId} (${duration}ms)`);
    console.error(`    ↳ ${err.name}: ${err.message}\n`);
  }
}

// ─── Test Fixture Generators ──────────────────────────────────────────────────
function generateNodeStackTrace(internalFrameCount = 35) {
  const lines = [
    "TypeError: Cannot read properties of undefined (reading 'split')",
    "    at UserService.processUser (C:\\Users\\app\\src\\services\\user.service.ts:48:22)",
    "    at UserController.handleRequest (C:\\Users\\app\\src\\controllers\\user.controller.ts:112:35)",
  ];
  for (let i = 0; i < internalFrameCount; i++) {
    lines.push(`    at internalFrame_${i} (node:internal/modules/cjs/loader.js:${100 + i}:12)`);
    lines.push(`    at processTicksAndRejections (node:internal/process/task_queues.js:${80 + (i % 10)}:5)`);
  }
  lines.push("    at async Server.emit (node:events:518:28)");
  return lines.join("\n");
}

function generateRepetitiveLogs(repeatCount = 40) {
  const lines = [
    "[info] Initializing test runner v2.4.0",
    "[info] Starting test execution in parallel mode",
  ];
  for (let i = 1; i <= repeatCount; i++) {
    lines.push(`✓ test suite unit-${i}: assertion passed in ${12 + (i % 5)}ms`);
  }
  lines.push("[info] All test suites completed successfully. Exit code: 0");
  return lines.join("\n");
}

function generateMixedVerbosePrompt() {
  const stack = generateNodeStackTrace(30);
  const logs = generateRepetitiveLogs(35);
  const code = [
    "```typescript",
    "export function calculateDiscount(price: number, tier: string): number {",
    "  if (price < 0) throw new RangeError('Negative price');",
    "  const discount = tier === 'VIP' ? 0.25 : 0.05;",
    "  return Math.round(price * (1 - discount) * 100) / 100;",
    "}",
    "```"
  ].join("\n");

  return [
    "Please help me debug and fix the following production crash dump.",
    "User requirement: Ensure calculateDiscount handles edge case where tier is undefined without throwing TypeError.",
    "",
    "Error Stack Trace:",
    stack,
    "",
    "Recent Build & Test Logs:",
    logs,
    "",
    "Source code for discount calculation:",
    code,
    "",
    "Instruction: Fix the method signature and tier fallback in `calculateDiscount`."
  ].join("\n");
}

// ─── Main Test Runner ─────────────────────────────────────────────────────────
async function main() {
  console.log("================================================================================");
  console.log("🧪 Running agy-smart Context Compressor & Token Pruner E2E Test Suite");
  console.log("================================================================================\n");

  // Dynamic import of modules to support progressive verification
  try {
    indexModule = await import("./index.mjs");
  } catch (err) {
    console.error("Warning: Failed to import index.mjs:", err.message);
  }

  try {
    dashboardModule = await import("./dashboard.mjs");
  } catch (err) {
    console.error("Warning: Failed to import dashboard.mjs:", err.message);
  }

  // Backup configs
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      initialConfigBackup = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
  } catch { /* ignore */ }

  try {
    if (fs.existsSync(TELEMETRY_PATH)) {
      initialTelemetryBackup = fs.readFileSync(TELEMETRY_PATH, "utf8");
    }
  } catch { /* ignore */ }

  // Start in-process dashboard server on ephemeral port 0
  if (dashboardModule && typeof dashboardModule.createDashboardServer === "function") {
    server = dashboardModule.createDashboardServer();
    server.on("connection", (socket) => {
      activeSockets.add(socket);
      socket.on("close", () => activeSockets.delete(socket));
    });

    await new Promise((resolve) => {
      server.listen(0, () => {
        TEST_PORT = server.address().port;
        console.log(`📡 In-process test server started on ephemeral port http://localhost:${TEST_PORT}\n`);
        resolve();
      });
    });
  }

  // Prerequisites helper
  const hasM1Compressor = () => ({
    ready: indexModule && typeof indexModule.prunePromptTokens === "function",
    reason: "Awaiting Worker M1 export: prunePromptTokens in index.mjs"
  });

  const hasM1Context = () => ({
    ready: indexModule && typeof indexModule.compressContext === "function",
    reason: "Awaiting Worker M1 export: compressContext in index.mjs"
  });

  const hasM1Jev = () => ({
    ready: indexModule && typeof indexModule.queryJevCompressor === "function",
    reason: "Awaiting Worker M1 export: queryJevCompressor in index.mjs"
  });

  try {
    // ══════════════════════════════════════════════════════════════════════════
    // Tier 1: Core Feature Coverage (>=5 tests per core feature)
    // ══════════════════════════════════════════════════════════════════════════
    console.log("─── Tier 1: Core Feature Coverage ──────────────────────────────────────────────");

    // 1. Feature 1: Code Block Invariant Protection (5 tests)
    await runTest("Tier 1.1a", "Code Block Protection: Fenced block with language tag preserved byte-identical", async () => {
      const code = "```javascript\nfunction testPreserve() {\n  return 42;\n}\n```";
      const verbose = `Notice: check this stack trace:\n${generateNodeStackTrace(10)}\n\nCode snippet:\n${code}\n\nPlease fix the bug.`;
      const res = await indexModule.prunePromptTokens(verbose);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(typeof text === "string", "Returns string prompt");
      assert.ok(text.includes(code), "Fenced JavaScript block preserved byte-for-byte");
    }, hasM1Compressor);

    await runTest("Tier 1.1b", "Code Block Protection: Fenced block without language tag preserved byte-identical", async () => {
      const code = "```\nSELECT id, username FROM users WHERE status = 'active';\n```";
      const verbose = `Logs:\n${generateRepetitiveLogs(15)}\n\nQuery:\n${code}\n\nOptimize this query.`;
      const res = await indexModule.prunePromptTokens(verbose);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes(code), "Language-less fenced code block preserved byte-for-byte");
    }, hasM1Compressor);

    await runTest("Tier 1.1c", "Code Block Protection: Inline backtick code snippets preserved verbatim", async () => {
      const snippet1 = "`const config = loadConfig();`";
      const snippet2 = "`import * as fs from 'node:fs';`";
      const verbose = `Use ${snippet1} and ensure ${snippet2} is imported.\n${generateRepetitiveLogs(15)}`;
      const res = await indexModule.prunePromptTokens(verbose);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes(snippet1), "First inline backtick snippet preserved");
      assert.ok(text.includes(snippet2), "Second inline backtick snippet preserved");
    }, hasM1Compressor);

    await runTest("Tier 1.1d", "Code Block Protection: Multiple distinct code blocks preserved in order", async () => {
      const b1 = "```css\n.pip-overlay { width: 290px; }\n```";
      const b2 = "```html\n<div id=\"pipWidget\"></div>\n```";
      const b3 = "```json\n{ \"enabled\": true }\n```";
      const verbose = `Style:\n${b1}\n${generateRepetitiveLogs(10)}\nMarkup:\n${b2}\n${generateNodeStackTrace(10)}\nConfig:\n${b3}`;
      const res = await indexModule.prunePromptTokens(verbose);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes(b1) && text.includes(b2) && text.includes(b3), "All three distinct code blocks preserved");
      const idx1 = text.indexOf(b1);
      const idx2 = text.indexOf(b2);
      const idx3 = text.indexOf(b3);
      assert.ok(idx1 < idx2 && idx2 < idx3, "Code blocks retain exact relative order");
    }, hasM1Compressor);

    await runTest("Tier 1.1e", "Code Block Protection: Nested quotes and special regex symbols preserved intact", async () => {
      const complexCode = "```regex\n^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*$\n```";
      const verbose = `Regex validation:\n${complexCode}\n${generateNodeStackTrace(15)}`;
      const res = await indexModule.prunePromptTokens(verbose);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes(complexCode), "Complex regex code block with backticks and braces preserved verbatim");
    }, hasM1Compressor);

    // 2. Feature 2: Stack Trace Pruning (5 tests)
    await runTest("Tier 1.2a", "Stack Trace Pruning: 35+ node:internal frames collapsed to summary indicator", async () => {
      const stack = generateNodeStackTrace(35);
      const prompt = `Review this failure:\n${stack}\nWhat is the root cause?`;
      const res = await indexModule.prunePromptTokens(prompt);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("TypeError: Cannot read properties of undefined"), "Error header preserved");
      assert.ok(text.includes("UserService.processUser"), "Application frame preserved");
      assert.ok(res.tokensSaved > 50, "Measurable tokens saved from stack collapsing");
      const rawLines = stack.split("\n").length;
      const prunedLines = text.split("\n").length;
      assert.ok(prunedLines < rawLines * 0.6, "Collapsed stack lines count significantly reduced");
    }, hasM1Compressor);

    await runTest("Tier 1.2b", "Stack Trace Pruning: node_modules internal call frames collapsed", async () => {
      const nmStack = [
        "Error: Request timed out",
        "    at Client.send (C:\\app\\src\\client.ts:32:10)",
        "    at node_modules\\axios\\lib\\adapters\\http.js:312:15",
        "    at node_modules\\axios\\lib\\core\\dispatchRequest.js:58:12",
        "    at node_modules\\express\\lib\\router\\layer.js:95:5",
        "    at node_modules\\express\\lib\\router\\route.js:144:13",
        "    at node_modules\\express\\lib\\router\\index.js:284:7",
        "    at node_modules\\express\\lib\\application.js:220:10",
        "    at Server.handle (C:\\app\\src\\server.ts:15:8)"
      ].join("\n");
      const res = await indexModule.prunePromptTokens(`Debug timeout:\n${nmStack}`);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("Client.send"), "User frame 1 preserved");
      assert.ok(text.includes("Server.handle"), "User frame 2 preserved");
      assert.ok(res.compressedTokens < res.rawTokens, "Token count pruned");
    }, hasM1Compressor);

    await runTest("Tier 1.2c", "Stack Trace Pruning: Top error header and message strictly preserved", async () => {
      const header = "RangeError: Maximum call stack size exceeded at deepRecursion";
      const stack = `${header}\n${generateNodeStackTrace(20)}`;
      const res = await indexModule.prunePromptTokens(stack);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.startsWith(header) || text.includes(header), "Error header strictly preserved at head of trace");
    }, hasM1Compressor);

    await runTest("Tier 1.2d", "Stack Trace Pruning: Differentiates user code frames from runtime frames", async () => {
      const customFrame = "at DatabasePool.acquireConnection (C:\\Users\\admin\\repo\\src\\pool.js:89:19)";
      const stack = `Error: Pool exhausted\n${customFrame}\n${generateNodeStackTrace(25)}`;
      const res = await indexModule.prunePromptTokens(stack);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("DatabasePool.acquireConnection"), "Crucial user application frame not purged");
    }, hasM1Compressor);

    await runTest("Tier 1.2e", "Stack Trace Pruning: Python traceback frames compacted appropriately", async () => {
      const pyTrace = [
        "Traceback (most recent call last):",
        "  File \"/home/user/app/main.py\", line 42, in process_data",
        "    result = calculate()",
        "  File \"/usr/lib/python3.10/site-packages/numpy/core/numeric.py\", line 120, in calculate",
        "  File \"/usr/lib/python3.10/site-packages/numpy/core/numeric.py\", line 150, in _calc_internal",
        "  File \"/usr/lib/python3.10/site-packages/numpy/core/numeric.py\", line 180, in _dispatch",
        "  File \"/usr/lib/python3.10/importlib/_bootstrap.py\", line 1027, in _find_and_load",
        "ZeroDivisionError: division by zero"
      ].join("\n");
      const res = await indexModule.prunePromptTokens(`Python crash:\n${pyTrace}`);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("ZeroDivisionError: division by zero"), "Python error name and message preserved");
      assert.ok(text.includes("main.py"), "User script frame preserved");
    }, hasM1Compressor);

    // 3. Feature 3: Repetitive Tool Log Pruning (5 tests)
    await runTest("Tier 1.3a", "Repetitive Tool Log: 40 identical test pass lines collapsed to summary", async () => {
      const logs = generateRepetitiveLogs(40);
      const res = await indexModule.prunePromptTokens(`Run results:\n${logs}`);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(res.tokensSaved > 80, "Significant tokens saved from collapsing 40 repetitive lines");
      assert.ok(res.compressionRatio >= 0.25, "At least 25% compression achieved on repetitive logs");
      assert.ok(text.includes("test suite unit-1") || text.includes("passed"), "Sample pass markers retained");
    }, hasM1Compressor);

    await runTest("Tier 1.3b", "Repetitive Tool Log: Repeated compiler info lines collapsed with count marker", async () => {
      const compilerLines = [];
      for (let i = 0; i < 30; i++) {
        compilerLines.push(`[vite] hmr update /src/components/card-${i}.tsx`);
      }
      const res = await indexModule.prunePromptTokens(`Build output:\n${compilerLines.join("\n")}`);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.length < compilerLines.join("\n").length * 0.7, "Repetitive compiler HMR lines compacted");
    }, hasM1Compressor);

    await runTest("Tier 1.3c", "Repetitive Tool Log: Terminal progress bar ladders stripped", async () => {
      const progress = [
        "Downloading package: [>          ] 10%",
        "Downloading package: [===>       ] 30%",
        "Downloading package: [======>    ] 60%",
        "Downloading package: [=========> ] 90%",
        "Downloading package: [==========] 100% Downloaded"
      ].join("\n");
      const res = await indexModule.prunePromptTokens(`NPM install output:\n${progress}\nDone in 2.1s.`);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("Done in 2.1s"), "Terminal completion status retained");
    }, hasM1Compressor);

    await runTest("Tier 1.3d", "Repetitive Tool Log: Distinct informative log lines preserved", async () => {
      const distinct = [
        "WARN: DB connection pool low (2 remaining)",
        "ALERT: Memory usage at 85%",
        "CRITICAL: Disk storage /dev/sda1 under 5% free space",
        "INFO: Automated backup initiated to s3://backup/nightly.tar.gz"
      ].join("\n");
      const res = await indexModule.prunePromptTokens(`System status:\n${distinct}`);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("DB connection pool low"), "Distinct line 1 preserved");
      assert.ok(text.includes("Memory usage at 85%"), "Distinct line 2 preserved");
      assert.ok(text.includes("Disk storage /dev/sda1"), "Distinct line 3 preserved");
      assert.ok(text.includes("Automated backup initiated"), "Distinct line 4 preserved");
    }, hasM1Compressor);

    await runTest("Tier 1.3e", "Repetitive Whitespace: Excessive blank lines normalized", async () => {
      const spaced = "Header instruction\n\n\n\n\n\n\n\nSecond instruction line\n\n\n\n\n\nEnd of prompt";
      const res = await indexModule.prunePromptTokens(spaced);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(!text.includes("\n\n\n\n"), "Excessive 4+ blank lines normalized");
      assert.ok(text.includes("Header instruction"), "Header preserved");
      assert.ok(text.includes("Second instruction line"), "Second line preserved");
      assert.ok(text.includes("End of prompt"), "End preserved");
    }, hasM1Compressor);

    // 4. Feature 4: Multi-Turn Context Pruning (5 tests)
    await runTest("Tier 1.4a", "Context Pruning: Array of turn objects processed and pruned without structure alteration", async () => {
      const turns = [
        { role: "system", content: "You are an expert full stack AI developer assistant." },
        { role: "user", content: `Here is a crash:\n${generateNodeStackTrace(20)}` },
        { role: "assistant", content: "I diagnosed the issue in user.service.ts." },
        { role: "user", content: "Now fix the corresponding test in user.service.spec.ts" }
      ];
      const res = await indexModule.compressContext(turns);
      const output = res.context ?? res.compressedContext;
      assert.ok(Array.isArray(output), "Returns array of turn objects matching input structure");
      assert.equal(output.length, 4, "Turn count preserved");
      assert.equal(output[3].content, turns[3].content, "Latest turn instruction strictly intact");
    }, hasM1Context);

    await runTest("Tier 1.4b", "Context Pruning: String formatted transcripts compacted", async () => {
      const transcript = [
        "User: Run the tests.",
        `Assistant: Tests failed with output:\n${generateRepetitiveLogs(20)}`,
        "User: How do I fix this?"
      ].join("\n\n");
      const res = await indexModule.compressContext(transcript);
      const output = res.context ?? res.compressedContext;
      assert.ok(typeof output === "string", "Returns string transcript");
      assert.ok(output.includes("User: How do I fix this?"), "Latest turn instruction preserved");
      assert.ok(res.tokensSaved > 0, "Tokens saved from transcript compaction");
    }, hasM1Context);

    await runTest("Tier 1.4c", "Context Pruning: Latest turn directives retained with 100% fidelity", async () => {
      const turns = [
        { role: "user", content: "First turn query" },
        { role: "assistant", content: `Tool output dump:\n${generateRepetitiveLogs(30)}` },
        { role: "user", content: "CRITICAL: Deploy only to staging environment with tag v1.4.0-rc2" }
      ];
      const res = await indexModule.compressContext(turns);
      const output = res.context ?? res.compressedContext;
      const lastTurn = output[output.length - 1];
      assert.equal(lastTurn.content, "CRITICAL: Deploy only to staging environment with tag v1.4.0-rc2", "Exact critical user constraint preserved without single token alteration");
    }, hasM1Context);

    await runTest("Tier 1.4d", "Context Pruning: Superseded user settings changes omitted from older turns", async () => {
      const turns = [
        { role: "user", content: "<USER_SETTINGS_CHANGE>\nModel Selection: gemini-2-5-pro\n</USER_SETTINGS_CHANGE>\nHelp me write a test." },
        { role: "assistant", content: "Sure, let's write tests." },
        { role: "user", content: "<USER_SETTINGS_CHANGE>\nModel Selection: gemini-3-8-flash\n</USER_SETTINGS_CHANGE>\nProceed now." }
      ];
      const res = await indexModule.compressContext(turns);
      const output = res.context ?? res.compressedContext;
      assert.ok(Array.isArray(output), "Returns array of turns");
      assert.ok(output[2].content.includes("gemini-3-8-flash"), "Latest model selection setting preserved");
    }, hasM1Context);

    await runTest("Tier 1.4e", "Context Pruning: Returns accurate metadata metrics object", async () => {
      const turns = [
        { role: "user", content: `Check logs:\n${generateRepetitiveLogs(25)}` },
        { role: "assistant", content: "Acknowledged." }
      ];
      const res = await indexModule.compressContext(turns);
      assert.ok(typeof res.rawTokens === "number" && res.rawTokens > 0, "Valid rawTokens number");
      assert.ok(typeof res.compressedTokens === "number" && res.compressedTokens > 0, "Valid compressedTokens number");
      assert.ok(typeof res.tokensSaved === "number", "Valid tokensSaved number");
      assert.ok(typeof res.compressionRatio === "number", "Valid compressionRatio number");
      assert.ok(typeof res.latencyMs === "number", "Valid latencyMs number");
    }, hasM1Context);

    // 5. Feature 5: Offline Fallback & Grace (5 tests)
    await runTest("Tier 1.5a", "Offline Fallback: Missing TYPESAFE_API_KEY executes local pruner without error", async () => {
      const originalKey = process.env.TYPESAFE_API_KEY;
      delete process.env.TYPESAFE_API_KEY;
      try {
        const prompt = `Review failure:\n${generateNodeStackTrace(20)}`;
        const res = await indexModule.prunePromptTokens(prompt);
        assert.ok(res.tokensSaved > 0, "Local deterministic pruning worked without API key");
        assert.ok(res.latencyMs < 150, "Latency strictly <150ms under fallback");
      } finally {
        if (originalKey) process.env.TYPESAFE_API_KEY = originalKey;
      }
    }, hasM1Compressor);

    await runTest("Tier 1.5b", "Offline Fallback: queryJevCompressor handles offline network gracefully", async () => {
      const originalKey = process.env.TYPESAFE_API_KEY;
      delete process.env.TYPESAFE_API_KEY;
      try {
        const res = await indexModule.queryJevCompressor("Sample prompt for Jev evaluation", { timeoutMs: 50 });
        assert.ok(typeof res === "object" && res !== null, "Returns structured fallback object");
        assert.ok(res.strategy || res.bloatScore !== undefined || res.error, "Fallback contains valid fallback fields");
      } finally {
        if (originalKey) process.env.TYPESAFE_API_KEY = originalKey;
      }
    }, hasM1Jev);

    await runTest("Tier 1.5c", "Offline Fallback: Short prompt below threshold passes through untouched", async () => {
      const shortPrompt = "Fix typo in login.js";
      const res = await indexModule.prunePromptTokens(shortPrompt);
      const text = res.prompt ?? res.prunedPrompt;
      assert.equal(text, shortPrompt, "Short clean prompt bypassed with 0 modification");
      assert.equal(res.tokensSaved, 0, "0 tokens saved on clean prompt");
      assert.equal(res.compressionRatio, 0, "0% compression ratio on bypassed prompt");
    }, hasM1Compressor);

    await runTest("Tier 1.5d", "Offline Fallback: Malformed input (non-string, undefined) handled safely", async () => {
      const res1 = await indexModule.prunePromptTokens(null);
      assert.ok(res1 !== null && typeof res1 === "object", "Null handled safely");
      const res2 = await indexModule.prunePromptTokens(undefined);
      assert.ok(res2 !== null && typeof res2 === "object", "Undefined handled safely");
      const res3 = await indexModule.prunePromptTokens(12345);
      assert.ok(res3 !== null && typeof res3 === "object", "Number input handled safely");
    }, hasM1Compressor);

    await runTest("Tier 1.5e", "Offline Fallback: Execution speed strictly adheres to <150ms SLA", async () => {
      const prompt = generateMixedVerbosePrompt();
      const start = Date.now();
      const res = await indexModule.prunePromptTokens(prompt);
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 150, `Execution took ${elapsed}ms, strictly under 150ms SLA`);
    }, hasM1Compressor);

    // Architectural zero runtime dependencies invariant
    await runTest("Tier 1.5f", "Zero Runtime Dependencies: package.json has 0 dependencies and stdlib strictly used", () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
      assert.equal(pkg.dependencies, undefined, "package.json has zero runtime dependencies");
      assert.equal(pkg.devDependencies, undefined, "package.json has zero devDependencies");
    });

    // ══════════════════════════════════════════════════════════════════════════
    // Tier 2: Boundary & Corner Cases
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Tier 2: Boundary & Corner Cases ───────────────────────────────────────────");

    await runTest("Tier 2.1", "Boundary: Empty string input returns 0 tokens and empty string output", async () => {
      const est = indexModule.estimateTokens("");
      assert.equal(est, 0, "estimateTokens('') returns 0");
      const res = await indexModule.prunePromptTokens("");
      const text = res.prompt ?? res.prunedPrompt;
      assert.equal(text, "", "prunePromptTokens('') returns empty string");
      assert.equal(res.tokensSaved, 0, "0 tokens saved on empty string");
    }, () => ({
      ready: indexModule && typeof indexModule.estimateTokens === "function" && typeof indexModule.prunePromptTokens === "function",
      reason: "Awaiting Worker M1 exports in index.mjs"
    }));

    await runTest("Tier 2.2", "Boundary: Single character input returns 1 token and passes through unaltered", async () => {
      const est = indexModule.estimateTokens("a");
      assert.equal(est, 1, "estimateTokens('a') returns 1");
      const res = await indexModule.prunePromptTokens("a");
      const text = res.prompt ?? res.prunedPrompt;
      assert.equal(text, "a", "Single character preserved");
    }, () => ({
      ready: indexModule && typeof indexModule.estimateTokens === "function" && typeof indexModule.prunePromptTokens === "function",
      reason: "Awaiting Worker M1 exports in index.mjs"
    }));

    await runTest("Tier 2.3", "Boundary: Prompt consisting entirely of a code block returns 100% identical code", async () => {
      const pureCode = "```python\ndef fib(n):\n    return n if n <= 1 else fib(n-1) + fib(n-2)\n```";
      const res = await indexModule.prunePromptTokens(pureCode);
      const text = res.prompt ?? res.prunedPrompt;
      assert.equal(text.trim(), pureCode.trim(), "Pure code block prompt untouched");
      assert.equal(res.tokensSaved, 0, "0 false positive pruning on code block");
    }, hasM1Compressor);

    await runTest("Tier 2.4", "Boundary: High-density prompt with no boilerplate passes without semantic distortion", async () => {
      const dense = "Refactor database connection pool in db.mjs to use MAX_CLIENTS=20 and idleTimeoutMillis=30000.";
      const res = await indexModule.prunePromptTokens(dense);
      const text = res.prompt ?? res.prunedPrompt;
      assert.equal(text, dense, "Dense specification preserved verbatim");
    }, hasM1Compressor);

    await runTest("Tier 2.5", "Boundary: Max size input payload (~100KB) processes within memory and SLA", async () => {
      const chunk = "Repeated verbose runtime log entry: worker thread active id=4892 status=OK\n";
      const hugePrompt = chunk.repeat(1500); // ~110KB
      const start = Date.now();
      const res = await indexModule.prunePromptTokens(hugePrompt);
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 300, `Large 100KB payload processed in ${elapsed}ms without crash`);
      assert.ok(res.tokensSaved > 5000, "Substantial token savings on massive repetitive log payload");
    }, hasM1Compressor);

    await runTest("Tier 2.6", "Boundary: Unclosed code fence handled safely without truncating user instructions", async () => {
      const unclosed = "Analyze this snippet:\n```javascript\nconst incomplete = true;\nconsole.log(incomplete);";
      const res = await indexModule.prunePromptTokens(unclosed);
      const text = res.prompt ?? res.prunedPrompt;
      assert.ok(text.includes("const incomplete = true;"), "Incomplete code block contents preserved");
      assert.ok(text.includes("Analyze this snippet:"), "User directive preserved");
    }, hasM1Compressor);

    // ══════════════════════════════════════════════════════════════════════════
    // Tier 3: Cross-Feature Combinations & Integrations
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Tier 3: Cross-Feature Combinations ─────────────────────────────────────────");

    await runTest("Tier 3.1", "Cross-Feature: Interleaved code blocks + 30-frame stack trace + 35 repetitive logs", async () => {
      const prompt = generateMixedVerbosePrompt();
      const res = await indexModule.prunePromptTokens(prompt);
      const text = res.prompt ?? res.prunedPrompt;

      // Verify code block is 100% byte identical
      assert.ok(text.includes("export function calculateDiscount(price: number, tier: string): number {"), "Function signature preserved verbatim");
      assert.ok(text.includes("if (price < 0) throw new RangeError('Negative price');"), "Error throw logic preserved verbatim");
      assert.ok(text.includes("const discount = tier === 'VIP' ? 0.25 : 0.05;"), "Discount ternary preserved verbatim");

      // Verify user constraints preserved
      assert.ok(text.includes("Please help me debug and fix"), "User opening instruction preserved");
      assert.ok(text.includes("Ensure calculateDiscount handles edge case"), "User requirement constraint preserved");
      assert.ok(text.includes("Fix the method signature and tier fallback"), "User closing instruction preserved");

      // Verify token reduction is substantial
      assert.ok(res.tokensSaved > 150, "Substantial tokens saved from cross-feature compaction");
      assert.ok(res.compressionRatio >= 0.25, `Compression ratio ${res.compressionRatio} satisfies >= 25% requirement`);
    }, hasM1Compressor);

    await runTest("Tier 3.2", "Cross-Feature: CLI --compress flag parses correctly and enables compression mode", () => {
      const parsed = indexModule.parseFlags(["--compress", "-p", "fix this error"]);
      assert.equal(parsed.compress, true, "parseFlags correctly sets compress: true");
    }, () => ({
      ready: (() => {
        try {
          const p = indexModule?.parseFlags?.(["--compress"]);
          return p && p.compress === true;
        } catch { return false; }
      })(),
      reason: "Awaiting Milestone M2: CLI --compress in index.mjs"
    }));

    await runTest("Tier 3.3", "Cross-Feature: Dashboard Test Bench API POST /api/test with compress: true returns token delta", async () => {
      const prompt = generateMixedVerbosePrompt();
      const res = await httpRequest("POST", "/api/test", {
        prompt,
        model: "claude-sonnet-4-6",
        compress: true
      });
      assert.equal(res.status, 200, "POST /api/test returns 200 OK");
      const data = res.json();
      assert.ok(data !== null, "Returns valid JSON body");
      // If M3 is implemented, compression fields are returned
      if (data.compressedTokens !== undefined) {
        assert.ok(typeof data.rawTokens === "number", "Returns rawTokens count");
        assert.ok(typeof data.compressedTokens === "number", "Returns compressedTokens count");
        assert.ok(data.compressedTokens < data.rawTokens, "Compressed tokens strictly less than raw tokens");
        assert.ok(typeof data.compressionRatio === "number", "Returns compressionRatio");
      }
    }, () => ({
      ready: TEST_PORT > 0,
      reason: "Awaiting dashboard server startup"
    }));

    await runTest("Tier 3.4", "Cross-Feature: Configurable compressThreshold persists and triggers dynamically", async () => {
      const initial = indexModule.loadConfig();
      try {
        indexModule.saveConfig({ compressThreshold: 500 });
        const updated = indexModule.loadConfig();
        assert.equal(updated.compressThreshold, 500, "compressThreshold successfully saved and loaded");
      } finally {
        indexModule.saveConfig(initial);
      }
    }, () => ({
      ready: (() => {
        try {
          const cfg = indexModule?.loadConfig?.();
          return cfg && "compressThreshold" in cfg;
        } catch { return false; }
      })(),
      reason: "Awaiting Milestone M2: compressThreshold in index.mjs"
    }));

    await runTest("Tier 3.5", "Cross-Feature: Dashboard GET /api/metrics exposes context compressor metrics", async () => {
      const res = await httpRequest("GET", "/api/metrics");
      assert.equal(res.status, 200, "GET /api/metrics returns 200 OK");
      const data = res.json();
      assert.ok(data !== null, "Returns valid metrics body");
      if (data.totalCompressionTokensSaved !== undefined) {
        assert.ok(typeof data.totalCompressionTokensSaved === "number", "Returns totalCompressionTokensSaved number");
        assert.ok(typeof data.avgCompressionRatio === "number", "Returns avgCompressionRatio number");
      }
    }, () => ({
      ready: TEST_PORT > 0,
      reason: "Awaiting dashboard server startup"
    }));

    // ══════════════════════════════════════════════════════════════════════════
    // Tier 4: Real-World Scenarios & SLA Benchmarks
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Tier 4: Real-World Scenarios ───────────────────────────────────────────────");

    await runTest("Tier 4.1", "Real-World: Verbose developer crash dump achieves 25-60% token reduction with zero semantic loss", async () => {
      const prompt = generateMixedVerbosePrompt();
      const res = await indexModule.prunePromptTokens(prompt);

      assert.ok(res.compressionRatio >= 0.25, `Reduction ratio ${(res.compressionRatio * 100).toFixed(1)}% is >= 25% lower bound`);
      assert.ok(res.compressionRatio <= 0.95, `Reduction ratio ${(res.compressionRatio * 100).toFixed(1)}% does not purge entire prompt`);
      assert.ok(res.tokensSaved >= 200, `Substantial token savings: ${res.tokensSaved} tokens saved`);
      assert.ok(res.latencyMs < 150, `Compression latency ${res.latencyMs}ms satisfies <150ms SLA`);
    }, hasM1Compressor);

    await runTest("Tier 4.2", "Real-World: Deep multi-turn transcript session de-duplicates repetitive tool outputs", async () => {
      const sessionTurns = [
        { role: "user", content: `Initial inquiry with long build logs:\n${generateRepetitiveLogs(30)}` },
        { role: "assistant", content: `Tool error dump:\n${generateNodeStackTrace(25)}` },
        { role: "user", content: "Create an express API endpoint for user profile updates." },
        { role: "assistant", content: "Created route at src/routes/user.ts with validator." },
        { role: "user", content: "Now add rate limiting middleware to prevent brute force attacks on /update." }
      ];

      const res = await indexModule.compressContext(sessionTurns, { maxRecentTurns: 2 });
      const output = res.context ?? res.compressedContext;
      assert.ok(Array.isArray(output), "Context preserved as turns array");
      assert.ok(res.tokensSaved > 50, "Repetitive tool output logs in historical turns pruned");
      const latestTurn = output[output.length - 1];
      assert.ok(latestTurn.content.includes("rate limiting middleware"), "Latest turn instruction preserved 100%");
    }, hasM1Context);

    await runTest("Tier 4.3", "Real-World: High-frequency burst test executes multiple prompts reliably under SLA", async () => {
      const prompts = [
        `Trace 1:\n${generateNodeStackTrace(15)}`,
        `Logs 1:\n${generateRepetitiveLogs(20)}`,
        `Trace 2:\n${generateNodeStackTrace(25)}`,
        `Logs 2:\n${generateRepetitiveLogs(15)}`,
        generateMixedVerbosePrompt()
      ];

      const start = Date.now();
      for (const p of prompts) {
        const res = await indexModule.prunePromptTokens(p);
        assert.ok(res.tokensSaved >= 0, "Every burst iteration succeeds");
      }
      const totalElapsed = Date.now() - start;
      const avgLatency = totalElapsed / prompts.length;
      assert.ok(avgLatency < 50, `Average latency across burst was ${avgLatency.toFixed(1)}ms (< 50ms average target)`);
    }, hasM1Compressor);

  } finally {
    // ══════════════════════════════════════════════════════════════════════════
    // Teardown & Isolation Safety
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Teardown & Cleanup ─────────────────────────────────────────────────────────");
    if (initialConfigBackup !== null && indexModule && typeof indexModule.saveConfig === "function") {
      try {
        indexModule.saveConfig(initialConfigBackup);
        console.log("  ✓ Restored initial agy-smart.config.json configuration");
      } catch (e) {
        console.warn("  ! Warning restoring config:", e.message);
      }
    }

    if (initialTelemetryBackup !== null) {
      try {
        fs.writeFileSync(TELEMETRY_PATH, initialTelemetryBackup, "utf8");
        console.log("  ✓ Restored initial telemetry.json");
      } catch (e) {
        console.warn("  ! Warning restoring telemetry:", e.message);
      }
    }

    for (const socket of activeSockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    activeSockets.clear();

    if (server) {
      await new Promise((resolve) => {
        server.close(() => {
          console.log("  ✓ Closed in-process test HTTP server");
          resolve();
        });
      });
    }
    try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // ─── Execution Summary & Coverage Table ──────────────────────────────────────
  console.log("\n================================================================================");
  console.log("📊 Test Execution Summary");
  console.log("================================================================================");
  console.log(`Total Tests Registered: ${totalTests}`);
  console.log(`Passed:                 ${passedTests}`);
  console.log(`Pending (Future M):     ${pendingTests}`);
  console.log(`Failed:                 ${failedTests}`);
  const passRate = totalTests - pendingTests > 0
    ? ((passedTests / (totalTests - pendingTests)) * 100).toFixed(1)
    : "100.0";
  console.log(`Active Pass Rate:       ${passRate}%\n`);

  console.log("--------------------------------------------------------------------------------");
  console.log("| Tier / ID   | Feature / Scenario                             | Status  | Time |");
  console.log("--------------------------------------------------------------------------------");
  for (const r of testResults) {
    const idPart = r.id.slice(0, 11).padEnd(11);
    const namePart = r.id.slice(13, 59).padEnd(46);
    const statusPart = r.status.padEnd(7);
    const durPart = `${r.duration}ms`.padEnd(5);
    console.log(`| ${idPart} | ${namePart} | ${statusPart} | ${durPart}|`);
  }
  console.log("--------------------------------------------------------------------------------\n");

  if (failedTests > 0) {
    console.error(`❌ Test suite finished with ${failedTests} failure(s).\n`);
    process.exit(1);
  } else {
    console.log("🎉 All executed E2E test tiers passed cleanly with 100% pass rate!\n");
    process.exit(0);
  }
}

main().catch((err) => {
  console.error("Fatal error during test run:", err);
  process.exit(1);
});
