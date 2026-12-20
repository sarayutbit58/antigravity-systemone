#!/usr/bin/env node
/**
 * test-adversarial.mjs - Adversarial Stress Test Suite for agy-smart
 *
 * Focus Areas:
 * 1. PiP mode DOM integrity and layout constraints (<320px width).
 * 2. Fallback polling behavior when SSE is aborted (socket abort, concurrent burst, server broadcast safety).
 * 3. Edge-case mathematical properties of calibrateSkills:
 *    - sample size < 3 (0, 1, 2)
 *    - FP ratio 100% (high hit rate vs low hit rate)
 *    - 0 hits (with and without near misses)
 *    - all skills maxed (curr = 2.0) & minned (curr = 0.1)
 *    - invalid / extreme values (NaN, Infinity, 5000+ logs)
 * 4. API endpoint resilience under hostile inputs.
 */

import assert from "node:assert/strict";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

import { createDashboardServer } from "./dashboard.mjs";
import { calibrateSkills, loadConfig, saveConfig } from "./index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let passed = 0;
let failed = 0;
const results = [];

async function test(name, fn) {
  const start = Date.now();
  try {
    await fn();
    const duration = Date.now() - start;
    console.log(`  ✓ [PASS] ${name} (${duration}ms)`);
    passed++;
    results.push({ name, status: "PASS", duration });
  } catch (err) {
    const duration = Date.now() - start;
    console.error(`  ✗ [FAIL] ${name} (${duration}ms)`);
    console.error(`    ↳ ${err.name}: ${err.message}`);
    failed++;
    results.push({ name, status: "FAIL", duration, error: err.message });
  }
}

// Helper: HTTP request on ephemeral server
function httpRequest(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders["Content-Type"]) {
      reqHeaders["Content-Type"] = "application/json";
    }
    if (payload !== null && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(`http://localhost:${port}${reqPath}`, {
      method,
      headers: reqHeaders,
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
    req.on("timeout", () => req.destroy(new Error(`Timeout: ${method} ${reqPath}`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

console.log("================================================================================");
console.log("🔥 Running Adversarial Stress Test Suite (challenger_2)");
console.log("================================================================================\n");

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 1: PiP Mode DOM Integrity and Layout Constraints (<320px)
// ══════════════════════════════════════════════════════════════════════════════
console.log("─── Section 1: PiP Mode DOM Integrity & Layout Constraints (<320px) ───────────");

await test("1.1 PiP DOM Elements completeness", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pip-test-"));
  const server = createDashboardServer({ brainDir: tmp });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;

  try {
    const res = await httpRequest(port, "GET", "/");
    assert.equal(res.status, 200);
    const html = res.body;

    // Required PiP container and toggle
    assert.ok(html.includes('id="pipWidget"'), "Missing #pipWidget container");
    assert.ok(html.includes('class="pip-overlay'), "Missing .pip-overlay class");
    assert.ok(html.includes('id="btnTogglePip"'), "Missing #btnTogglePip");
    assert.ok(html.includes('id="btnPipExpand"'), "Missing #btnPipExpand");

    // Required metric displays
    assert.ok(html.includes('id="pipActiveModel"'), "Missing #pipActiveModel element");
    assert.ok(html.includes('id="pipModelRate"'), "Missing #pipModelRate element");
    assert.ok(html.includes('id="pipEffortBadge"'), "Missing #pipEffortBadge element");
    assert.ok(html.includes('id="pipEffortConfidence"'), "Missing #pipEffortConfidence element");
    assert.ok(html.includes('id="pipCostSaved"'), "Missing #pipCostSaved element");
    assert.ok(html.includes('id="pipTokensSaved"'), "Missing #pipTokensSaved element");
    assert.ok(html.includes('id="pipSseStatus"'), "Missing #pipSseStatus element");

    // Zero-reload toggle function present
    assert.ok(html.includes("togglePipMode()"), "Missing togglePipMode() JS function");
    assert.ok(html.includes("localStorage.setItem('agy_pip_mode'"), "Missing localStorage persistence for PiP mode");
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("1.2 PiP Layout CSS constraint inspection (<320px width specification)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pip-css-"));
  const server = createDashboardServer({ brainDir: tmp });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;

  try {
    const res = await httpRequest(port, "GET", "/");
    const html = res.body;

    // Extract .pip-overlay CSS
    const pipCssMatch = html.match(/\.pip-overlay\s*\{([^}]+)\}/);
    assert.ok(pipCssMatch, "CSS class .pip-overlay must be defined");
    const cssRules = pipCssMatch[1];

    // Verify width is strictly < 320px
    const widthMatch = cssRules.match(/width:\s*(\d+)px/);
    assert.ok(widthMatch, "Width must be explicitly defined in px for .pip-overlay");
    const widthVal = parseInt(widthMatch[1], 10);
    assert.ok(widthVal < 320, `Widget width (${widthVal}px) must be strictly < 320px`);

    const maxWidthMatch = cssRules.match(/max-width:\s*(\d+)px/);
    if (maxWidthMatch) {
      const maxWidthVal = parseInt(maxWidthMatch[1], 10);
      assert.ok(maxWidthVal <= 320, `Widget max-width (${maxWidthVal}px) must not exceed 320px`);
    }

    // Stress inspection: Body padding in pip-mode
    const bodyPipMatch = html.match(/body\.pip-mode\s*\{([^}]+)\}/);
    assert.ok(bodyPipMatch, "CSS rule body.pip-mode must be defined");
    const bodyPipCss = bodyPipMatch[1];

    // Check if total box model width exceeds 320px on narrow viewports
    // width: 300px + padding: 12px (left + right = 24px) = 324px total outer requirement!
    const paddingMatch = bodyPipCss.match(/padding:\s*(\d+)px/);
    const bodyPadding = paddingMatch ? parseInt(paddingMatch[1], 10) * 2 : 0;
    const totalOuterWidth = widthVal + bodyPadding;

    if (totalOuterWidth > 320) {
      console.warn(`    ⚠️ [ADVERSARIAL FINDING] Potential viewport constraint leak: widget width (${widthVal}px) + body padding (${bodyPadding}px) = ${totalOuterWidth}px > 320px viewport limit`);
    }
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 2: Fallback Polling Behavior When SSE is Aborted
// ══════════════════════════════════════════════════════════════════════════════
console.log("\n─── Section 2: Fallback Polling Behavior When SSE is Aborted ───────────────────");

await test("2.1 Abrupt client SSE socket abort removes client cleanly from registry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sse-abort-"));
  const server = createDashboardServer({ brainDir: tmp });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;

  try {
    assert.equal(server.sseClients.size, 0, "Initial sseClients set must be empty");

    // Connect SSE client
    const clientReq = http.get(`http://localhost:${port}/api/events`, {
      headers: { Accept: "text/event-stream" }
    });
    clientReq.on("error", () => { /* ignore client side abort errors */ });

    await new Promise((resolve) => {
      clientReq.on("response", () => resolve());
    });

    // Verify client registered
    assert.equal(server.sseClients.size, 1, "Client must be registered in sseClients");

    // Abruptly destroy the socket without sending FIN
    clientReq.destroy();

    // Allow I/O loop to process socket closure
    await new Promise((r) => setTimeout(r, 60));

    // Client must be purged
    assert.equal(server.sseClients.size, 0, "Client must be deleted from sseClients on abort");
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("2.2 Server broadcasting while sockets are aborting does not throw unhandled exception", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sse-burst-"));
  const server = createDashboardServer({ brainDir: tmp });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;

  try {
    // Connect 20 simultaneous SSE clients
    const clients = [];
    const connectPromises = [];
    for (let i = 0; i < 20; i++) {
      const req = http.get(`http://localhost:${port}/api/events`, {
        headers: { Accept: "text/event-stream" }
      });
      req.on("error", () => { /* ignore client side abort errors */ });
      clients.push(req);
      connectPromises.push(new Promise((resolve) => req.on("response", resolve)));
    }

    // Wait for all 20 connections to open
    await Promise.all(connectPromises);
    assert.equal(server.sseClients.size, 20);

    // Concurrently destroy 10 clients while broadcasting 5 events
    const destroyPromises = clients.slice(0, 10).map((c) => {
      c.destroy();
    });

    // Immediate broadcasts during socket destruction
    for (let i = 0; i < 5; i++) {
      server.broadcastSSE("test_event", { burst: i, timestamp: Date.now() });
    }

    await new Promise((r) => setTimeout(r, 100));

    // Remaining clients should still be intact (around 10)
    assert.ok(server.sseClients.size <= 10, "Dead sockets must be purged");

    // Destroy the rest
    clients.slice(10).forEach((c) => c.destroy());
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(server.sseClients.size, 0, "All aborted sockets must be purged");

    // Server must still respond to subsequent standard requests
    const res = await httpRequest(port, "GET", "/api/metrics");
    assert.equal(res.status, 200, "Server must remain fully healthy");
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("2.3 Client JS onerror triggers fallback polling interval and status badge update", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sse-fallback-js-"));
  const server = createDashboardServer({ brainDir: tmp });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;

  try {
    const res = await httpRequest(port, "GET", "/");
    const html = res.body;

    // Verify polling interval configuration in client JS
    assert.ok(html.includes("setInterval(fetchMetrics, 2000)"), "Polling fallback must be 2000ms interval");
    assert.ok(html.includes("startPollingFallback"), "Missing startPollingFallback function");
    assert.ok(html.includes("stopPollingFallback"), "Missing stopPollingFallback function");

    // Verify onerror hook sets fallback
    assert.ok(html.includes("sseSource.onerror"), "Missing sseSource.onerror handler");
    assert.ok(html.includes("updateSseStatus(false)"), "onerror must update SSE status to disconnected");

    // Verify status badges update to POLL state
    assert.ok(html.includes("Polling (2s)"), "Badge text must indicate 2s polling fallback");
    assert.ok(html.includes("pipStatus.textContent = connected ? 'LIVE' : 'POLL'"), "PiP widget badge must toggle between LIVE and POLL");
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 3: Edge-Case Mathematical Properties of calibrateSkills
// ══════════════════════════════════════════════════════════════════════════════
console.log("\n─── Section 3: Edge-Case Mathematical Properties of calibrateSkills ────────────");

await test("3.1 Sample size < 3 (N = 0, 1, 2) returns delta: 0, unchanged weights, and exact reasons", async () => {
  const currentWeights = { "docker-expert": 1.4, "kubernetes-architect": 0.8 };

  // N = 0 with explicit options.skills
  const res0Explicit = calibrateSkills([], currentWeights, { threshold: 0.5, skills: Object.keys(currentWeights) });
  assert.equal(res0Explicit.totalEvaluated, 0);
  assert.equal(res0Explicit.skillWeights["docker-expert"], 1.4);
  assert.equal(res0Explicit.skillWeights["kubernetes-architect"], 0.8);
  assert.equal(res0Explicit.deltas["docker-expert"].delta, 0.0);
  assert.equal(res0Explicit.deltas["docker-expert"].reason, "No telemetry data recorded yet");
  assert.equal(res0Explicit.stats.unchanged, Object.keys(currentWeights).length);

  // N = 0 without options.skills (auto-discovers installed catalog)
  const res0Default = calibrateSkills([], currentWeights, { threshold: 0.5 });
  assert.equal(res0Default.totalEvaluated, 0);
  assert.ok(Object.keys(res0Default.skillWeights).length >= 50, "Auto-discovers installed skill catalog");
  assert.equal(res0Default.deltas["docker-expert"].delta, 0.0);
  assert.equal(res0Default.deltas["docker-expert"].reason, "No telemetry data recorded yet");

  // N = 1
  const log1 = [{
    matchedSkills: ["docker-expert"],
    probabilities: { "docker-expert": 0.99 }
  }];
  const res1 = calibrateSkills(log1, currentWeights, { threshold: 0.5 });
  assert.equal(res1.totalEvaluated, 1);
  assert.equal(res1.deltas["docker-expert"].delta, 0.0);
  assert.equal(res1.deltas["docker-expert"].reason, "Insufficient telemetry samples (< 3) for calibration");

  // N = 2
  const log2 = [
    { matchedSkills: ["docker-expert"], probabilities: { "docker-expert": 0.99 } },
    { matchedSkills: ["docker-expert"], probabilities: { "docker-expert": 0.95 } }
  ];
  const res2 = calibrateSkills(log2, currentWeights, { threshold: 0.5 });
  assert.equal(res2.totalEvaluated, 2);
  assert.equal(res2.deltas["docker-expert"].delta, 0.0);
  assert.equal(res2.deltas["docker-expert"].reason, "Insufficient telemetry samples (< 3) for calibration");
});

await test("3.2 FP ratio 100% under high hit-rate triggers severe dampening (delta < 0)", async () => {
  // 15 logs, docker-expert triggers in 10 of them with borderline probability: P in [threshold, threshold + 0.15)
  // threshold = 0.50, prob = 0.55 (borderline FP proxy)
  const threshold = 0.50;
  const logs = [];
  for (let i = 0; i < 15; i++) {
    if (i < 10) {
      logs.push({
        matchedSkills: ["docker-expert"],
        probabilities: { "docker-expert": 0.55 } // 0.55 < 0.50 + 0.15 => borderline
      });
    } else {
      logs.push({
        matchedSkills: [],
        probabilities: { "docker-expert": 0.10 }
      });
    }
  }

  const res = calibrateSkills(logs, { "docker-expert": 1.5 }, { threshold });
  const deltaInfo = res.deltas["docker-expert"];

  assert.equal(deltaInfo.metrics.hits, 10);
  assert.equal(deltaInfo.metrics.fpRatio, 1.0, "FP ratio must be exactly 100%");
  assert.ok(deltaInfo.delta < 0, `Delta must be negative for 100% FP over-triggering, got: ${deltaInfo.delta}`);
  assert.ok(deltaInfo.recommended < 1.5, `Recommended weight must be dampened below 1.5, got: ${deltaInfo.recommended}`);
  assert.ok(deltaInfo.reason.includes("Over-triggering"), `Reason must report over-triggering: ${deltaInfo.reason}`);
  assert.equal(res.stats.dampened, 1);
});

await test("3.3 Zero hits (0 hits across 100 logs) preserves stability and tests near-miss boost", async () => {
  // Case A: 0 hits, 0 near-misses
  const logsNoHits = [];
  for (let i = 0; i < 20; i++) {
    logsNoHits.push({
      matchedSkills: ["other-skill"],
      probabilities: { "nosql-expert": 0.05 }
    });
  }

  const resA = calibrateSkills(logsNoHits, { "nosql-expert": 1.0 }, { threshold: 0.5 });
  const itemA = resA.deltas["nosql-expert"];
  assert.equal(itemA.metrics.hits, 0);
  assert.equal(itemA.metrics.hitRate, 0);
  assert.equal(itemA.metrics.fpRatio, 0, "No division by zero: fpRatio must be 0");
  assert.equal(itemA.metrics.scr, 0, "No division by zero: scr must be 0");
  assert.equal(itemA.delta, 0.0, "Delta must be 0 for inactive skill without near misses");
  assert.equal(itemA.recommended, 1.0);

  // Case B: 0 hits, but 5 near-misses (P in [threshold - 0.15, threshold) = [0.35, 0.50))
  const logsNearMisses = [];
  for (let i = 0; i < 20; i++) {
    if (i < 5) {
      logsNearMisses.push({
        matchedSkills: [],
        probabilities: { "nosql-expert": 0.45 } // Near miss: 0.45 in [0.35, 0.50)
      });
    } else {
      logsNearMisses.push({
        matchedSkills: [],
        probabilities: { "nosql-expert": 0.05 }
      });
    }
  }

  const resB = calibrateSkills(logsNearMisses, { "nosql-expert": 1.0 }, { threshold: 0.5 });
  const itemB = resB.deltas["nosql-expert"];
  assert.equal(itemB.metrics.hits, 0);
  assert.equal(itemB.metrics.nearMisses, 5);
  assert.ok(itemB.delta > 0, `Skill with near-misses must receive positive delta boost, got: ${itemB.delta}`);
  assert.ok(itemB.recommended > 1.0, `Recommended weight must increase, got: ${itemB.recommended}`);
  assert.ok(itemB.reason.includes("Near-threshold suppressed"), `Reason must indicate suppression: ${itemB.reason}`);
});

await test("3.4 Boundary clamping with all skills maxed (2.0) and minned (0.1)", async () => {
  // Case A: Skill already at 2.0 receives strong triggers (specialist boost)
  const specialistLogs = [];
  for (let i = 0; i < 20; i++) {
    specialistLogs.push({
      matchedSkills: ["docker-expert"],
      probabilities: { "docker-expert": 0.95 } // Strong hit >= threshold + 0.20
    });
  }

  const resMax = calibrateSkills(specialistLogs, { "docker-expert": 2.0 }, { threshold: 0.5 });
  const itemMax = resMax.deltas["docker-expert"];
  assert.equal(itemMax.recommended, 2.0, "Maxed skill must not exceed 2.0 clamp boundary");
  assert.ok(itemMax.recommended <= 2.0, "Recommended must not exceed 2.0");
  assert.equal(itemMax.delta, 0.0, "Effective delta from 2.0 to 2.0 must be 0.0");

  // Case B: Skill already at 0.1 receives heavy dampening
  const badLogs = [];
  for (let i = 0; i < 20; i++) {
    badLogs.push({
      matchedSkills: ["docker-expert"],
      probabilities: { "docker-expert": 0.55 } // Borderline over-triggering
    });
  }

  const resMin = calibrateSkills(badLogs, { "docker-expert": 0.1 }, { threshold: 0.5 });
  const itemMin = resMin.deltas["docker-expert"];
  assert.equal(itemMin.recommended, 0.1, "Minned skill must not drop below 0.1 clamp boundary");
  assert.ok(itemMin.recommended >= 0.1, "Recommended must be at least 0.1");
  assert.equal(itemMin.delta, 0.0, "Effective delta from 0.1 to 0.1 must be 0.0");
});

await test("3.5 Resilience to extreme inputs (NaN, Infinity, negative values, and 5000 logs stress test)", async () => {
  // Malformed weights
  const crazyWeights = {
    "skill-nan": NaN,
    "skill-inf": Infinity,
    "skill-neg": -99.9,
    "skill-huge": 999999.0,
    "skill-str": "invalid"
  };

  const logs = [
    { matchedSkills: ["skill-nan"], probabilities: { "skill-nan": 0.9 } },
    { matchedSkills: ["skill-nan"], probabilities: { "skill-nan": 0.85 } },
    { matchedSkills: ["skill-nan"], probabilities: { "skill-nan": 0.88 } }
  ];

  const res = calibrateSkills(logs, crazyWeights, { threshold: 0.5 });
  for (const [skill, weight] of Object.entries(res.skillWeights)) {
    assert.ok(Number.isFinite(weight), `Weight for ${skill} must be finite number, got: ${weight}`);
    assert.ok(weight >= 0.1 && weight <= 2.0, `Weight ${weight} must be clamped to [0.1, 2.0]`);
  }

  // Large dataset stress test: 5,000 logs with 55 skills
  const largeLogs = [];
  for (let i = 0; i < 5000; i++) {
    largeLogs.push({
      matchedSkills: i % 2 === 0 ? ["docker-expert", "sql-pro"] : ["kubernetes-architect"],
      probabilities: {
        "docker-expert": 0.4 + (i % 50) / 100,
        "sql-pro": 0.7,
        "kubernetes-architect": 0.6
      }
    });
  }

  const startBench = Date.now();
  const benchRes = calibrateSkills(largeLogs, { "docker-expert": 1.0 }, { threshold: 0.5 });
  const benchDuration = Date.now() - startBench;
  assert.equal(benchRes.totalEvaluated, 5000);
  assert.ok(benchDuration < 500, `Calibrating 5,000 logs took ${benchDuration}ms (must be < 500ms)`);
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 4: API Endpoint Hostile Input Resilience
// ══════════════════════════════════════════════════════════════════════════════
console.log("\n─── Section 4: API Endpoint Hostile Input Resilience ───────────────────────────");

await test("4.1 POST /api/config/calibrate with malformed JSON body returns 400 Bad Request", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "api-stress-"));
  const server = createDashboardServer({ brainDir: tmp });
  await new Promise((res) => server.listen(0, res));
  const port = server.address().port;

  try {
    const res = await httpRequest(port, "POST", "/api/config/calibrate", "{ broken json content...", {
      "Content-Type": "application/json"
    });

    if (res.status === 500) {
      throw new Error(`Server returned 500 Internal Server Error instead of 400 Bad Request for malformed JSON`);
    }
    assert.equal(res.status, 400, `Malformed JSON should return 400 Bad Request, got: ${res.status}`);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log("\n================================================================================");
console.log(`📊 Adversarial Stress Test Summary: ${passed} Passed, ${failed} Failed`);
console.log("================================================================================");

if (failed > 0) {
  process.exitCode = 1;
}
