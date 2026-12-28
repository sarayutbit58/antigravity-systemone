import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PREV_HOME = process.env.HOME;
const PREV_USERPROFILE = process.env.USERPROFILE;
const PREV_AGY_HOME = process.env.AGY_SMART_HOME;
const PREV_CWD = process.cwd();
const UNIQUE_PROMPT = `browser-fixture-prompt-${Date.now()}-unique`;
const XSS_SKILL = `<img src=x onerror=alert(1)>`;

function restoreEnv() {
  process.chdir(PREV_CWD);
  if (PREV_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = PREV_HOME;
  if (PREV_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = PREV_USERPROFILE;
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

function whichSync(cmd) {
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
    : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return "";
}

function findBrowser() {
  if (process.env.CHROME_PATH) {
    if (fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
    throw new Error(`CHROME_PATH does not exist: ${process.env.CHROME_PATH}`);
  }
  const candidates = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (process.platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(root, "Chromium", "Application", "chrome.exe"),
        path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      );
    }
  }
  candidates.push(
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "msedge",
    "chrome",
  );
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) || candidate.includes("/")) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      const found = whichSync(candidate);
      if (found) return found;
    }
  }
  throw new Error("No Chrome, Chromium, or Edge browser found. Set CHROME_PATH to the browser executable.");
}

function encodeWsFrame(text) {
  const payload = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(payload.length, 6);
    mask.copy(header, 10);
  }
  return Buffer.concat([header, masked]);
}

function connectBuiltinWebSocket(wsUrl) {
  const url = new URL(wsUrl);
  const key = crypto.randomBytes(16).toString("base64");
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: url.hostname, port: Number(url.port) || 80 }, () => {
      socket.write(
        `GET ${url.pathname}${url.search} HTTP/1.1\r\n` +
        `Host: ${url.host}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${key}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n"
      );
    });
    const listeners = { open: [], message: [], error: [], close: [] };
    let handshake = Buffer.alloc(0);
    let upgraded = false;
    let pending = Buffer.alloc(0);
    const api = {
      addEventListener(type, fn) { listeners[type]?.push(fn); },
      removeEventListener(type, fn) {
        listeners[type] = (listeners[type] || []).filter((item) => item !== fn);
      },
      send(text) { socket.write(encodeWsFrame(text)); },
      close() { socket.end(); },
    };
    const emit = (type, event) => {
      for (const fn of listeners[type] || []) fn(event);
    };
    socket.on("error", (err) => {
      emit("error", err);
      if (!upgraded) reject(err);
    });
    socket.on("close", () => emit("close", {}));
    socket.on("data", (chunk) => {
      if (!upgraded) {
        handshake = Buffer.concat([handshake, chunk]);
        const idx = handshake.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = handshake.slice(0, idx).toString("utf8");
        if (!/^HTTP\/1\.1 101/i.test(head)) {
          const err = new Error(`WebSocket upgrade failed: ${head.split("\r\n")[0]}`);
          emit("error", err);
          reject(err);
          socket.destroy();
          return;
        }
        upgraded = true;
        pending = handshake.slice(idx + 4);
        emit("open", {});
        resolve(api);
      } else {
        pending = Buffer.concat([pending, chunk]);
      }
      while (pending.length >= 2) {
        const opcode = pending[0] & 0x0f;
        const masked = Boolean(pending[1] & 0x80);
        let len = pending[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (pending.length < 4) return;
          len = pending.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (pending.length < 10) return;
          len = Number(pending.readUInt32BE(6));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (pending.length < offset + maskLen + len) return;
        let payload = pending.slice(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = pending.slice(offset, offset + 4);
          payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
        }
        pending = pending.slice(offset + maskLen + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          const pong = Buffer.alloc(2 + payload.length);
          pong[0] = 0x8a;
          pong[1] = payload.length;
          payload.copy(pong, 2);
          socket.write(pong);
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2) emit("message", { data: payload.toString("utf8") });
      }
    });
  });
}

async function connectCdp(wsUrl) {
  if (typeof WebSocket === "function") {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", reject);
    });
    return ws;
  }
  return connectBuiltinWebSocket(wsUrl);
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

function parseCssColor(value) {
  const m = String(value || "").match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function relLum({ r, g, b }) {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function composite(fg, bg) {
  const a = fg.a ?? 1;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smart-browser-"));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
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
let chrome;
let chromeErr = "";
let chromeSpawnError = null;
const pageErrors = [];
let ws;

try {
  const browserPath = findBrowser();
  chrome = spawn(browserPath, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    `--user-data-dir=${chromeDir}`,
    "--remote-debugging-port=0",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  chrome.on("error", (err) => { chromeSpawnError = err; });
  chrome.stderr.on("data", (c) => { chromeErr += c; });
  chrome.stdout.on("data", (c) => { chromeErr += c; });

  const debugPort = await waitFor(async () => {
    if (chromeSpawnError) throw chromeSpawnError;
    const match = chromeErr.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//);
    return match ? Number(match[1]) : null;
  }, 10000, "chrome debugger");

  const version = await waitFor(async () => {
    try { return await getJson(`http://127.0.0.1:${debugPort}/json/version`); } catch { return null; }
  }, 10000, "chrome version");

  const targets = await waitFor(async () => {
    try {
      const list = await getJson(`http://127.0.0.1:${debugPort}/json/list`);
      return Array.isArray(list) && list.find((t) => t.webSocketDebuggerUrl) ? list : null;
    } catch { return null; }
  }, 5000, "chrome targets");

  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) || targets.find((t) => t.webSocketDebuggerUrl);
  ws = await connectCdp(pageTarget.webSocketDebuggerUrl || version.webSocketDebuggerUrl);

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

  const layout = await waitFor(async () => {
    const result = await cdp(ws, "Runtime.evaluate", {
      expression: `(() => {
        const header = document.querySelector("header.flip7-header");
        const bench = [...document.querySelectorAll(".card")].find((c) => (c.innerText || "").includes("Interactive Live Prompt Bench"));
        const skills = [...document.querySelectorAll(".card")].find((c) => (c.innerText || "").includes("Top Triggered Skills"));
        const modelBadge = document.getElementById("discoveredModelBadge");
        const sseBadge = document.getElementById("sseLiveBadge");
        const context = document.getElementById("testContextInput");
        if (!header || !bench || !skills || !modelBadge || !sseBadge || !context) return null;
        const headerBox = header.getBoundingClientRect();
        const controls = [...header.querySelectorAll("button, a.btn, .badge")].map((el) => {
          const box = el.getBoundingClientRect();
          return { id: el.id || el.textContent.trim().slice(0, 40), top: box.top, bottom: box.bottom, left: box.left, right: box.right };
        });
        const styleOf = (el) => {
          const cs = getComputedStyle(el);
          return { backgroundColor: cs.backgroundColor, color: cs.color };
        };
        return {
          header: { top: headerBox.top, bottom: headerBox.bottom, left: headerBox.left, right: headerBox.right, backgroundColor: getComputedStyle(header).backgroundColor },
          controls,
          benchTop: bench.getBoundingClientRect().top,
          skillsTop: skills.getBoundingClientRect().top,
          modelBadge: styleOf(modelBadge),
          sseBadge: styleOf(sseBadge),
          contextWidth: context.getBoundingClientRect().width,
          contextPlaceholder: context.getAttribute("placeholder") || "",
        };
      })()`,
      returnByValue: true,
    });
    return result.result?.value || null;
  }, 10000, "desktop dashboard layout");

  assert.equal(Math.abs(layout.benchTop - layout.skillsTop) < 8, true, `bench and top-skills must share a row (bench y=${layout.benchTop}, skills y=${layout.skillsTop})`);
  for (const control of layout.controls) {
    assert.equal(control.left >= layout.header.left - 1, true, `${control.id} left overflow`);
    assert.equal(control.right <= layout.header.right + 1, true, `${control.id} right overflow`);
    assert.equal(control.top >= layout.header.top - 1, true, `${control.id} top overflow`);
    assert.equal(control.bottom <= layout.header.bottom + 1, true, `${control.id} bottom overflow`);
  }

  const headerBg = parseCssColor(layout.header.backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
  for (const [name, badge] of [["discoveredModelBadge", layout.modelBadge], ["sseLiveBadge", layout.sseBadge]]) {
    const bg = parseCssColor(badge.backgroundColor);
    const fg = parseCssColor(badge.color);
    assert.ok(bg && fg, `${name} colors must parse`);
    assert.equal(bg.a < 1, true, `${name} background must be translucent, got ${badge.backgroundColor}`);
    const painted = composite(bg, headerBg.a < 1 ? composite(headerBg, { r: 255, g: 255, b: 255, a: 1 }) : headerBg);
    const ratio = contrastRatio(fg, painted);
    assert.equal(ratio >= 3, true, `${name} contrast ${ratio.toFixed(2)} is unreadable (${badge.color} on ${badge.backgroundColor})`);
  }
  assert.equal(layout.contextWidth >= 160, true, `prior-context input width ${layout.contextWidth} is too narrow for its placeholder`);

  await cdp(ws, "Runtime.evaluate", {
    expression: `document.getElementById("auditSearchInput")?.scrollIntoView({ block: "center" })`,
  });
  const shot = await cdp(ws, "Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const png = Buffer.from(shot.data, "base64");
  const shotPath = process.env.AGY_DASHBOARD_SCREENSHOT || path.join(os.tmpdir(), "dashboard-browser.png");
  fs.mkdirSync(path.dirname(shotPath), { recursive: true });
  fs.writeFileSync(shotPath, png);

  await cdp(ws, "Runtime.evaluate", {
    expression: `document.querySelector('[data-bs-target="#configModal"]')?.click()`,
  });
  await waitFor(async () => {
    const result = await cdp(ws, "Runtime.evaluate", {
      expression: `Boolean(document.querySelector("#configModal.show, #configModal.showing"))`,
      returnByValue: true,
    });
    return result.result?.value ? true : null;
  }, 8000, "Router Settings modal");
  assert.equal(pageErrors.length, 0, `page JavaScript errors after Router Settings: ${pageErrors.join(" | ")}`);
  console.log(`Dashboard browser test passed. Screenshot: ${shotPath}`);
} catch (err) {
  console.error(err);
  if (chromeErr) console.error(chromeErr.slice(-2000));
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch {}
  if (chrome) {
    const exited = new Promise((resolve) => {
      if (chrome.exitCode !== null || chrome.signalCode) resolve();
      else chrome.once("exit", resolve);
    });
    try { chrome.kill("SIGKILL"); } catch {}
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  await new Promise((resolve) => server.close(resolve));
  restoreEnv();
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
  try { fs.rmSync(chromeDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
}

if (process.exitCode) process.exit(process.exitCode);
