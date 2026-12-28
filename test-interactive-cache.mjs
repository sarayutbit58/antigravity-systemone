import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  decideInteractivePicker,
  hasInteractiveFlag,
  parsePickerSelection,
} from "./index.mjs";
import { alreadyLogged } from "./hook.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PREV_HOME = process.env.HOME;

function restoreHome() {
  if (PREV_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = PREV_HOME;
}

function writeSkill(root, folder, name, description) {
  const dir = path.join(root, ".agents", "skills", folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`);
}

function makeWorkspace(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, ".git"));
  return dir;
}

function writeFakeAgy(binDir, outDir) {
  const script = path.join(binDir, "agy");
  fs.writeFileSync(script, `#!/usr/bin/env node
import * as fs from "node:fs";
const outDir = ${JSON.stringify(outDir)};
fs.mkdirSync(outDir, { recursive: true });
const skillsPath = ".agents/skills.json";
fs.writeFileSync(outDir + "/skills.json", fs.existsSync(skillsPath) ? fs.readFileSync(skillsPath) : "");
fs.writeFileSync(outDir + "/argv.json", JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(outDir + "/started", "1");
process.stdout.write("FAKE_AGY_READY\\n");
process.stdin.setEncoding("utf8");
let buf = "";
const timer = setTimeout(() => {
  fs.writeFileSync(outDir + "/stdin.txt", buf);
  process.exit(0);
}, 4000);
process.stdin.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("\\n")) {
    clearTimeout(timer);
    fs.writeFileSync(outDir + "/stdin.txt", buf);
    process.exit(0);
  }
});
`);
  fs.chmodSync(script, 0o755);
}

function runPty(args, { cwd, env, waits, timeoutMs = 10000 }) {
  const helper = `
import os, pty, sys, select, time, json, signal
spec = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec["cwd"])
    os.execvpe(spec["argv"][0], spec["argv"], spec["env"])
output = b""
sent = 0
waits = spec["waits"]
deadline = time.time() + spec["timeout"]
status = None
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if fd in ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        output += chunk
        text = output.decode("utf-8", "replace")
        while sent < len(waits) and waits[sent]["wait"] in text:
            os.write(fd, waits[sent]["send"].encode())
            sent += 1
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid:
        status = st
        break
if status is None:
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    try:
        _, status = os.waitpid(pid, 0)
    except OSError:
        status = 1
end = time.time() + 0.3
while time.time() < end:
    ready, _, _ = select.select([fd], [], [], 0.05)
    if fd not in ready:
        break
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    output += chunk
code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else (128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else 1)
sys.stdout.write(json.dumps({"code": code, "output": output.decode("utf-8", "replace"), "sent": sent}))
`;
  const spec = {
    argv: [process.execPath, path.join(ROOT, "index.mjs"), ...args],
    cwd,
    env,
    waits,
    timeout: timeoutMs / 1000,
  };
  const result = spawnSync("python3", ["-c", helper, JSON.stringify(spec)], {
    encoding: "utf8",
    timeout: timeoutMs + 2000,
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || "pty helper failed");
  }
  return JSON.parse(result.stdout);
}

function startJevStub({ fail = false } = {}) {
  const posts = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body || "{}"); } catch { parsed = {}; }
      posts.push(parsed);
      if (fail) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stub fail" }));
        return;
      }
      const answers = {};
      if (parsed?.questions?.reasoning_effort) {
        answers.reasoning_effort = { score: 1.2, confidence: 0.8 };
      } else {
        for (const id of Object.keys(parsed.questions || {})) answers[id] = { noul: 0.91 };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ answers }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, posts, port: server.address().port });
    });
  });
}

function runHook({ home, transcript, conversationId, workspace, extraEnv = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, "hook.mjs")], {
      env: {
        ...process.env,
        HOME: home,
        AGY_SMART_HOME: home,
        TYPESAFE_API_KEY: "test-key",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.stdin.end(JSON.stringify({
      transcriptPath: transcript,
      conversationId,
      workspacePaths: [workspace],
      cwd: workspace,
    }));
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`hook exit ${code}: ${stderr}`));
      else resolve({ stdout, stderr });
    });
  });
}

function writeTranscript(file, prompts) {
  const lines = prompts.map((content, i) => JSON.stringify({
    type: "USER_INPUT",
    content,
    step_index: i + 1,
  }));
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

console.log("Running interactive picker and hook cache tests...\n");

{
  assert.equal(hasInteractiveFlag(["-i"]), true);
  assert.equal(hasInteractiveFlag(["--prompt-interactive"]), true);
  assert.equal(hasInteractiveFlag(["-i", "hello"]), true);
  assert.equal(hasInteractiveFlag(["--", "-i"]), false);
  assert.equal(hasInteractiveFlag(["-p", "hello"]), false);
  assert.deepEqual(
    decideInteractivePicker({ args: ["-i"], prompt: "", dryRun: false, passThrough: false, stdinIsTTY: true, stdoutIsTTY: true, skillCount: 2 }),
    { status: "open" }
  );
  assert.deepEqual(
    decideInteractivePicker({ args: ["-i"], prompt: "", dryRun: false, passThrough: false, stdinIsTTY: false, stdoutIsTTY: true, skillCount: 2 }),
    { status: "skipped", reason: "not-tty" }
  );
  assert.deepEqual(
    decideInteractivePicker({ args: ["-i", "hello"], prompt: "hello", dryRun: false, passThrough: false, stdinIsTTY: true, stdoutIsTTY: true, skillCount: 2 }),
    { status: "skipped", reason: "has-prompt" }
  );
  assert.deepEqual(
    decideInteractivePicker({ args: ["--dry-run", "-i"], prompt: "", dryRun: true, passThrough: false, stdinIsTTY: true, stdoutIsTTY: true, skillCount: 2 }),
    { status: "skipped", reason: "dry-run" }
  );
  const skills = [{ name: "docker-expert" }, { name: "sql-pro" }];
  assert.deepEqual(parsePickerSelection("1", skills), { status: "selected", skillNames: ["docker-expert"] });
  assert.deepEqual(parsePickerSelection("all", skills), { status: "selected", skillNames: ["docker-expert", "sql-pro"] });
  assert.deepEqual(parsePickerSelection("", skills), { status: "selected", skillNames: [] });
  assert.deepEqual(parsePickerSelection("q", skills), { status: "cancelled", exitCode: 0 });
  console.log("  ✓ picker helpers parse flags, skip reasons, and selections");
}

{
  const teleFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-already-")), "telemetry.json");
  fs.writeFileSync(teleFile, JSON.stringify([
    { id: "ide-1", stepIndex: 5, prompt: "conversation A prompt", conversationId: "conv-a" },
  ]));
  assert.equal(alreadyLogged("conversation A prompt", 6, teleFile, "conv-a"), false, "New turn with same prompt must run");
  fs.rmSync(path.dirname(teleFile), { recursive: true, force: true });
  console.log("  ✓ alreadyLogged still treats a new turn as not logged");
}

{
  const home = makeWorkspace("agy-pick-home-");
  const workspace = makeWorkspace("agy-pick-ws-");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pick-bin-"));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pick-out-"));
  writeSkill(home, "docker-expert", "docker-expert", "Docker.");
  writeSkill(home, "sql-pro", "sql-pro", "SQL.");
  writeFakeAgy(binDir, outDir);
  const env = {
    ...process.env,
    HOME: home,
    AGY_SMART_HOME: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
  };
  try {
    const listed = runPty(["-i"], {
      cwd: workspace,
      env,
      waits: [{ wait: "empty for none", send: "q\n" }],
    });
    assert.equal(listed.output.includes("docker-expert"), true, listed.output);
    assert.equal(listed.output.includes("sql-pro"), true, listed.output);
    assert.equal(listed.code, 0);
    assert.equal(fs.existsSync(path.join(workspace, ".agents", "skills.json")), false);

    const selected = runPty(["-i"], {
      cwd: workspace,
      env,
      waits: [
        { wait: "empty for none", send: "1\n" },
        { wait: "FAKE_AGY_READY", send: "pty-stdin-ok\n" },
      ],
    });
    assert.equal(selected.code, 0, selected.output);
    const firstListed = selected.output.match(/^\s*1\.\s+(\S+)/m)?.[1];
    const secondListed = selected.output.match(/^\s*2\.\s+(\S+)/m)?.[1];
    assert.ok(firstListed && secondListed, selected.output);
    const observed = JSON.parse(fs.readFileSync(path.join(outDir, "skills.json"), "utf8"));
    assert.equal(observed.exclude.includes(firstListed), false, JSON.stringify(observed));
    assert.equal(observed.exclude.includes(secondListed), true, JSON.stringify(observed));
    assert.equal(fs.readFileSync(path.join(outDir, "stdin.txt"), "utf8").includes("pty-stdin-ok"), true);
    assert.equal(fs.existsSync(path.join(workspace, ".agents", "skills.json")), false);

    const none = runPty(["-i"], {
      cwd: workspace,
      env,
      waits: [
        { wait: "empty for none", send: "\n" },
        { wait: "FAKE_AGY_READY", send: "after-none\n" },
      ],
    });
    assert.equal(none.code, 0, none.output);
    const noneJson = JSON.parse(fs.readFileSync(path.join(outDir, "skills.json"), "utf8"));
    assert.equal(noneJson.exclude.includes("docker-expert"), true);
    assert.equal(noneJson.exclude.includes("sql-pro"), true);
    console.log("  ✓ PTY picker lists skills, writes exclude, restores stdin, and supports empty selection");
  } finally {
    restoreHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

{
  const home = makeWorkspace("agy-nontty-home-");
  const workspace = makeWorkspace("agy-nontty-ws-");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nontty-bin-"));
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-nontty-out-"));
  writeSkill(home, "docker-expert", "docker-expert", "Docker.");
  writeFakeAgy(binDir, outDir);
  const started = Date.now();
  const child = spawnSync(process.execPath, [path.join(ROOT, "index.mjs"), "-i"], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: home,
      AGY_SMART_HOME: home,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    },
    encoding: "utf8",
    timeout: 5000,
    input: "",
  });
  const elapsed = Date.now() - started;
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal(elapsed < 4500, true, `non-tty -i hung for ${elapsed}ms`);
  assert.equal((child.stdout || "").includes("Discovered skills:"), false);
  assert.equal(fs.existsSync(path.join(outDir, "started")), true);
  assert.equal(fs.readFileSync(path.join(outDir, "skills.json"), "utf8"), "");

  const dryHome = makeWorkspace("agy-dry-home-");
  const dry = spawnSync(process.execPath, [path.join(ROOT, "index.mjs"), "--dry-run", "-i"], {
    cwd: workspace,
    env: { ...process.env, HOME: dryHome, AGY_SMART_HOME: dryHome },
    encoding: "utf8",
    timeout: 5000,
    input: "",
  });
  assert.equal(dry.status, 0, dry.stderr || dry.stdout);
  assert.equal((dry.stdout || "").includes("Discovered skills:"), false);
  assert.equal(fs.existsSync(path.join(workspace, ".agents", "skills.json")), false);
  assert.equal(fs.existsSync(path.join(dryHome, ".gemini", "config", "hooks.json")), false);
  fs.rmSync(dryHome, { recursive: true, force: true });

  const withPrompt = spawnSync(process.execPath, [path.join(ROOT, "index.mjs"), "--dry-run", "-i", "optimize sql"], {
    cwd: workspace,
    env: { ...process.env, HOME: home, AGY_SMART_HOME: home, TYPESAFE_API_KEY: "" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal((withPrompt.stdout || "").includes("Discovered skills:"), false);
  console.log("  ✓ non-TTY, dry-run, and -i with prompt skip the picker without hanging");
  restoreHome();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
}

{
  const stub = await startJevStub();
  const home = makeWorkspace("agy-hook-cache-");
  const workspace = makeWorkspace("agy-hook-ws-");
  writeSkill(workspace, "docker-expert", "docker-expert", "Docker.");
  const transcript = path.join(home, "t.jsonl");
  const envUrl = { TYPESAFE_API_URL: `http://127.0.0.1:${stub.port}/v1/systemone` };
  try {
    writeTranscript(transcript, ["optimize docker build"]);
    const first = await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(first.stdout.trim(), "{}");
    assert.equal(stub.posts.length, 2, `first turn posts=${stub.posts.length}`);
    const tele1 = JSON.parse(fs.readFileSync(path.join(home, "telemetry.json"), "utf8"));
    assert.equal(tele1.length, 1);
    assert.equal(tele1[0].cacheHit, false);

    const sameTurn = await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(sameTurn.stdout.trim(), "{}");
    assert.equal(stub.posts.length, 2, "same turn must not call Jev again");
    const teleSame = JSON.parse(fs.readFileSync(path.join(home, "telemetry.json"), "utf8"));
    assert.equal(teleSame.length, 1);

    writeTranscript(transcript, ["optimize docker build", "optimize docker build"]);
    const cachedTurn = await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(cachedTurn.stdout.trim(), "{}");
    assert.equal(stub.posts.length, 2, `cache hit posts=${stub.posts.length}`);
    const tele2 = JSON.parse(fs.readFileSync(path.join(home, "telemetry.json"), "utf8"));
    assert.equal(tele2.length, 2);
    assert.equal(tele2[0].cacheHit, true);
    assert.equal(tele2[0].prompt, "optimize docker build");

    writeTranscript(transcript, ["optimize docker build", "optimize docker build", "write a sql query"]);
    await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(stub.posts.length, 4, `prompt change posts=${stub.posts.length}`);

    writeSkill(workspace, "sql-pro", "sql-pro", "SQL.");
    writeTranscript(transcript, ["optimize docker build", "optimize docker build", "write a sql query", "optimize docker build"]);
    await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(stub.posts.length, 6, `skill set change posts=${stub.posts.length}`);

    fs.writeFileSync(path.join(home, "agy-smart.config.json"), JSON.stringify({ threshold: 0.8, maxSkills: 3 }));
    writeTranscript(transcript, [
      "optimize docker build",
      "optimize docker build",
      "write a sql query",
      "optimize docker build",
      "optimize docker build",
    ]);
    await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(stub.posts.length, 8, `config change posts=${stub.posts.length}`);

    fs.writeFileSync(path.join(home, "agy-smart.config.json"), JSON.stringify({ threshold: 0.8, maxSkills: 3, profile: "prod" }));
    writeTranscript(transcript, [
      "optimize docker build",
      "optimize docker build",
      "write a sql query",
      "optimize docker build",
      "optimize docker build",
      "optimize docker build",
    ]);
    await runHook({ home, transcript, conversationId: "conv-cache", workspace, extraEnv: envUrl });
    assert.equal(stub.posts.length, 10, `profile change posts=${stub.posts.length}`);
    console.log("  ✓ hook cache hits across turns and misses on prompt, skills, config, or profile changes");
  } finally {
    stub.server.close();
    restoreHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

{
  const stub = await startJevStub({ fail: true });
  const home = makeWorkspace("agy-hook-err-");
  const workspace = makeWorkspace("agy-hook-err-ws-");
  writeSkill(workspace, "docker-expert", "docker-expert", "Docker.");
  const transcript = path.join(home, "t.jsonl");
  const envUrl = { TYPESAFE_API_URL: `http://127.0.0.1:${stub.port}/v1/systemone` };
  try {
    writeTranscript(transcript, ["optimize docker build"]);
    const first = await runHook({ home, transcript, conversationId: "conv-err", workspace, extraEnv: envUrl });
    assert.equal(first.stdout.trim(), "{}");
    assert.equal(stub.posts.length, 2);
    assert.equal(fs.existsSync(path.join(home, "hook-jev-cache.json")), false);

    writeTranscript(transcript, ["optimize docker build", "optimize docker build"]);
    await runHook({ home, transcript, conversationId: "conv-err", workspace, extraEnv: envUrl });
    assert.equal(stub.posts.length, 4, "failed Jev results must not be cached");
    console.log("  ✓ hook does not cache Jev errors");
  } finally {
    stub.server.close();
    restoreHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

{
  const stub = await startJevStub();
  const home = makeWorkspace("agy-hook-corrupt-");
  const workspace = makeWorkspace("agy-hook-corrupt-ws-");
  writeSkill(workspace, "docker-expert", "docker-expert", "Docker.");
  const transcript = path.join(home, "t.jsonl");
  fs.writeFileSync(path.join(home, "hook-jev-cache.json"), "{not json");
  const envUrl = { TYPESAFE_API_URL: `http://127.0.0.1:${stub.port}/v1/systemone` };
  try {
    writeTranscript(transcript, ["optimize docker build"]);
    const first = await runHook({ home, transcript, conversationId: "conv-corrupt", workspace, extraEnv: envUrl });
    assert.equal(first.stdout.trim(), "{}");
    assert.equal(stub.posts.length, 2);

    fs.rmSync(path.join(home, "hook-jev-cache.json"), { force: true });
    fs.mkdirSync(path.join(home, "hook-jev-cache.json"));
    writeTranscript(transcript, ["optimize docker build", "write a sql query"]);
    const second = await runHook({ home, transcript, conversationId: "conv-corrupt", workspace, extraEnv: envUrl });
    assert.equal(second.stdout.trim(), "{}");
    assert.equal(stub.posts.length, 4);
    console.log("  ✓ corrupt or unwritable hook cache is ignored");
  } finally {
    stub.server.close();
    restoreHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

restoreHome();
console.log("\nAll interactive picker and hook cache tests passed.");
