import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PREV_HOME = process.env.HOME;
const PREV_AGY_HOME = process.env.AGY_SMART_HOME;
const PREV_CWD = process.cwd();
const UNIQUE_PROMPT = `browser-fixture-prompt-${Date.now()}-unique`;
const XSS_SKILL = `<img src=x onerror=alert(1)>`;

function restoreEnv() {
  process.chdir(PREV_CWD);
  if (PREV_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = PREV_HOME;
  if (PREV_AGY_HOME === undefined) delete process.env.AGY_SMART_HOME;
  else process.env.AGY_SMART_HOME = PREV_AGY_HOME;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    }).on("error", reject);
  });
}

function cdp(ws, method, params = {}, timeoutMs = 10000) {
  const id = cdp.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error(`CDP timeout ${method}`));
    }, timeoutMs);
    function onMessage(event) {
      let msg;
      try { msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString()); } catch { return; }
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      if (msg.error) reject(new Error(`${method}: ${msg.error.message || JSON.stringify(msg.error)}`));
      else resolve(msg.result || {});
    }
    ws.addEventListener("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
cdp.nextId = 1;

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${label}: ${last}`);
}

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smart-browser-"));
process.env.HOME = TEST_HOME;
process.env.AGY_SMART_HOME = TEST_HOME;
process.chdir(TEST_HOME);

fs.mkdirSync(path.join(TEST_HOME, ".agents", "skills", "xss-skill"), { recursive: true });
fs.writeFileSync(
  path.join(TEST_HOME, ".agents", "skills", "xss-skill", "SKILL.md"),
  `---\nname: "${XSS_SKILL.replace(/"/g, '\\"')}"\ndescription: Fixture skill with HTML in the name.\n---\n`
);
fs.writeFileSync(path.join(TEST_HOME, "telemetry.json"), JSON.stringify([
  {
    schemaVersion: 2,
    id: "browser-seed-1",
    timestamp: Date.now(),
    prompt: UNIQUE_PROMPT,
    model: "gemini-3-8-flash",
    effort: "medium",
    matchedSkills: [XSS_SKILL],
    latencyMs: 420,
    totalSkills: 1,
    skillTokensSaved: 12,
    tokensSaved: 12,
    status: "specialized",
    probabilities: { [XSS_SKILL]: 0.9 },
    rawProbabilities: { [XSS_SKILL]: 0.9 },
  },
], null, 2));

const { createDashboardServer, clearSkillsCache } = await import("./dashboard.mjs");
clearSkillsCache();
const server = createDashboardServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const pageUrl = `http://127.0.0.1:${port}/`;

const chromeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-chrome-"));
const debugPort = 9200 + Math.floor(Math.random() * 500);
const chrome = spawn("google-chrome", [
  "--headless=new",
  "--disable-gpu",
  "--no-sandbox",
  "--disable-dev-shm-usage",
  `--user-data-dir=${chromeDir}`,
  `--remote-debugging-port=${debugPort}`,
  "about:blank",
], { stdio: ["ignore", "pipe", "pipe"] });

let chromeErr = "";
chrome.stderr.on("data", (c) => { chromeErr += c; });

const pageErrors = [];
let ws;

try {
  const version = await waitFor(async () => {
    try { return await getJson(`http://127.0.0.1:${debugPort}/json/version`); } catch { return null; }
  }, 10000, "chrome debugger");

  const targets = await waitFor(async () => {
    try {
      const list = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
      return Array.isArray(list) && list.find((t) => t.webSocketDebuggerUrl) ? list : null;
    } catch { return null; }
  }, 5000, "chrome targets");

  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) || targets.find((t) => t.webSocketDebuggerUrl);
  ws = new WebSocket(pageTarget.webSocketDebuggerUrl || version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });

  ws.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString()); } catch { return; }
    if (msg.method === "Runtime.exceptionThrown") {
      pageErrors.push(msg.params?.exceptionDetails?.text || "exception");
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      const text = (msg.params.args || []).map((a) => a.value || a.description || "").join(" ");
      pageErrors.push(text || "console.error");
    }
  });

  await cdp(ws, "Runtime.enable");
  await cdp(ws, "Page.enable");
  await cdp(ws, "Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 1800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp(ws, "Page.navigate", { url: pageUrl });

  const rendered = await waitFor(async () => {
    const result = await cdp(ws, "Runtime.evaluate", {
      expression: `({
        text: document.body ? document.body.innerText : "",
        html: document.body ? document.body.innerHTML : "",
        imgCount: document.querySelectorAll('img[src="x"]').length,
        alertScripts: [...document.scripts].filter(s => (s.textContent || "").includes("alert(1)")).length
      })`,
      returnByValue: true,
    });
    const value = result.result?.value;
    if (value?.text && value.text.includes(UNIQUE_PROMPT) && value.text.includes(XSS_SKILL)) return value;
    return null;
  }, 15000, "seeded telemetry prompt and skill name");

  assert.equal(rendered.text.includes(UNIQUE_PROMPT), true, "seeded prompt must render as text");
  assert.equal(rendered.text.includes(XSS_SKILL), true, "skill name must render as text");
  assert.equal(rendered.imgCount, 0, "skill name HTML must not become an img element");
  assert.equal(rendered.alertScripts, 0, "skill name HTML must not become a script");
  assert.equal(pageErrors.length, 0, `page JavaScript errors: ${pageErrors.join(" | ")}`);

  await cdp(ws, "Runtime.evaluate", {
    expression: `document.getElementById("auditSearchInput")?.scrollIntoView({ block: "center" })`,
  });
  const shot = await cdp(ws, "Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const png = Buffer.from(shot.data, "base64");
  const artifactsDir = "/opt/cursor/artifacts";
  const preferred = path.join(artifactsDir, "dashboard-browser.png");
  if (fs.existsSync(artifactsDir)) fs.writeFileSync(preferred, png);
  fs.writeFileSync(path.join(ROOT, "dashboard-browser.png"), png);
  fs.writeFileSync("/tmp/dashboard-browser.png", png);
  console.log(`Dashboard browser test passed. Screenshot: ${fs.existsSync(preferred) ? preferred : "/tmp/dashboard-browser.png"}`);
} catch (err) {
  console.error(err);
  if (chromeErr) console.error(chromeErr.slice(-2000));
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch {}
  try { chrome.kill("SIGKILL"); } catch {}
  await new Promise((resolve) => server.close(resolve));
  restoreEnv();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
  fs.rmSync(chromeDir, { recursive: true, force: true });
}

if (process.exitCode) process.exit(process.exitCode);
