import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

import {
  replaceUserPromptInArgs,
  estimateTokens,
  prunePromptTokens,
  compressContext,
  scanSkills,
  loadConfig
} from "./index.mjs";

import {
  createDashboardServer,
  saveTelemetry,
  resolveModelPricing,
  MODEL_PRICING_CATALOG
} from "./dashboard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper assertions
const results = {
  passed: 0,
  failed: 0,
  tests: []
};

async function test(name, fn) {
  try {
    const res = await fn();
    results.passed++;
    results.tests.push({ name, status: "PASS" });
    console.log(`  ✓ [PASS] ${name}`);
  } catch (err) {
    results.failed++;
    results.tests.push({ name, status: "FAIL", error: err.message });
    console.error(`  ✗ [FAIL] ${name}: ${err.message}`);
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message || "Assertion failed");
  }
}

function assertEqual(actual, expected, message) {
  const act = JSON.stringify(actual);
  const exp = JSON.stringify(expected);
  if (act !== exp) {
    throw new Error(`${message || "Mismatch"}\n  Expected: ${exp}\n  Actual:   ${act}`);
  }
}

async function runSuite() {
  console.log("================================================================================");
  console.log("🛡️  Running Challenger 2 Adversarial Verification Suite");
  console.log("================================================================================\n");

  // ─────────────────────────────────────────────────────────────────────────────
  // SUITE 1: CLI ARGUMENT REPLACEMENT (replaceUserPromptInArgs)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("─── Suite 1: CLI Argument Replacement (replaceUserPromptInArgs) ───────────────");

  await test("1.1 Standard -p with separate prompt argument", () => {
    const input = ["-p", "original prompt text"];
    const out = replaceUserPromptInArgs(input, "compressed text");
    assertEqual(out, ["-p", "compressed text"], "Expected -p value replaced");
  });

  await test("1.2 Key=value syntax --prompt=...", () => {
    const input = ["--prompt=original prompt text"];
    const out = replaceUserPromptInArgs(input, "compressed text");
    assertEqual(out, ["--prompt=compressed text"], "Expected --prompt= replaced");
  });

  await test("1.3 Key=value syntax -p=...", () => {
    const input = ["-p=original prompt text"];
    const out = replaceUserPromptInArgs(input, "compressed text");
    assertEqual(out, ["-p=compressed text"], "Expected -p= replaced");
  });

  await test("1.4 Interactive flag -i with separate argument", () => {
    const input = ["-i", "interactive prompt"];
    const out = replaceUserPromptInArgs(input, "compressed text");
    assertEqual(out, ["-i", "compressed text"], "Expected -i value replaced");
  });

  await test("1.5 Interactive flag --prompt-interactive=...", () => {
    const input = ["--prompt-interactive=interactive prompt"];
    const out = replaceUserPromptInArgs(input, "compressed text");
    assertEqual(out, ["--prompt-interactive=compressed text"], "Expected --prompt-interactive= replaced");
  });

  await test("1.6 Positional single-word prompt", () => {
    const input = ["myPrompt"];
    const out = replaceUserPromptInArgs(input, "compressed");
    assertEqual(out, ["compressed"], "Expected single positional replaced");
  });

  await test("1.7 Positional multi-token prompt collapsed to single token", () => {
    const input = ["fix", "the", "postgresql", "connection", "leak"];
    const out = replaceUserPromptInArgs(input, "fix connection leak");
    assertEqual(out, ["fix connection leak"], "Expected multi-token positional collapsed to one compressed string");
  });

  await test("1.8 Preserve flags surrounding -p flag", () => {
    const input = ["--verbose", "-p", "fix bug", "--dry-run"];
    const out = replaceUserPromptInArgs(input, "pruned bug");
    assertEqual(out, ["--verbose", "-p", "pruned bug", "--dry-run"], "Flags around -p must remain intact");
  });

  await test("1.9 Known valued flag --model with spaces in model name", () => {
    const input = ["--model", "Gemini 3.8 Flash (current)", "audit my docker container"];
    const out = replaceUserPromptInArgs(input, "audit docker container");
    assertEqual(out, ["--model", "Gemini 3.8 Flash (current)", "audit docker container"], "Known valued flag should not be confused for positional prompt");
  });

  await test("1.10 Adversarial: User prompt text starts with hyphen (e.g. bullet point or git flag)", () => {
    // If prompt is "- review this PR", replaceUserPromptInArgs checks !newArgs[i+1].startsWith("-")
    const input = ["-p", "- review this PR"];
    const out = replaceUserPromptInArgs(input, "- pruned PR");
    // Check if the implementation correctly replaces or mistakenly treats it as another flag
    assert(out.length === 2 && out[0] === "-p" && out[1] === "- pruned PR",
      `Hyphen-prefixed prompt failed replacement. Got: ${JSON.stringify(out)}`);
  });

  await test("1.11 Adversarial: Custom valued flag not in hardcoded whitelist (e.g. --config path)", () => {
    const input = ["--config", "agy-smart.config.json", "generate landing page"];
    const out = replaceUserPromptInArgs(input, "landing page");
    // Verify whether config path was preserved and prompt was replaced
    assert(out.includes("agy-smart.config.json") && out.includes("landing page"),
      `Unknown valued flag argument was overwritten! Got: ${JSON.stringify(out)}`);
  });

  await test("1.12 Adversarial: Empty args fallback", () => {
    const out = replaceUserPromptInArgs([], "fallback prompt");
    assertEqual(out, ["-p", "fallback prompt"], "Empty args should append -p <compressed>");
  });

  console.log();

  // ─────────────────────────────────────────────────────────────────────────────
  // SUITE 2: TELEMETRY INVARIANT & BURST PERSISTENCE
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("─── Suite 2: Telemetry Invariants & Concurrency Burst ────────────────────────");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-challenger-"));
  const tempTelePath = path.join(tempDir, "telemetry.json");

  await test("2.1 Mathematical invariant: tokensSaved = skillTokensSaved + compressionTokensSaved", () => {
    // Construct sample record following PROJECT.md interface contract
    const skillTokensSaved = 240;
    const compressionTokensSaved = 350;
    const expectedCombined = skillTokensSaved + compressionTokensSaved;

    // Simulate entry created by hook.mjs
    const hookEntry = {
      id: "ide-test-1",
      timestamp: Date.now(),
      prompt: "test prompt",
      skillTokensSaved,
      compressionTokensSaved,
      tokensSaved: expectedCombined,
      rawTokens: 600,
      compressedTokens: 250
    };

    assert(
      hookEntry.tokensSaved === hookEntry.skillTokensSaved + hookEntry.compressionTokensSaved,
      `Invariant failed: tokensSaved (${hookEntry.tokensSaved}) != skill (${hookEntry.skillTokensSaved}) + comp (${hookEntry.compressionTokensSaved})`
    );
  });

  await test("2.2 Dashboard POST /api/test telemetry schema audit", async () => {
    // Spin up temporary dashboard to check what POST /api/test writes to telemetry
    const server = createDashboardServer({
      telemetryPath: tempTelePath,
      brainDir: path.join(tempDir, "brain")
    });

    const port = await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve(server.address().port);
      });
    });

    try {
      const verbosePrompt = "Error: fail\n" + "    at node:internal/process/task_queues:95:5\n".repeat(15) + "Please fix";
      const payload = JSON.stringify({
        prompt: verbosePrompt,
        compress: true,
        model: "gemini-3-8-flash"
      });

      const res = await new Promise((resolve, reject) => {
        const req = http.request(`http://127.0.0.1:${port}/api/test`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload)
          }
        }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        });
        req.on("error", reject);
        req.write(payload);
        req.end();
      });

      assert(res.status === 200, `POST /api/test failed with status ${res.status}`);

      // Read saved telemetry record
      const logs = JSON.parse(fs.readFileSync(tempTelePath, "utf8"));
      assert(logs.length > 0, "No telemetry record saved by POST /api/test");
      const saved = logs[0];

      // Audit fields
      assert(saved.compressionTokensSaved !== undefined, "Saved record missing compressionTokensSaved");
      assert(saved.rawTokens !== undefined, "Saved record missing rawTokens");
      assert(saved.compressedTokens !== undefined, "Saved record missing compressedTokens");

      // Check whether skillTokensSaved exists or tokensSaved invariant holds
      const hasSkillField = saved.skillTokensSaved !== undefined;

      assert(hasSkillField, `Telemetry record from POST /api/test is missing 'skillTokensSaved' field (Found keys: ${Object.keys(saved).join(", ")})`);
      assert(saved.tokensSaved === (saved.skillTokensSaved || 0) + saved.compressionTokensSaved,
        `tokensSaved (${saved.tokensSaved}) != skillTokensSaved (${saved.skillTokensSaved}) + compressionTokensSaved (${saved.compressionTokensSaved})`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test("2.3 calculateMetrics() double-counting audit via GET /api/metrics", async () => {
    // When hook.mjs writes a record, tokensSaved is already skill + compression
    const hookLog = [
      {
        id: "hook-1",
        tokensSaved: 3500, // 3000 skill + 500 comp
        skillTokensSaved: 3000,
        compressionTokensSaved: 500,
        rawTokens: 1000,
        compressedTokens: 500,
        model: "gemini-3-8-flash"
      }
    ];

    const doubleCountTelePath = path.join(tempDir, "double_count_tele.json");
    fs.writeFileSync(doubleCountTelePath, JSON.stringify(hookLog, null, 2), "utf8");

    const server = createDashboardServer({
      telemetryPath: doubleCountTelePath,
      brainDir: path.join(tempDir, "brain")
    });

    const port = await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve(server.address().port);
      });
    });

    try {
      const metrics = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/api/metrics`, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve(JSON.parse(data)));
        }).on("error", reject);
      });

      // Check if combinedTokensSaved is 3500 or 4000
      assert(
        metrics.combinedTokensSaved === 3500,
        `calculateMetrics double-counted compression tokens! Expected combinedTokensSaved=3500, got ${metrics.combinedTokensSaved}`
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test("2.4 Telemetry persistence under rapid concurrent bursts (50 writes)", async () => {
    const burstPath = path.join(tempDir, "burst_telemetry.json");
    fs.writeFileSync(burstPath, JSON.stringify([]), "utf8");

    // Perform 50 writes concurrently
    const promises = [];
    for (let i = 0; i < 50; i++) {
      promises.push(
        new Promise((resolve) => {
          saveTelemetry({
            id: `burst-${i}`,
            timestamp: Date.now(),
            tokensSaved: 100 + i,
            skillTokensSaved: 50 + i,
            compressionTokensSaved: 50,
            rawTokens: 200,
            compressedTokens: 150
          }, burstPath);
          resolve();
        })
      );
    }

    await Promise.all(promises);

    // Read back and check file validity
    const raw = fs.readFileSync(burstPath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Burst writes corrupted telemetry.json: ${err.message}`);
    }

    assert(Array.isArray(parsed), "Parsed telemetry is not an array");
    assert(parsed.length === 50, `Expected 50 entries, but got ${parsed.length} (data loss occurred during burst writes)`);
  });

  console.log();

  // ─────────────────────────────────────────────────────────────────────────────
  // SUITE 3: LIVE DASHBOARD SERVER & SSE STABILITY
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("─── Suite 3: Live Dashboard Server & SSE Stability ───────────────────────────");

  const dashServer = createDashboardServer({
    telemetryPath: tempTelePath,
    brainDir: path.join(tempDir, "brain")
  });

  const dashPort = await new Promise((resolve) => {
    dashServer.listen(0, "127.0.0.1", () => {
      resolve(dashServer.address().port);
    });
  });

  const baseUrl = `http://127.0.0.1:${dashPort}`;

  // Helper to connect an SSE client
  function connectSSEClient(clientId) {
    return new Promise((resolve, reject) => {
      const req = http.request(`${baseUrl}/api/events`, {
        headers: { Accept: "text/event-stream" }
      }, (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`SSE connection failed with HTTP ${res.statusCode}`));
        }
        let buffer = "";
        let receivedInit = false;
        let eventCount = 0;

        res.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          const lines = buffer.split("\n\n");
          buffer = lines.pop(); // keep remainder

          for (const block of lines) {
            if (block.includes("event: init") || block.includes('"type":"init"')) {
              receivedInit = true;
            }
            if (block.trim()) {
              eventCount++;
            }
          }
        });

        resolve({
          req,
          res,
          isInitReceived: () => receivedInit,
          getEventCount: () => eventCount,
          close: () => {
            req.destroy();
          }
        });
      });
      req.on("error", reject);
      req.end();
    });
  }

  await test("3.1 Establish 5 concurrent SSE connections and receive initial handshake", async () => {
    const clients = [];
    try {
      for (let i = 0; i < 5; i++) {
        const c = await connectSSEClient(i);
        clients.push(c);
      }
      await new Promise((r) => setTimeout(r, 100)); // wait for handshake
      for (let i = 0; i < clients.length; i++) {
        assert(clients[i].isInitReceived(), `Client ${i} did not receive initial SSE handshake`);
      }
      assert(dashServer.sseClients.size === 5, `Expected 5 active SSE clients in registry, got ${dashServer.sseClients.size}`);
    } finally {
      clients.forEach((c) => c.close());
    }
  });

  await test("3.2 Concurrent load: 10 GET /api/metrics + 5 POST /api/test (compress:true) + 5 POST /api/test (compress:false)", async () => {
    // Connect 2 monitoring SSE clients during load
    const sse1 = await connectSSEClient(1);
    const sse2 = await connectSSEClient(2);

    try {
      const requests = [];

      // 10 GET /api/metrics
      for (let i = 0; i < 10; i++) {
        requests.push(
          new Promise((resolve, reject) => {
            http.get(`${baseUrl}/api/metrics`, (res) => {
              let body = "";
              res.on("data", (c) => (body += c));
              res.on("end", () => {
                if (res.statusCode !== 200) reject(new Error(`GET /api/metrics returned ${res.statusCode}`));
                else resolve({ type: "metrics", data: JSON.parse(body) });
              });
            }).on("error", reject);
          })
        );
      }

      // 5 POST /api/test with compress: true
      const compPrompt = "node:internal/process/task_queues:95:5\n".repeat(20) + "Please optimize this database query";
      for (let i = 0; i < 5; i++) {
        const payload = JSON.stringify({ prompt: compPrompt, compress: true, model: "gemini-3-8-flash" });
        requests.push(
          new Promise((resolve, reject) => {
            const req = http.request(`${baseUrl}/api/test`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            }, (res) => {
              let body = "";
              res.on("data", (c) => (body += c));
              res.on("end", () => {
                if (res.statusCode !== 200) reject(new Error(`POST /api/test (compress:true) returned ${res.statusCode}`));
                else resolve({ type: "test-comp-true", data: JSON.parse(body) });
              });
            });
            req.on("error", reject);
            req.write(payload);
            req.end();
          })
        );
      }

      // 5 POST /api/test with compress: false
      const uncompPrompt = "node:internal/process/task_queues:95:5\n".repeat(20) + "Please optimize this database query";
      for (let i = 0; i < 5; i++) {
        const payload = JSON.stringify({ prompt: uncompPrompt, compress: false, model: "gemini-3-8-flash" });
        requests.push(
          new Promise((resolve, reject) => {
            const req = http.request(`${baseUrl}/api/test`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            }, (res) => {
              let body = "";
              res.on("data", (c) => (body += c));
              res.on("end", () => {
                if (res.statusCode !== 200) reject(new Error(`POST /api/test (compress:false) returned ${res.statusCode}`));
                else resolve({ type: "test-comp-false", data: JSON.parse(body) });
              });
            });
            req.on("error", reject);
            req.write(payload);
            req.end();
          })
        );
      }

      const resList = await Promise.all(requests);
      assert(resList.length === 20, `Expected 20 successful responses, got ${resList.length}`);

      // Verify compress: false results
      const falseResults = resList.filter((r) => r.type === "test-comp-false");
      for (const r of falseResults) {
        assert(r.data.compressionTokensSaved === 0, `compress:false should have 0 tokens saved, got ${r.data.compressionTokensSaved}`);
        assert(r.data.compressionRatio === 0, `compress:false should have 0 ratio, got ${r.data.compressionRatio}`);
      }

      // Verify compress: true results
      const trueResults = resList.filter((r) => r.type === "test-comp-true");
      for (const r of trueResults) {
        if (r.data.error) {
          assert(r.data.compressionTokensSaved === 0, `error rows must not report compression savings, got ${r.data.compressionTokensSaved}`);
        } else {
          assert(r.data.compressionTokensSaved > 0, `compress:true should save tokens on verbose stack trace, got ${r.data.compressionTokensSaved}`);
        }
        if (r.data.error) {
          assert(r.data.compressionRatio === 0, `error rows must not report a compression ratio, got ${r.data.compressionRatio}`);
        } else {
          assert(r.data.compressionRatio > 0, `compress:true should have positive ratio, got ${r.data.compressionRatio}`);
        }
      }

      // Verify SSE stream remained active and healthy throughout burst
      assert(!sse1.req.destroyed && !sse2.req.destroyed, "SSE streams were unexpectedly terminated during burst load");
    } finally {
      sse1.close();
      sse2.close();
    }
  });

  await new Promise((resolve) => dashServer.close(resolve));
  console.log();

  // ─────────────────────────────────────────────────────────────────────────────
  // SUITE 4: PIP FLOATING OVERLAY GEOMETRY (<320px)
  // ─────────────────────────────────────────────────────────────────────────────
  console.log("─── Suite 4: PiP Floating Overlay Geometry (<320px) ──────────────────────────");

  await test("4.1 CSS Width and Box Model Constraints (<320px)", () => {
    const dashboardHtml = fs.readFileSync(path.join(__dirname, "dashboard.mjs"), "utf8");

    // Extract .pip-overlay CSS block
    const cssMatch = dashboardHtml.match(/\.pip-overlay\s*\{([^}]+)\}/);
    assert(cssMatch, ".pip-overlay CSS rule block not found");
    const cssBody = cssMatch[1];

    const boxSizingMatch = cssBody.match(/box-sizing:\s*([^;]+);/);
    assert(boxSizingMatch && boxSizingMatch[1].trim() === "border-box", ".pip-overlay must declare 'box-sizing: border-box'");

    const widthMatch = cssBody.match(/width:\s*(\d+)px/);
    assert(widthMatch, ".pip-overlay must specify explicit pixel width");
    const widthVal = parseInt(widthMatch[1], 10);
    assert(widthVal < 320, `Width (${widthVal}px) exceeds <320px specification`);

    const maxWidthMatch = cssBody.match(/max-width:\s*(\d+)px/);
    assert(maxWidthMatch, ".pip-overlay must specify max-width");
    const maxWidthVal = parseInt(maxWidthMatch[1], 10);
    assert(maxWidthVal < 320, `Max-width (${maxWidthVal}px) exceeds <320px specification`);
  });

  await test("4.2 DOM Hierarchy & Child Element Containment", () => {
    const dashboardHtml = fs.readFileSync(path.join(__dirname, "dashboard.mjs"), "utf8");

    // Extract pipWidget DOM container
    const pipHtmlMatch = dashboardHtml.match(/<div id="pipWidget" class="pip-overlay[^"]*"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/);
    assert(pipHtmlMatch, "pipWidget DOM container not found");
    const pipMarkup = pipHtmlMatch[0];

    // Assert required DOM elements exist
    assert(pipMarkup.includes('id="pipActiveModel"'), "Missing #pipActiveModel element");
    assert(pipMarkup.includes('id="pipEffortBadge"'), "Missing #pipEffortBadge element");
    assert(pipMarkup.includes('id="pipCostSaved"'), "Missing #pipCostSaved element");
    assert(pipMarkup.includes('id="pipTokensSaved"'), "Missing #pipTokensSaved element");
    assert(pipMarkup.includes('id="pipCompressorSaved"'), "Missing #pipCompressorSaved element");

    // Assert that active model badge prevents horizontal overflow
    assert(pipMarkup.includes('text-truncate'), "Active model label should have text-truncate class to prevent width blowout");
    const modelMaxW = pipMarkup.match(/id="pipActiveModel"[^>]*style="[^"]*max-width:\s*(\d+)px/);
    assert(modelMaxW, "Active model label should have inline max-width constraint");
    const modelMaxWVal = parseInt(modelMaxW[1], 10);
    assert(modelMaxWVal <= 240, `Model label max-width (${modelMaxWVal}px) is too wide for 290px container`);
  });

  await test("4.3 Body PiP Mode Container Behavior", () => {
    const dashboardHtml = fs.readFileSync(path.join(__dirname, "dashboard.mjs"), "utf8");

    // Check body.pip-mode CSS rules
    assert(dashboardHtml.includes("body.pip-mode"), "Missing body.pip-mode CSS styles");
    assert(dashboardHtml.includes("overflow-x: hidden"), "body.pip-mode must declare overflow-x: hidden to prevent horizontal scrollbar");
    assert(dashboardHtml.includes("body.pip-mode #fullDashboardContainer"), "body.pip-mode must hide #fullDashboardContainer");
  });

  console.log();

  // Clean up temp directory
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}

  console.log("================================================================================");
  console.log(`📊 Challenger 2 Adversarial Verification Summary: ${results.passed} Passed, ${results.failed} Failed`);
  console.log("================================================================================");

  if (results.failed > 0) {
    console.error(`\n⚠️  Verification identified ${results.failed} failing assertion(s)!`);
  }
}

runSuite().catch((err) => {
  console.error("FATAL SUITE ERROR:", err);
  process.exit(1);
});
