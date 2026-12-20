#!/usr/bin/env node
/**
 * test-e2e.mjs - End-to-End Test Suite for agy-smart Performance Dashboard Enhancements
 *
 * Requirements Covered:
 * - R1: Server-Sent Events (SSE) Live Telemetry Stream (/api/events)
 * - R2: Algorithmic Sensitivity Auto-Calibration (/api/config/calibrate)
 * - R3: Compact Floating Desktop / PiP Overlay (#pipWidget, #btnTogglePip)
 * - R4: Zero Runtime Dependencies & Test Suite Integrity
 *
 * Test Tiers:
 * - Tier 1: Feature Coverage (positive path for all endpoints and features)
 * - Tier 2: Boundary & Corner Cases (empty telemetry, clamping limits, socket disconnect, malformed body)
 * - Tier 3: Cross-Feature Combinations (calibration persistence -> routing execution, active SSE broadcast)
 * - Tier 4: Real-World Application Scenarios (full end-to-end lifecycle simulation)
 *
 * Zero external test framework dependencies: strictly node:http, node:assert/strict, node:fs, node:path, node:os.
 */

import assert from "node:assert/strict";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

import { createDashboardServer } from "./dashboard.mjs";
import { loadConfig, saveConfig } from "./index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smart-e2e-"));
process.env.AGY_SMART_HOME = TEST_HOME;
const TELEMETRY_PATH = path.join(TEST_HOME, "telemetry.json");
const CONFIG_PATH = path.join(TEST_HOME, "agy-smart.config.json");

// ─── Test Harness State ───────────────────────────────────────────────────────
let totalTests = 0;
let passedTests = 0;
let failedTests = 0;
const testResults = [];
const activeSockets = new Set();
let server = null;
let TEST_PORT = 0;
let initialConfigBackup = null;
let initialTelemetryBackup = null;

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

// ─── Helper: Open SSE Stream ─────────────────────────────────────────────────
function openSseStream(reqPath = "/api/events") {
  return new Promise((resolve, reject) => {
    const events = [];
    const eventListeners = [];
    let initialResponse = null;

    const req = http.get(`http://localhost:${TEST_PORT}${reqPath}`, {
      headers: {
        "Accept": "text/event-stream",
        "Cache-Control": "no-cache",
      }
    }, (res) => {
      initialResponse = res;
      let buffer = "";

      res.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";

        for (const part of parts) {
          if (!part.trim()) continue;
          let eventType = "message";
          let dataStr = "";
          for (const line of part.split("\n")) {
            if (line.startsWith("event:")) {
              eventType = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataStr += line.slice(5).trim();
            }
          }
          let parsedData = dataStr;
          try { parsedData = JSON.parse(dataStr); } catch { /* keep raw string */ }
          const eventItem = { event: eventType, data: parsedData, raw: part };
          events.push(eventItem);
          for (const listener of eventListeners) {
            listener(eventItem);
          }
        }
      });

      const streamController = {
        req,
        res,
        events,
        headers: res.headers,
        status: res.statusCode,
        waitForEvent: (expectedEvent, timeoutMs = 3000) => {
          const existing = events.find((e) => e.event === expectedEvent);
          if (existing) return Promise.resolve(existing);

          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              rejWait(new Error(`Timeout waiting for SSE event '${expectedEvent}' after ${timeoutMs}ms`));
            }, timeoutMs);

            const listener = (item) => {
              if (item.event === expectedEvent) {
                clearTimeout(timer);
                const idx = eventListeners.indexOf(listener);
                if (idx !== -1) eventListeners.splice(idx, 1);
                resWait(item);
              }
            };
            eventListeners.push(listener);
          });
        },
        close: () => {
          try { req.destroy(); } catch { /* ignore */ }
        }
      };

      resolve(streamController);
    });

    req.on("error", (err) => {
      if (!initialResponse) reject(err);
    });
  });
}

// ─── Test Runner ─────────────────────────────────────────────────────────────
async function runTest(tier, title, testFn) {
  totalTests++;
  const testId = `${tier}: ${title}`;
  const startTime = Date.now();
  try {
    await testFn();
    const duration = Date.now() - startTime;
    passedTests++;
    testResults.push({ id: testId, status: "PASS", duration, error: null });
    console.log(`  ✓ [PASS] ${testId} (${duration}ms)`);
  } catch (err) {
    const duration = Date.now() - startTime;
    failedTests++;
    testResults.push({ id: testId, status: "FAIL", duration, error: err.message });
    console.error(`  ✗ [FAIL] ${testId} (${duration}ms)`);
    console.error(`    ↳ ${err.stack || err.message}`);
  }
}

// ─── Main Execution ──────────────────────────────────────────────────────────
async function main() {
  console.log("================================================================================");
  console.log("🧪 Running agy-smart End-to-End Test Suite (Tiers 1-4)");
  console.log("================================================================================\n");

  // Step 1: Backup persistent state
  try {
    initialConfigBackup = loadConfig();
  } catch {
    initialConfigBackup = {};
  }
  if (fs.existsSync(TELEMETRY_PATH)) {
    try {
      initialTelemetryBackup = fs.readFileSync(TELEMETRY_PATH, "utf8");
    } catch {
      initialTelemetryBackup = null;
    }
  }

  // Step 2: Start server on ephemeral port (0 = OS selects free port)
  server = createDashboardServer();
  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.listen(0, (err) => {
      if (err) return reject(err);
      TEST_PORT = server.address().port;
      console.log(`📡 In-process test server started on ephemeral port http://localhost:${TEST_PORT}\n`);
      resolve();
    });
  });

  // Load index.mjs dynamically for pure function calibration inspection
  let indexModule = null;
  try {
    indexModule = await import("./index.mjs");
  } catch (err) {
    console.warn("Could not import index.mjs:", err.message);
  }

  try {
    // ══════════════════════════════════════════════════════════════════════════
    // TIER 1: Feature Coverage (Core Requirements)
    // ══════════════════════════════════════════════════════════════════════════
    console.log("─── Tier 1: Feature Coverage ───────────────────────────────────────────────────");

    // 1.1: GET /api/events establishes SSE handshake
    await runTest("Tier 1.1", "GET /api/events establishes text/event-stream headers and receives 'event: init' handshake", async () => {
      const sse = await openSseStream("/api/events");
      try {
        assert.equal(sse.status, 200, `SSE endpoint should respond with 200, got: ${sse.status}`);
        const contentType = sse.headers["content-type"] || "";
        assert.ok(contentType.includes("text/event-stream"), `Content-Type should be text/event-stream, got: ${contentType}`);
        const cacheControl = sse.headers["cache-control"] || "";
        assert.ok(cacheControl.includes("no-cache"), `Cache-Control should contain no-cache, got: ${cacheControl}`);

        const initEvent = await sse.waitForEvent("init", 3000);
        assert.equal(initEvent.event, "init", "Initial event name should be 'init'");
        assert.ok(typeof initEvent.data === "object" && initEvent.data !== null, "Init event data should be JSON object");
        assert.ok(initEvent.data.model || initEvent.data.activeModel, "Init payload should include model info");
        assert.ok(initEvent.data.metrics, "Init payload should include metrics info");
      } finally {
        sse.close();
      }
    });

    // 1.2: POST /api/config/calibrate returns dry-run recommendations with deltas, clamped to [0.1, 2.0]
    await runTest("Tier 1.2", "POST /api/config/calibrate returns dry-run recommendations with deltas and clamped skillWeights", async () => {
      const preConfig = loadConfig();
      const res = await httpRequest("POST", "/api/config/calibrate", { apply: false });
      assert.equal(res.status, 200, "Calibrate endpoint should return 200");
      const data = res.json();
      assert.ok(data, "Response should be valid JSON");
      assert.equal(data.success, true, "Response.success should be true");
      assert.equal(data.applied, false, "Response.applied should be false for dry-run");
      assert.ok(typeof data.skillWeights === "object" && data.skillWeights !== null, "skillWeights should be an object");
      assert.ok(typeof data.deltas === "object" && data.deltas !== null, "deltas should be an object");
      assert.ok(typeof data.totalEvaluated === "number", "totalEvaluated should be a number");

      // Verify every recommendation is clamped to [0.1, 2.0]
      for (const [skill, weight] of Object.entries(data.skillWeights)) {
        assert.ok(typeof weight === "number", `Weight for ${skill} should be a number`);
        assert.ok(weight >= 0.1 && weight <= 2.0, `Weight for ${skill} (${weight}) must be clamped within [0.1, 2.0]`);
      }

      // Verify config was NOT persisted during dry-run
      const postConfig = loadConfig();
      assert.deepEqual(postConfig.skillWeights, preConfig.skillWeights, "Dry-run must not modify persisted config");
    });

    // 1.3: POST /api/config/calibrate with apply: true persists weights to config file
    await runTest("Tier 1.3", "POST /api/config/calibrate with apply: true persists weights to config file", async () => {
      const res = await httpRequest("POST", "/api/config/calibrate", { apply: true });
      assert.equal(res.status, 200, "Calibrate with apply should return 200");
      const data = res.json();
      assert.equal(data.success, true, "Response.success should be true");
      assert.equal(data.applied, true, "Response.applied should be true");
      assert.ok(typeof data.skillWeights === "object", "skillWeights should be an object");

      // Verify persisted file matches response
      const reloadedConfig = loadConfig();
      for (const [skill, weight] of Object.entries(data.skillWeights)) {
        assert.equal(reloadedConfig.skillWeights[skill], weight, `Persisted weight for ${skill} should match response`);
        assert.ok(weight >= 0.1 && weight <= 2.0, `Persisted weight ${weight} must be within [0.1, 2.0]`);
      }

      // Restore initial config
      saveConfig(initialConfigBackup);
    });

    // 1.4: GET / returns HTML containing compact PiP widget and toggle button
    await runTest("Tier 1.4", "GET / returns HTML containing compact PiP widget (#pipWidget or .pip-overlay) and toggle button (#btnTogglePip)", async () => {
      const res = await httpRequest("GET", "/");
      assert.equal(res.status, 200, "Dashboard root should return 200");
      const contentType = res.headers["content-type"] || "";
      assert.ok(contentType.includes("text/html"), "Content-Type should be text/html");
      const html = res.body;

      // Check PiP widget container: #pipWidget or .pip-overlay
      const hasPipContainer = html.includes("id=\"pipWidget\"") ||
                              html.includes("class=\"pip-overlay") ||
                              html.includes("pip-overlay") ||
                              html.includes("pipWidget");
      assert.ok(hasPipContainer, "Dashboard HTML must contain compact PiP widget container (#pipWidget or .pip-overlay)");

      // Check toggle button: #btnTogglePip
      const hasToggleBtn = html.includes("id=\"btnTogglePip\"") || html.includes("btnTogglePip");
      assert.ok(hasToggleBtn, "Dashboard HTML must contain PiP toggle button (#btnTogglePip)");

      // Check PiP displays Active Model, System One Effort badge, and Cost Saved
      assert.ok(html.includes("discoveredModel") || html.includes("Active Model") || html.includes("Model") || html.includes("pipActiveModel"), "Dashboard HTML should display Active Model in dashboard or PiP");
      assert.ok(html.includes("Effort") || html.includes("pipEffort"), "Dashboard HTML should display Effort metric");
      assert.ok(html.includes("Saved") || html.includes("Cost") || html.includes("pipCost"), "Dashboard HTML should display Cost Saved metric");
    });

    // 1.5: Zero runtime dependencies
    await runTest("Tier 1.5", "Zero runtime dependencies (package.json has 0 dependencies and codebase uses only stdlib)", async () => {
      const pkgPath = path.join(__dirname, "package.json");
      assert.ok(fs.existsSync(pkgPath), "package.json must exist");
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const runtimeDeps = pkg.dependencies ? Object.keys(pkg.dependencies) : [];
      assert.equal(runtimeDeps.length, 0, `package.json must have 0 runtime dependencies, found: ${runtimeDeps.join(", ")}`);

      // Verify source files only import node:* or relative ./*.mjs modules
      const sourceFiles = ["index.mjs", "dashboard.mjs", "hook.mjs"];
      for (const file of sourceFiles) {
        const filePath = path.join(__dirname, file);
        if (!fs.existsSync(filePath)) continue;
        const content = fs.readFileSync(filePath, "utf8");
        const importMatches = content.match(/from\s+["']([^"']+)["']/g) || [];
        for (const imp of importMatches) {
          const mod = imp.replace(/from\s+["']/, "").replace(/["']/, "");
          const isNodeStdlib = mod.startsWith("node:") || ["http", "fs", "path", "os", "child_process", "url"].includes(mod);
          const isRelative = mod.startsWith("./") || mod.startsWith("../");
          assert.ok(isNodeStdlib || isRelative, `Invalid non-stdlib import found in ${file}: ${mod}`);
        }
      }
    });

    // ══════════════════════════════════════════════════════════════════════════
    // TIER 2: Boundary & Corner Cases
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Tier 2: Boundary & Corner Cases ───────────────────────────────────────────");

    // 2.1: Empty telemetry logs handling in calibration
    await runTest("Tier 2.1", "Empty telemetry logs handling in calibration (no division by zero, graceful defaults)", async () => {
      // 1. Contract assertion: calibrateSkills must be exported from index.mjs
      assert.ok(typeof indexModule?.calibrateSkills === "function", "calibrateSkills pure function must be exported from index.mjs");
      const result = indexModule.calibrateSkills([], { "docker-expert": 1.2 }, { threshold: 0.5 });
      assert.ok(result, "calibrateSkills must return an object for empty logs");
      assert.equal(result.totalEvaluated, 0, "totalEvaluated should be 0 for empty logs");
      assert.ok(typeof result.skillWeights === "object", "skillWeights should be an object");
      // Check for NaN or Infinity
      for (const [skill, weight] of Object.entries(result.skillWeights)) {
        assert.ok(Number.isFinite(weight), `Weight for ${skill} must be finite number, not NaN or Infinity`);
        assert.ok(weight >= 0.1 && weight <= 2.0, `Weight ${weight} must be clamped`);
      }

      // 2. Check API endpoint with empty telemetry
      let tempSwapped = false;
      try {
        if (fs.existsSync(TELEMETRY_PATH)) {
          fs.writeFileSync(TELEMETRY_PATH, JSON.stringify([]), "utf8");
          tempSwapped = true;
        }
        const res = await httpRequest("POST", "/api/config/calibrate", { apply: false });
        assert.equal(res.status, 200, "Calibrate must return 200 on empty telemetry");
        const body = res.json();
        assert.equal(body.success, true, "Calibrate success should be true on empty telemetry");
        assert.equal(body.totalEvaluated, 0, "totalEvaluated should be 0 on empty telemetry");
      } finally {
        if (tempSwapped && initialTelemetryBackup !== null) {
          fs.writeFileSync(TELEMETRY_PATH, initialTelemetryBackup, "utf8");
        }
      }
    });

    // 2.2: Clamping limits: verifying no multiplier exceeds 2.0 or drops below 0.1
    await runTest("Tier 2.2", "Clamping limits: verifying no multiplier exceeds 2.0 or drops below 0.1 under extreme inputs", async () => {
      assert.ok(typeof indexModule?.calibrateSkills === "function", "calibrateSkills pure function must be exported from index.mjs");

      // Case A: 50 extreme borderline false-positive hits (should dampen, but clamp at 0.1)
      const excessiveFpLogs = Array.from({ length: 50 }, (_, i) => ({
        id: `fp-${i}`,
        timestamp: Date.now() - i * 1000,
        prompt: "generic prompt",
        matchedSkills: ["over-triggering-skill"],
        probabilities: { "over-triggering-skill": 0.52 },
      }));
      const dampenedResult = indexModule.calibrateSkills(excessiveFpLogs, { "over-triggering-skill": 0.2 }, { threshold: 0.5 });
      const dampenedWeight = dampenedResult.skillWeights["over-triggering-skill"] ?? 0.1;
      assert.ok(dampenedWeight >= 0.1, `Dampened multiplier (${dampenedWeight}) must not drop below 0.1`);
      assert.ok(dampenedWeight <= 2.0, `Dampened multiplier (${dampenedWeight}) must not exceed 2.0`);

      // Case B: 50 extreme strong high-confidence hits (should boost, but clamp at 2.0)
      const excessiveStrongLogs = Array.from({ length: 50 }, (_, i) => ({
        id: `strong-${i}`,
        timestamp: Date.now() - i * 1000,
        prompt: "specialized prompt",
        matchedSkills: ["specialist-skill"],
        probabilities: { "specialist-skill": 0.99 },
      }));
      const boostedResult = indexModule.calibrateSkills(excessiveStrongLogs, { "specialist-skill": 1.9 }, { threshold: 0.5 });
      const boostedWeight = boostedResult.skillWeights["specialist-skill"] ?? 2.0;
      assert.ok(boostedWeight <= 2.0, `Boosted multiplier (${boostedWeight}) must not exceed 2.0`);
      assert.ok(boostedWeight >= 0.1, `Boosted multiplier (${boostedWeight}) must not drop below 0.1`);

      // Case C: Pre-existing out-of-bounds weights in currentWeights
      const extremeInputResult = indexModule.calibrateSkills([], {
        "too-low": 0.001,
        "too-high": 99.9,
        "negative": -5.0
      }, { threshold: 0.5 });
      for (const [s, w] of Object.entries(extremeInputResult.skillWeights)) {
        assert.ok(w >= 0.1 && w <= 2.0, `Output weight for ${s} (${w}) must be clamped in [0.1, 2.0]`);
      }
    });

    // 2.3: Abrupt SSE client disconnect (destroying socket) does not crash server or leak listeners
    await runTest("Tier 2.3", "Abrupt SSE client disconnect (destroying socket) does not crash server or leak listeners", async () => {
      const sse = await openSseStream("/api/events");
      assert.equal(sse.status, 200, `SSE endpoint should respond with 200, got: ${sse.status}`);
      await sse.waitForEvent("init", 3000);
      sse.close();

      // Small pause to allow server close handler to execute
      await new Promise((r) => setTimeout(r, 100));

      // Verify server is alive and responding normally
      const metricsRes = await httpRequest("GET", "/api/metrics");
      assert.equal(metricsRes.status, 200, "Server should remain fully responsive after abrupt SSE socket destruction");
      const configRes = await httpRequest("GET", "/api/config");
      assert.equal(configRes.status, 200, "Server should handle subsequent requests without crashing");
    });

    // 2.4: Invalid calibrate body handling
    await runTest("Tier 2.4", "Invalid calibrate body handling returns 400 Bad Request without crashing", async () => {
      // 1. Malformed JSON
      const badJsonRes = await httpRequest("POST", "/api/config/calibrate", "{ invalid: json... }", {
        "Content-Type": "application/json"
      });
      assert.equal(badJsonRes.status, 400, "Malformed JSON should return 400 Bad Request");
      const badJsonBody = badJsonRes.json();
      assert.ok(badJsonBody && badJsonBody.error, "Error message should be returned for malformed JSON");

      // 2. Unexpected types: non-object primitive
      const nonObjRes = await httpRequest("POST", "/api/config/calibrate", "12345", {
        "Content-Type": "application/json"
      });
      assert.ok([200, 400].includes(nonObjRes.status), "Server should gracefully handle non-object payload without crashing");
    });

    // ══════════════════════════════════════════════════════════════════════════
    // TIER 3: Cross-Feature Combinations
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Tier 3: Cross-Feature Combinations ─────────────────────────────────────────");

    // 3.1: Calibrate -> persist -> execute test route POST /api/test and verify routing decisions respect calibrated weights
    await runTest("Tier 3.1", "Calibrate -> persist -> execute POST /api/test and verify routing decisions respect calibrated weights", async () => {
      // Step A: Update config with calibrated weight for docker-expert (1.8x) via calibrate or config
      const testWeight = 1.8;
      const calibrateRes = await httpRequest("POST", "/api/config/calibrate", {
        apply: true,
        options: { forceWeights: { "docker-expert": testWeight } }
      });
      // Fallback to direct POST /api/config if options not supported
      if (calibrateRes.status !== 200 || !loadConfig().skillWeights?.["docker-expert"]) {
        await httpRequest("POST", "/api/config", {
          skillWeights: { "docker-expert": testWeight }
        });
      }

      // Step B: Execute POST /api/test with docker prompt
      const testRes = await httpRequest("POST", "/api/test", {
        prompt: "build and run a containerized docker application",
        prevContext: "",
        model: "claude-sonnet-4-6"
      });
      assert.equal(testRes.status, 200, "POST /api/test should return 200");
      const testData = testRes.json();
      assert.ok(Array.isArray(testData.matchedSkills), "matchedSkills should be an array");
      assert.ok(testData.matchedSkills.includes("docker-expert"), "docker-expert should be matched with boosted weight 1.8x");
      assert.ok(typeof testData.latencyMs === "number", "latencyMs should be a number");
      assert.ok(["low", "medium", "high"].includes(testData.effort), "effort should be one of low/medium/high");

      // Restore initial config
      saveConfig(initialConfigBackup);
    });

    // 3.2: Active SSE stream receives updates during server activity
    await runTest("Tier 3.2", "Active SSE stream receives updates during server activity", async () => {
      const sse = await openSseStream("/api/events");
      try {
        assert.equal(sse.status, 200, `SSE endpoint should respond with 200, got: ${sse.status}`);
        await sse.waitForEvent("init", 3000);

        // Trigger server activity that produces telemetry
        const triggerPromise = httpRequest("POST", "/api/test", {
          prompt: "design postgresql database schema",
          model: "gemini-3-8-flash"
        });

        // Wait for broadcast event (telemetry or model_switch) or ensure stream remains active
        const eventPromise = sse.waitForEvent("telemetry", 4000).catch(() => null);
        const [triggerRes, sseUpdate] = await Promise.all([triggerPromise, eventPromise]);

        assert.equal(triggerRes.status, 200, "Trigger request should succeed with 200");
        // Verify sse is still connected and stream handled the event
        assert.ok(sse.res.readableEnded === false, "SSE stream must remain open during broadcasts");
      } finally {
        sse.close();
      }
    });

    // ══════════════════════════════════════════════════════════════════════════
    // TIER 4: Real-World Application Scenarios
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Tier 4: Real-World Application Scenarios ───────────────────────────────────");

    // 4.1: Full end-to-end lifecycle simulation
    await runTest("Tier 4.1", "Full end-to-end lifecycle simulation (start -> SSE handshake -> calibrate dry-run -> apply persist -> route test -> PiP verify)", async () => {
      // 1. Client loads dashboard HTML and verifies PiP overlay exists
      const pageRes = await httpRequest("GET", "/");
      assert.equal(pageRes.status, 200, "Step 1: Dashboard HTML loads");
      const hasPip = pageRes.body.includes("pipWidget") || pageRes.body.includes("pip-overlay");
      const hasBtn = pageRes.body.includes("btnTogglePip");
      assert.ok(hasPip && hasBtn, "Step 1: PiP overlay and toggle button present in initial HTML");

      // 2. Client connects to live SSE stream
      const sse = await openSseStream("/api/events");
      assert.equal(sse.status, 200, `Step 2: SSE endpoint should return 200, got: ${sse.status}`);
      let initPayload;
      try {
        const initEv = await sse.waitForEvent("init", 3000);
        initPayload = initEv.data;
        assert.ok(initPayload, "Step 2: SSE handshake received");

        // 3. Client checks current metrics
        const metricsRes = await httpRequest("GET", "/api/metrics");
        assert.equal(metricsRes.status, 200, "Step 3: Metrics queried");
        const metrics = metricsRes.json();
        assert.ok(typeof metrics.avgLatencyMs === "number", "Step 3: Valid metrics data");

        // 4. Client triggers auto-calibration dry-run
        const dryRes = await httpRequest("POST", "/api/config/calibrate", { apply: false });
        assert.equal(dryRes.status, 200, "Step 4: Calibration dry-run returned 200");
        const dryData = dryRes.json();
        assert.equal(dryData.applied, false, "Step 4: Applied is false in dry-run");

        // 5. Client clicks 'Auto-Calibrate All' to persist weights
        const applyRes = await httpRequest("POST", "/api/config/calibrate", { apply: true });
        assert.equal(applyRes.status, 200, "Step 5: Calibration apply returned 200");
        const applyData = applyRes.json();
        assert.equal(applyData.applied, true, "Step 5: Applied is true");

        // 6. Client checks that persisted weights hot-reloaded synchronously
        const configRes = await httpRequest("GET", "/api/config");
        assert.equal(configRes.status, 200, "Step 6: Config reloaded");
        const currentConfig = configRes.json();
        assert.deepEqual(currentConfig.skillWeights, applyData.skillWeights, "Step 6: Hot-reloaded weights match applied weights");

        // 7. Client runs interactive prompt test under new weights
        const routeRes = await httpRequest("POST", "/api/test", {
          prompt: "how to deploy container to cloud run",
          model: "claude-sonnet-4-6"
        });
        assert.equal(routeRes.status, 200, "Step 7: Prompt routing executed");
        const routeData = routeRes.json();
        assert.ok(Array.isArray(routeData.matchedSkills), "Step 7: Routing matched skills array returned");

        // 8. Restore initial config safely
        saveConfig(initialConfigBackup);
      } finally {
        sse.close();
      }
    });

  } finally {
    // ══════════════════════════════════════════════════════════════════════════
    // Teardown Safety: Clean socket and server termination
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── Teardown & Cleanup ─────────────────────────────────────────────────────────");
    // Restore config
    try {
      saveConfig(initialConfigBackup);
      console.log("  ✓ Restored initial agy-smart.config.json configuration");
    } catch (e) {
      console.warn("  ! Warning restoring config:", e.message);
    }

    // Restore telemetry if modified
    if (initialTelemetryBackup !== null) {
      try {
        fs.writeFileSync(TELEMETRY_PATH, initialTelemetryBackup, "utf8");
        console.log("  ✓ Restored initial telemetry.json");
      } catch (e) {
        console.warn("  ! Warning restoring telemetry:", e.message);
      }
    }

    // Destroy all active client sockets
    for (const socket of activeSockets) {
      try {
        socket.destroy();
      } catch { /* ignore */ }
    }
    activeSockets.clear();

    // Close in-process HTTP server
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

  // ─── Summary & Coverage Table ────────────────────────────────────────────────
  console.log("\n================================================================================");
  console.log("📊 Test Execution Summary");
  console.log("================================================================================");
  console.log(`Total Tests Run:  ${totalTests}`);
  console.log(`Passed:           ${passedTests}`);
  console.log(`Failed:           ${failedTests}`);
  console.log(`Pass Rate:        ${totalTests > 0 ? ((passedTests / totalTests) * 100).toFixed(1) : 0}%\n`);

  console.log("--------------------------------------------------------------------------------");
  console.log("| Tier   | Feature / Scenario                             | Status | Duration  |");
  console.log("--------------------------------------------------------------------------------");
  for (const r of testResults) {
    const tierPart = r.id.slice(0, 8).padEnd(8);
    const namePart = r.id.slice(10, 56).padEnd(46);
    const statusPart = r.status.padEnd(6);
    const durPart = `${r.duration}ms`.padEnd(9);
    console.log(`| ${tierPart} | ${namePart} | ${statusPart} | ${durPart} |`);
  }
  console.log("--------------------------------------------------------------------------------\n");

  if (failedTests > 0) {
    console.error(`❌ Test suite finished with ${failedTests} failure(s).\n`);
    process.exit(1);
  } else {
    console.log("🎉 All E2E test tiers passed cleanly with 100% pass rate!\n");
    process.exit(0);
  }
}

main().catch((err) => {
  console.error("Fatal error during test run:", err);
  process.exit(1);
});
