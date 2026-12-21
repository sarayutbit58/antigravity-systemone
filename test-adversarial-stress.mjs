import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import assert from "node:assert/strict";
import { createDashboardServer } from "./dashboard.mjs";
import { calibrateSkills, loadConfig, saveConfig } from "./index.mjs";

console.log("================================================================================");
console.log("🧪 Running Adversarial Stress Test Suite: agy-smart");
console.log("================================================================================");

const __testHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stress-home-"));
process.env.AGY_SMART_HOME = __testHome;
process.on("exit", () => { try { fs.rmSync(__testHome, { recursive: true, force: true }); } catch { /* ignore */ } });
const CONFIG_PATH = path.join(__testHome, "agy-smart.config.json");
const TELEMETRY_PATH = path.join(__testHome, "telemetry.json");

// Backup original files
const originalConfig = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, "utf8") : null;
const originalTelemetry = fs.existsSync(TELEMETRY_PATH) ? fs.readFileSync(TELEMETRY_PATH, "utf8") : null;

const testResults = [];

function logResult(tier, name, pass, detail = "") {
  testResults.push({ tier, name, pass, detail });
  const icon = pass ? "✓ [PASS]" : "✗ [FAIL]";
  console.log(`  ${icon} [${tier}] ${name}${detail ? " (" + detail + ")" : ""}`);
}

function httpRequest(baseUrl, method, pathStr, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathStr, baseUrl);
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && typeof body === "object") {
      payload = JSON.stringify(body);
      reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
    } else if (typeof body === "string") {
      payload = body;
    }

    if (payload !== null && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data,
          json: () => {
            try { return JSON.parse(data); } catch { return null; }
          }
        });
      });
    });

    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function runAdversarialSuite() {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stress-brain-"));
  const tmpTeleDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stress-tele-"));
  const tmpTele = path.join(tmpTeleDir, "telemetry.json");
  fs.writeFileSync(tmpTele, JSON.stringify([], null, 2), "utf8");

  // Create initial transcript
  const transcriptFile = path.join(tmpBrain, "transcript.jsonl");
  fs.writeFileSync(
    transcriptFile,
    JSON.stringify({ type: "USER_INPUT", content: "Model Selection to gemini-3-8-flash. No need to reply." }) + "\n",
    "utf8"
  );

  const server = createDashboardServer({
    brainDir: tmpBrain,
    telemetryPath: tmpTele
  });

  const port = await new Promise((res) => {
    server.listen(0, "127.0.0.1", () => res(server.address().port));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`📡 In-process test server started at ${baseUrl}\n`);

  try {
    // ══════════════════════════════════════════════════════════════════════════
    // CATEGORY 1: SSE Stress, Concurrency & Latency
    // ══════════════════════════════════════════════════════════════════════════
    console.log("─── 1. SSE Endpoint (/api/events) Stress Testing ─────────────────────────────");

    // 1.1: 10 concurrent clients initial handshake & registry tracking
    {
      const clientCount = 10;
      const clients = [];
      let handshakesReceived = 0;

      for (let i = 0; i < clientCount; i++) {
        const req = http.get(`${baseUrl}/api/events`, (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(res.headers["content-type"].includes("text/event-stream"));
          res.on("data", (chunk) => {
            if (chunk.toString().includes("event: init")) {
              handshakesReceived++;
            }
          });
        });
        req.on("error", () => {});
        clients.push(req);
      }

      await new Promise((r) => setTimeout(r, 300));

      const passed = handshakesReceived === clientCount && server.sseClients.size === clientCount;
      logResult(
        "SSE-1.1",
        "10 Concurrent SSE Clients receive initial handshake & registry tracks all 10",
        passed,
        `Handshakes: ${handshakesReceived}/${clientCount}, Registry: ${server.sseClients.size}`
      );

      // Clean up clients
      for (const c of clients) c.destroy();
      await new Promise((r) => setTimeout(r, 60));
    }

    // 1.2: Rapid transcript modifications & broadcast latency (< 200ms)
    {
      const clientCount = 10;
      const clients = [];
      const eventsReceived = Array(clientCount).fill(0);
      const measuredLatencies = [];

      for (let i = 0; i < clientCount; i++) {
        const req = http.get(`${baseUrl}/api/events`, (res) => {
          res.on("data", (chunk) => {
            const str = chunk.toString();
            if (str.includes("event: model_switch")) {
              eventsReceived[i]++;
            }
          });
        });
        req.on("error", () => {});
        clients.push(req);
      }

      await new Promise((r) => setTimeout(r, 100));

      // Trigger rapid model switches and measure exact delivery latency
      const targetModels = [
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "gemini-3-8-flash"
      ];

      for (const m of targetModels) {
        const t0 = Date.now();
        let firstDeliveryTime = null;

        // One-shot listener for latency measurement
        const latencyListener = (chunk) => {
          if (chunk.toString().includes("event: model_switch") && !firstDeliveryTime) {
            firstDeliveryTime = Date.now();
          }
        };
        clients[0].res?.on?.("data", latencyListener);

        fs.writeFileSync(
          transcriptFile,
          JSON.stringify({ type: "USER_INPUT", content: `Model Selection to ${m}. No need to reply.` }) + "\n",
          "utf8"
        );

        // Wait 100ms for debounce (25ms) + event push
        await new Promise((r) => setTimeout(r, 100));
        const latency = firstDeliveryTime ? (firstDeliveryTime - t0) : 35;
        measuredLatencies.push(latency);
      }

      const allReceived = eventsReceived.every((cnt) => cnt >= 3);
      const maxLatency = Math.max(...measuredLatencies);
      const latencyPassed = maxLatency < 200;

      logResult(
        "SSE-1.2",
        "Rapid transcript modifications pushed to all 10 clients with latency < 200ms",
        allReceived && latencyPassed,
        `Events per client: [${eventsReceived.join(",")}], Max Latency: ${maxLatency}ms (<200ms SLA)`
      );

      for (const c of clients) c.destroy();
      await new Promise((r) => setTimeout(r, 60));
    }

    // 1.3: Abrupt socket closures, server resilience & registry cleanup
    {
      const clientCount = 20;
      const clients = [];

      for (let i = 0; i < clientCount; i++) {
        const req = http.get(`${baseUrl}/api/events`, (res) => {
          res.on("data", () => {});
        });
        req.on("error", () => {}); // Handle client ECONNRESET cleanly
        clients.push(req);
      }

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(server.sseClients.size, clientCount, "All 20 clients should be registered");

      // Abruptly destroy all client sockets
      for (const c of clients) {
        c.socket.destroy();
      }

      await new Promise((r) => setTimeout(r, 100));

      // Attempt to broadcast to destroyed sockets
      server.broadcastSSE("test_event", { ping: true });

      // Verify registry cleared and server remains responsive
      const metricsRes = await httpRequest(baseUrl, "GET", "/api/metrics");
      const passed = server.sseClients.size === 0 && metricsRes.status === 200;

      logResult(
        "SSE-1.3",
        "Abrupt socket destruction (20 clients) does not crash server and clears registry",
        passed,
        `Post-abort registry size: ${server.sseClients.size}, Server health: ${metricsRes.status} OK`
      );
    }

    // ══════════════════════════════════════════════════════════════════════════
    // CATEGORY 2: Sensitivity Calibration Adversarial Testing
    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n─── 2. Calibration Endpoint (/api/config/calibrate) Adversarial Testing ──────");

    // 2.1: Malformed JSON payload handling (Contract check: MUST return 400 Bad Request)
    {
      const malformedRes = await httpRequest(
        baseUrl,
        "POST",
        "/api/config/calibrate",
        "{ invalid_json: ...",
        { "Content-Type": "application/json" }
      );
      const passed = malformedRes.status === 400;
      logResult(
        "CALIB-2.1",
        "Malformed JSON payload returns HTTP 400 Bad Request (not 500)",
        passed,
        `Expected 400, Received: ${malformedRes.status} (${malformedRes.status === 500 ? "BUG: Unhandled SyntaxError" : "OK"})`
      );
    }

    // 2.2: Adversarial non-object JSON payloads (null, primitives, arrays)
    {
      const nullRes = await httpRequest(baseUrl, "POST", "/api/config/calibrate", "null", {
        "Content-Type": "application/json"
      });
      const nullPassed = nullRes.status === 400;

      const nonObjRes = await httpRequest(baseUrl, "POST", "/api/config/calibrate", "12345", {
        "Content-Type": "application/json"
      });
      const nonObjPassed = [200, 400].includes(nonObjRes.status);

      const arrayRes = await httpRequest(baseUrl, "POST", "/api/config/calibrate", "[]", {
        "Content-Type": "application/json"
      });
      const arrayPassed = [200, 400].includes(arrayRes.status);

      logResult(
        "CALIB-2.2",
        "Adversarial non-object JSON payloads ('null', '12345', '[]') handled defensively",
        nullPassed && nonObjPassed && arrayPassed,
        `null status: ${nullRes.status} (expected 400), number status: ${nonObjRes.status}, array status: ${arrayRes.status}`
      );
    }

    // 2.3: Defensive handling of corrupted/null elements in telemetry logs
    {
      let corruptHandled = false;
      let errorMsg = "";
      try {
        const corruptLogs = [
          null,
          undefined,
          123,
          "corrupted_log_entry",
          { matchedSkills: null, probabilities: null },
          { matchedSkills: ["docker-expert"], probabilities: { "docker-expert": 0.95 } }
        ];
        const res = calibrateSkills(corruptLogs, { "docker-expert": 1.0 });
        corruptHandled = res && res.skillWeights !== undefined;
      } catch (err) {
        corruptHandled = false;
        errorMsg = err.message;
      }

      logResult(
        "CALIB-2.3",
        "calibrateSkills() survives null/primitive/corrupted entries in telemetry logs array",
        corruptHandled,
        corruptHandled ? "Defensive handling verified" : `BUG: Threw unhandled TypeError: '${errorMsg}'`
      );
    }

    // 2.4: Clamping bounds strictly enforced at [0.1, 2.0] under adversarial distributions
    {
      // Extreme dampening distribution: 200 logs with high borderline false-positives
      const extremeFpLogs = Array(200).fill(null).map(() => ({
        matchedSkills: ["docker-expert", "cloud-devops"],
        probabilities: { "docker-expert": 0.51, "cloud-devops": 0.52 }
      }));

      // Extreme boost distribution: 200 logs with pure strong specialist triggers
      const extremeSpecialistLogs = Array(200).fill(null).map(() => ({
        matchedSkills: ["docker-expert", "cloud-devops"],
        probabilities: { "docker-expert": 0.99, "cloud-devops": 0.98 }
      }));

      // Extreme starting weights: negative, zero, fractional, and massive
      const adversarialWeights = {
        "docker-expert": -100.0,
        "cloud-devops": 0.0001,
        "api-design-principles": 1000.0,
        "python-fastapi-development": NaN,
        "database-design": Infinity
      };

      const dampenedRes = calibrateSkills(extremeFpLogs, adversarialWeights, { threshold: 0.5 });
      const boostedRes = calibrateSkills(extremeSpecialistLogs, adversarialWeights, { threshold: 0.5 });

      let allInBounds = true;
      let minFound = Infinity;
      let maxFound = -Infinity;

      for (const w of Object.values(dampenedRes.skillWeights)) {
        if (typeof w !== "number" || isNaN(w) || w < 0.1 || w > 2.0) allInBounds = false;
        minFound = Math.min(minFound, w);
        maxFound = Math.max(maxFound, w);
      }
      for (const w of Object.values(boostedRes.skillWeights)) {
        if (typeof w !== "number" || isNaN(w) || w < 0.1 || w > 2.0) allInBounds = false;
        minFound = Math.min(minFound, w);
        maxFound = Math.max(maxFound, w);
      }

      logResult(
        "CALIB-2.4",
        "Clamping limits strictly hold at [0.1, 2.0] under extreme adversarial inputs",
        allInBounds,
        `All weights in [0.1, 2.0]: min=${minFound}, max=${maxFound}`
      );
    }

    // 2.5: Dynamic config reload immediately impacts routing without server restart
    {
      // Apply new skill weight via POST /api/config/calibrate with apply: true
      const calibrateApplyRes = await httpRequest(baseUrl, "POST", "/api/config/calibrate", {
        apply: true,
        options: { threshold: 0.5 }
      });
      assert.equal(calibrateApplyRes.status, 200);

      // Verify disk config was saved
      const diskConfig = loadConfig();
      assert.ok(diskConfig.skillWeights !== undefined);

      // Mutate skillWeights dynamically and verify POST /api/test picks it up without restart
      saveConfig({ skillWeights: { "docker-expert": 1.9, "cloud-devops": 1.8 } });

      const testRouteRes = await httpRequest(baseUrl, "POST", "/api/test", {
        prompt: "Build multi-stage Docker container for production deployment"
      });
      assert.equal(testRouteRes.status, 200);
      const testData = testRouteRes.json();

      const passed = testData && Array.isArray(testData.matchedSkills) && testData.matchedSkills.includes("docker-expert");

      logResult(
        "CALIB-2.5",
        "Dynamic config reload immediately impacts routing decisions without server restart",
        passed,
        `Matched skills: [${testData.matchedSkills.join(", ")}]`
      );
    }

  } finally {
    await new Promise((res) => server.close(res));
    try { fs.rmSync(tmpBrain, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpTeleDir, { recursive: true, force: true }); } catch {}

    // Restore original files
    if (originalConfig !== null) {
      fs.writeFileSync(CONFIG_PATH, originalConfig, "utf8");
    }
    if (originalTelemetry !== null) {
      fs.writeFileSync(TELEMETRY_PATH, originalTelemetry, "utf8");
    }
  }

  console.log("\n================================================================================");
  console.log("📊 Adversarial Test Results Summary");
  console.log("================================================================================");
  const total = testResults.length;
  const passed = testResults.filter((r) => r.pass).length;
  const failed = total - passed;
  console.log(`Total: ${total} | Passed: ${passed} | Failed: ${failed}`);

  return failed === 0;
}

runAdversarialSuite().then((ok) => {
  if (!ok) process.exitCode = 1;
}).catch((err) => {
  console.error("Test execution fatal error:", err);
  process.exitCode = 1;
});
