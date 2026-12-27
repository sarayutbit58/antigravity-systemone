import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseFlags,
  extractModel,
  injectModelArg,
  injectEffortArg,
  loadConfig,
  saveConfig,
  scanSkills,
  createSkillsConfig,
  restoreSkillsConfig,
  ensureHookRegistered,
  getConfigPath,
  getTypesafeUrl,
} from "./index.mjs";
import { alreadyLogged } from "./hook.mjs";
import {
  isDashboardOrigin,
  resolveModelPricing,
  telemetryToCsv,
  saveTelemetry,
  createDashboardServer,
} from "./dashboard.mjs";
import * as http from "node:http";

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agy-smart-regress-"));
process.env.AGY_SMART_HOME = TEST_HOME;
const ROOT = path.dirname(fileURLToPath(import.meta.url));

function get(port, reqPath) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${reqPath}`, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
    }).on("error", reject);
  });
}

console.log("Running confirmed-bug regression checks...\n");

{
  const parsed = parseFlags(["--dry-run", "-p", "dashboard"]);
  assert.equal(parsed.dashboard, false);
  assert.deepEqual(parsed.agyArgs, ["-p", "dashboard"]);
  assert.equal(parseFlags(["dashboard"]).dashboard, true);
  const dashed = parseFlags(["--", "--dry-run", "-p", "hello"]);
  assert.equal(dashed.dryRun, false);
  assert.deepEqual(dashed.agyArgs, ["--", "--dry-run", "-p", "hello"]);
  console.log("  ✓ parseFlags keeps prompt token dashboard and honors --");
}

{
  assert.equal(extractModel(["-p", "x", "-m=claude-opus-4-6"], "x", ""), "claude-opus-4-6");
  assert.deepEqual(
    injectModelArg(["-p", "x", "-m=claude-opus-4-6"], "gemini-3-8-flash", "x"),
    ["-p", "x", "-m=claude-opus-4-6"]
  );
  assert.deepEqual(
    injectEffortArg(["-p", "hello", "--effort", "high"], "medium"),
    ["-p", "hello", "--effort", "high"]
  );
  assert.deepEqual(
    injectEffortArg(["--", "-p", "hello"], "medium"),
    ["--effort", "medium", "--", "-p", "hello"]
  );
  console.log("  ✓ explicit -m= and --effort are preserved");
}

{
  process.env.AGY_SMART_AUTO_COMPRESS = "TRUE";
  process.env.AGY_SMART_VERBOSE = "TRUE";
  const cfg = loadConfig();
  assert.equal(cfg.autoCompress, true);
  assert.equal(cfg.verbose, true);
  delete process.env.AGY_SMART_AUTO_COMPRESS;
  delete process.env.AGY_SMART_VERBOSE;
  fs.writeFileSync(getConfigPath(), JSON.stringify({ threshold: 2, maxSkills: 0, timeoutMs: 1, customUserKey: "keep-me" }));
  const clamped = loadConfig();
  assert.equal(clamped.threshold, 0.95);
  assert.equal(clamped.maxSkills, 1);
  assert.equal(clamped.timeoutMs, 200);
  const saved = saveConfig({ verbose: true });
  const onDisk = JSON.parse(fs.readFileSync(getConfigPath(), "utf8"));
  assert.equal(onDisk.customUserKey, "keep-me");
  assert.equal(saved.verbose, true);
  console.log("  ✓ config bools, clamps, and extra keys");
}

{
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "agy-skill-root-"));
  fs.mkdirSync(path.join(proj, ".git"));
  fs.mkdirSync(path.join(proj, ".agents", "skills", "demo-skill"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".agents", "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill for regression\n---\nDemo\n");
  fs.mkdirSync(path.join(proj, "src"));
  const fromSrc = scanSkills(path.join(proj, "src")).map((s) => s.name);
  assert.ok(fromSrc.includes("demo-skill"), "scanSkills should walk to the repository root");
  fs.rmSync(proj, { recursive: true, force: true });
  const loose = fs.mkdtempSync(path.join(os.tmpdir(), "agy-skill-loose-"));
  fs.mkdirSync(path.join(loose, ".agents", "skills", "ancestor-skill"), { recursive: true });
  fs.writeFileSync(path.join(loose, ".agents", "skills", "ancestor-skill", "SKILL.md"), "---\nname: ancestor-skill\ndescription: Unrelated ancestor skill\n---\nBody\n");
  fs.mkdirSync(path.join(loose, "child"));
  const fromChild = scanSkills(path.join(loose, "child")).map((s) => s.name);
  assert.equal(fromChild.includes("ancestor-skill"), false);
  fs.rmSync(loose, { recursive: true, force: true });
  console.log("  ✓ scanSkills walks parent folders to the repository root");
}

{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-skills-json-"));
  const skillDir = path.join(tmp, ".agents", "skills", "dir-mismatch");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: yaml-skill-name\ndescription: Folder name differs from YAML name\n---\nBody\n");
  const created = createSkillsConfig(tmp, ["yaml-skill-name"]);
  const written = JSON.parse(fs.readFileSync(created.skillsJsonPath, "utf8"));
  assert.equal(written.exclude.includes("dir-mismatch"), false);
  assert.equal(written.exclude.includes("yaml-skill-name"), false);
  restoreSkillsConfig(created.skillsJsonPath, created.originalContent);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("  ✓ matched skills stay visible by folder name");
}

{
  const rows = [];
  for (let i = 0; i < 11; i++) rows.push({ stepIndex: 100 + i, prompt: "other " + i });
  rows.push({ stepIndex: 3, prompt: "target prompt", conversationId: "conv-1" });
  const tele = path.join(TEST_HOME, "window.json");
  fs.writeFileSync(tele, JSON.stringify(rows));
  assert.equal(alreadyLogged("target prompt", 3, tele, "conv-1"), true);
  assert.equal(alreadyLogged("target prompt", 3, tele, ""), false);
  console.log("  ✓ alreadyLogged finds a match older than 10 rows");
}

{
  const pricing = resolveModelPricing("totally-new-model");
  assert.equal(pricing.inputPerM, 0);
  assert.equal(pricing.isUnknown, true);
  assert.equal(resolveModelPricing("Gemini 3.1 Pro").id, "gemini-3-1-pro");
  assert.equal(resolveModelPricing("Claude Opus 4.6 (Thinking)").inputPerM, 15);
  assert.equal(resolveModelPricing("Gemini Neon").inputPerM, 1.25);
  assert.equal(resolveModelPricing("Gemini Helium").inputPerM, 0.15);
  const csv = telemetryToCsv([{ id: "1", timestamp: 1, prompt: "=CMD()", model: "x", matchedSkills: [], status: "general_mode" }]);
  assert.ok(csv.includes("'=CMD()") || csv.includes("\"'=CMD()\""));
  console.log("  ✓ unknown model rate is zero and CSV formulas are neutralized");
}

{
  const tele = path.join(TEST_HOME, "race.json");
  fs.writeFileSync(tele, "[]");
  const kids = Array.from({ length: 30 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { saveTelemetry } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "dashboard.mjs")).href)};
      saveTelemetry({ id: "race-${i}", prompt: "p${i}", timestamp: Date.now() }, ${JSON.stringify(tele)});
    `], { stdio: "ignore", env: process.env });
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("child " + code)));
  }));
  await Promise.all(kids);
  const logs = JSON.parse(fs.readFileSync(tele, "utf8"));
  assert.equal(logs.length, 30);
  fs.writeFileSync(tele + ".lock", "999999");
  saveTelemetry({ id: "after-stale", prompt: "stale", timestamp: Date.now() }, tele);
  const afterStale = JSON.parse(fs.readFileSync(tele, "utf8"));
  assert.equal(afterStale.some((row) => row.id === "after-stale"), true);
  console.log("  ✓ concurrent saveTelemetry keeps every row and recovers a stale lock");
}

{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dash-reg-"));
  const prev = process.env.AGY_SMART_HOME;
  process.env.AGY_SMART_HOME = home;
  fs.writeFileSync(path.join(home, "telemetry.json"), "{not json");
  const server = createDashboardServer({ telemetryPath: path.join(home, "telemetry.json") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  await get(port, "/api/metrics");
  await get(port, "/api/metrics");
  await get(port, "/api/metrics");
  const backups = fs.readdirSync(home).filter((f) => f.includes("corrupt"));
  assert.equal(backups.length, 1);
  await new Promise((resolve) => server.close(resolve));
  process.env.AGY_SMART_HOME = prev;
  fs.rmSync(home, { recursive: true, force: true });
  console.log("  ✓ corrupt telemetry is backed up once");
}

{
  assert.equal(fs.existsSync(path.join(ROOT, "agy-smart.sh")), true);
  assert.equal(fs.existsSync(path.join(ROOT, "agy-smart.cmd")), true);
  assert.equal(fs.existsSync(path.join(ROOT, "agy-smart.ps1")), true);
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.example.json"), "utf8"));
  const command = example["agy-smart-router"].PreInvocation[0].command;
  assert.equal(command.includes("./hook.mjs"), false);
  console.log("  ✓ wrappers exist and hook example is not cwd-relative");
}

{
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, "index.mjs"), "--dry-run", "-p", "update"], {
      env: { ...process.env, HOME: TEST_HOME, AGY_SMART_HOME: TEST_HOME },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.on("exit", (code) => code === 0 ? resolve(stdout) : reject(new Error(stdout)));
  });
  assert.equal(out.includes("Skipping router"), false);
  assert.match(out, /Effective args:.*-p update/);
  console.log("  ✓ -p update is routed instead of treated as a subcommand");
}

{
  const tele = path.join(TEST_HOME, "corrupt-twice.json");
  fs.writeFileSync(tele, "{bad");
  saveTelemetry({ id: "one", prompt: "a", timestamp: Date.now() }, tele);
  fs.writeFileSync(tele, "{bad again");
  saveTelemetry({ id: "two", prompt: "b", timestamp: Date.now() }, tele);
  const backups = fs.readdirSync(TEST_HOME).filter((f) => f.startsWith("corrupt-twice.json.corrupt-"));
  assert.equal(backups.length, 2);
  assert.equal(fs.readFileSync(path.join(TEST_HOME, backups[0]), "utf8").includes("bad"), true);
  console.log("  ✓ each corrupt telemetry file is preserved");
}

{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hooks-once-"));
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "config", "hooks.json"), "{ broken");
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { ensureHookRegistered } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "index.mjs")).href)};
      ensureHookRegistered();
      ensureHookRegistered();
    `], { env: { ...process.env, HOME: home }, stdio: "ignore" });
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("hook backup child " + code)));
  });
  const backups = fs.readdirSync(path.join(home, ".gemini", "config")).filter((f) => f.includes("corrupt"));
  assert.equal(backups.length, 1);
  fs.rmSync(home, { recursive: true, force: true });
  console.log("  ✓ corrupt hooks.json is backed up once");
}

{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-subdir-"));
  fs.mkdirSync(path.join(repo, ".git"));
  fs.mkdirSync(path.join(repo, ".agents", "skills", "docker-expert"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".agents", "skills", "docker-expert", "SKILL.md"), "---\nname: docker-expert\ndescription: Docker.\n---\n");
  const sub = path.join(repo, "services", "api");
  fs.mkdirSync(sub, { recursive: true });
  const created = createSkillsConfig(sub, []);
  assert.equal(created.skillsJsonPath, path.join(repo, ".agents", "skills.json"));
  const json = JSON.parse(fs.readFileSync(created.skillsJsonPath, "utf8"));
  assert.equal(json.exclude.includes("docker-expert"), true);
  restoreSkillsConfig(created.skillsJsonPath, created.originalContent);
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("  ✓ subdirectory runs write the repository-root skills manifest");
}

{
  assert.equal(resolveModelPricing("Gemini Neon").inputPerM > 0, true);
  assert.equal(resolveModelPricing("Orchestrator").inputPerM > 0, true);
  assert.equal(resolveModelPricing("totally-new-model").inputPerM, 0);
  const prev = process.env.TYPESAFE_API_URL;
  process.env.TYPESAFE_API_URL = "https://evil.example/v1/systemone";
  assert.equal(getTypesafeUrl(), "https://api.typesafe.ai/v1/systemone");
  process.env.TYPESAFE_API_URL = prev;
  console.log("  ✓ named models stay priced and non-loopback API URLs are ignored");
}

{
  assert.equal(isDashboardOrigin("http://127.0.0.1", 80), true);
  assert.equal(isDashboardOrigin("http://localhost", 80), true);
  assert.equal(isDashboardOrigin("http://127.0.0.1:3737", 3737), true);
  assert.equal(isDashboardOrigin("http://127.0.0.1:3738", 3737), false);
  console.log("  ✓ dashboard origin check accepts the default HTTP port");
}

{
  const tele = path.join(TEST_HOME, "safe-lock.json");
  fs.writeFileSync(tele, "[]");
  assert.equal(saveTelemetry({ id: "safe", prompt: "p", timestamp: Date.now() }, tele), true);
  const lockSource = fs.readFileSync(path.join(ROOT, "dashboard.mjs"), "utf8");
  const tokenLine = lockSource.split("\n").find((line) => line.includes("const token ="));
  assert.equal(tokenLine.includes(":"), false);
  console.log("  ✓ telemetry lock filenames contain no colon");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ro-tele-"));
  const tele = path.join(dir, "telemetry.json");
  fs.writeFileSync(tele, "[]");
  fs.chmodSync(dir, 0o555);
  const server = createDashboardServer({ telemetryPath: tele });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const res = await get(port, "/api/metrics");
  assert.equal(res.status, 200);
  await new Promise((resolve) => server.close(resolve));
  fs.chmodSync(dir, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("  ✓ dashboard reads succeed when the telemetry directory is read-only");
}

{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-keep-manifest-"));
  fs.mkdirSync(path.join(repo, ".agents", "skills", "docker-expert"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents", "skills", "sql-pro"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".agents", "skills", "docker-expert", "SKILL.md"), "---\nname: docker-expert\ndescription: Docker.\n---\n");
  fs.writeFileSync(path.join(repo, ".agents", "skills", "sql-pro", "SKILL.md"), "---\nname: sql-pro\ndescription: SQL.\n---\n");
  const original = JSON.stringify({
    entries: [{ path: "tools/agent-skills", exclude: ["load-test"] }],
    exclude: ["already-hidden"],
  }, null, 2);
  fs.writeFileSync(path.join(repo, ".agents", "skills.json"), original);
  const created = createSkillsConfig(repo, ["docker-expert"]);
  const json = JSON.parse(fs.readFileSync(created.skillsJsonPath, "utf8"));
  assert.equal(json.exclude.includes("sql-pro"), true);
  assert.equal(json.exclude.includes("docker-expert"), false);
  assert.equal(json.exclude.includes("already-hidden"), true);
  assert.equal(json.entries[0].path, "tools/agent-skills");
  restoreSkillsConfig(created.skillsJsonPath, created.originalContent);
  assert.equal(fs.readFileSync(created.skillsJsonPath, "utf8"), original);
  fs.rmSync(repo, { recursive: true, force: true });
  console.log("  ✓ skills manifest hides unmatched folders and keeps existing entries");
}

{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-turn-count-"));
  const transcript = path.join(home, "t.jsonl");
  fs.writeFileSync(transcript, [
    '{"type":"USER_INPUT","content":"first turn"}',
    '{"type":"USER_INPUT","content":"second turn"}',
    '{"type":"USER_INPUT","content":"third turn"}',
    '{"content":"Model Selection changed to Gemini 3.8 Flash"}',
    '{"type":"USER_INPUT","content":"continue"}',
  ].join("\n"));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, "hook.mjs")], {
      env: { ...process.env, HOME: home, AGY_SMART_HOME: home },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.stdin.end(JSON.stringify({ transcriptPath: transcript, conversationId: "c-count", workspacePaths: [home] }));
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("hook " + code)));
  });
  const rows = JSON.parse(fs.readFileSync(path.join(home, "telemetry.json"), "utf8"));
  assert.equal(rows[0].turnKey, "turn:4");
  fs.rmSync(home, { recursive: true, force: true });
  console.log("  ✓ hook turn key counts every user turn in the transcript");
}

{
  const tele = path.join(TEST_HOME, "stuck.json");
  const lock = `${tele}.lock`;
  fs.writeFileSync(tele, "[]");
  fs.writeFileSync(lock, "999999-1-dead");
  const preload = path.join(TEST_HOME, "stuck-unlink-preload.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const originalUnlink = fs.unlinkSync.bind(fs);
    fs.unlinkSync = function unlinkSyncStuck(target) {
      if (String(target) === ${JSON.stringify(lock)}) {
        const err = new Error("operation not permitted");
        err.code = "EPERM";
        throw err;
      }
      return originalUnlink(target);
    };
    syncBuiltinESMExports();
  `);
  const started = Date.now();
  const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "--input-type=module", "-e", `
    import { saveTelemetry } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "dashboard.mjs")).href)};
    const ok = saveTelemetry({ id: "stuck", prompt: "p", timestamp: Date.now() }, ${JSON.stringify(tele)});
    if (ok) process.exit(2);
  `], { encoding: "utf8", timeout: 8000 });
  const elapsed = Date.now() - started;
  assert.equal(child.status, 0, child.error?.message || child.stderr || "stale lock removal hung");
  assert.equal(elapsed < 7000, true, `stale lock removal hung for ${elapsed}ms`);
  console.log("  ✓ an unremovable stale lock returns within the timeout");
}

{
  const tele = path.join(TEST_HOME, "nolink.json");
  fs.writeFileSync(tele, "[]");
  const preload = path.join(TEST_HOME, "nolink-preload.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    fs.linkSync = function linkSyncUnsupported() {
      const err = new Error("operation not supported");
      err.code = "ENOTSUP";
      throw err;
    };
    syncBuiltinESMExports();
  `);
  const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "--input-type=module", "-e", `
    import { saveTelemetry } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "dashboard.mjs")).href)};
    const ok = saveTelemetry({ id: "nolink", prompt: "p", timestamp: Date.now() }, ${JSON.stringify(tele)});
    if (!ok) process.exit(2);
  `], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr || "save failed without hard links");
  const rows = JSON.parse(fs.readFileSync(tele, "utf8"));
  assert.equal(rows[0].id, "nolink");
  console.log("  ✓ telemetry saves when hard links are unsupported");
}

console.log("\nAll regression checks passed.");
fs.rmSync(TEST_HOME, { recursive: true, force: true });
