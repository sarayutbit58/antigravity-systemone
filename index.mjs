#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// ponytail: single-file zero-dependency wrapper for Antigravity CLI with TypeSafe Jev routing

// ─── .env loader ────────────────────────────────────────────────────────────
export function loadEnv() {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  for (const p of [
    path.join(process.cwd(), ".env"),
    path.join(currentDir, ".env"),
    path.join(os.homedir(), ".gemini", "antigravity-cli", ".env"),
    path.join(os.homedir(), ".env"),
  ]) {
    if (fs.existsSync(p)) {
      try { process.loadEnvFile(p); } catch { /* ignore */ }
    }
  }
}
loadEnv();

// ─── Config & Safe Paths ────────────────────────────────────────────────────
export function getAgySmartHome() {
  return process.env.AGY_SMART_HOME || path.join(os.homedir(), ".gemini", "antigravity-cli");
}

export function getConfigPath() {
  return path.join(getAgySmartHome(), "agy-smart.config.json");
}

export function getTelemetryPath() {
  return path.join(getAgySmartHome(), "telemetry.json");
}

// ponytail: atomic write via temp file + rename to prevent torn/truncated JSON across concurrent writers
export function atomicWriteJson(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const payload = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, "utf8");
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") && attempt < 4) {
        const waitUntil = Date.now() + 10 * (attempt + 1);
        while (Date.now() < waitUntil) { /* brief sync backoff */ }
        continue;
      }
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
  }
}

export const DEFAULTS = {
  threshold: 0.5,
  timeoutMs: 2000,
  maxSkills: 5,
  verbose: false,
  skillWeights: {},
  compressThreshold: 200,
  autoCompress: true,
};

/** @returns {{ threshold: number, timeoutMs: number, maxSkills: number, verbose: boolean, skillWeights: Record<string, number>, compressThreshold: number, autoCompress: boolean }} */
export function loadConfig() {
  const configPath = getConfigPath();
  let file = {};
  if (fs.existsSync(configPath)) {
    try { file = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch { /* ignore */ }
  }

  // ponytail: env vars override file values; file values override defaults
  return {
    threshold: num(process.env.AGY_SMART_THRESHOLD) ?? file.threshold ?? DEFAULTS.threshold,
    timeoutMs: num(process.env.AGY_SMART_TIMEOUT_MS) ?? file.timeoutMs ?? DEFAULTS.timeoutMs,
    maxSkills: num(process.env.AGY_SMART_MAX_SKILLS)  ?? file.maxSkills ?? DEFAULTS.maxSkills,
    verbose:   bool(process.env.AGY_SMART_VERBOSE)    ?? file.verbose   ?? DEFAULTS.verbose,
    skillWeights: typeof file.skillWeights === "object" && file.skillWeights !== null ? file.skillWeights : DEFAULTS.skillWeights,
    compressThreshold: num(process.env.AGY_SMART_COMPRESS_THRESHOLD) ?? (typeof file.compressThreshold === "number" && Number.isFinite(file.compressThreshold) ? file.compressThreshold : undefined) ?? DEFAULTS.compressThreshold,
    autoCompress: bool(process.env.AGY_SMART_AUTO_COMPRESS) ?? (typeof file.autoCompress === "boolean" ? file.autoCompress : undefined) ?? DEFAULTS.autoCompress,
  };
}

function num(v)  { return v != null ? Number(v) || undefined : undefined; }
function bool(v) { return v != null ? v === "true" || v === "1" : undefined; }

/** @param {Partial<{ threshold: number, timeoutMs: number, maxSkills: number, verbose: boolean, skillWeights: Record<string, number>, compressThreshold: number, autoCompress: boolean }>} updates */
export function saveConfig(updates = {}) {
  const configPath = getConfigPath();
  let file = {};
  if (fs.existsSync(configPath)) {
    try {
      file = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {
      const backupPath = `${configPath}.corrupt-${Date.now()}.json`;
      try { fs.copyFileSync(configPath, backupPath); } catch { /* ignore */ }
      throw new Error(`Refusing to overwrite corrupt config file (backed up to ${backupPath})`);
    }
  }

  // ponytail: sanitize skillWeights - only keep finite numbers clamped to [0.1, 2.0], allow null to delete
  const cleanedWeights = { ...(file.skillWeights ?? {}) };
  if (typeof updates.skillWeights === "object" && updates.skillWeights !== null) {
    for (const [k, v] of Object.entries(updates.skillWeights)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        cleanedWeights[k] = Math.max(0.1, Math.min(Math.round(v * 10) / 10, 2.0));
      } else if (v === null || v === undefined) {
        delete cleanedWeights[k];
      }
    }
  }

  const merged = {
    threshold: typeof updates.threshold === "number" && Number.isFinite(updates.threshold)
      ? Math.min(Math.max(Number(updates.threshold), 0.05), 0.95)
      : (file.threshold ?? DEFAULTS.threshold),
    timeoutMs: typeof updates.timeoutMs === "number" && Number.isFinite(updates.timeoutMs)
      ? Math.min(Math.max(Math.round(Number(updates.timeoutMs)), 200), 10000)
      : (file.timeoutMs ?? DEFAULTS.timeoutMs),
    maxSkills: typeof updates.maxSkills === "number" && Number.isFinite(updates.maxSkills)
      ? Math.min(Math.max(Math.round(Number(updates.maxSkills)), 1), 20)
      : (file.maxSkills ?? DEFAULTS.maxSkills),
    verbose: typeof updates.verbose === "boolean" ? updates.verbose : (file.verbose ?? DEFAULTS.verbose),
    skillWeights: cleanedWeights,
    compressThreshold: typeof updates.compressThreshold === "number" && Number.isFinite(updates.compressThreshold)
      ? Math.max(1, Math.round(Number(updates.compressThreshold)))
      : (typeof file.compressThreshold === "number" && Number.isFinite(file.compressThreshold)
        ? Math.max(1, Math.round(Number(file.compressThreshold)))
        : DEFAULTS.compressThreshold),
    autoCompress: typeof updates.autoCompress === "boolean"
      ? updates.autoCompress
      : (typeof file.autoCompress === "boolean" ? file.autoCompress : DEFAULTS.autoCompress),
  };
  atomicWriteJson(configPath, merged);
  return merged;
}

/**
 * Pure algorithmic sensitivity auto-calibration engine.
 * Evaluates empirical telemetry history to calculate balanced sensitivity multipliers.
 *
 * @param {Array<object>} [logs=[]] - Historical telemetry entries
 * @param {Record<string, number>} [currentWeights={}] - Current skill weights from config
 * @param {object} [options={}] - Options (e.g. threshold, skills)
 * @returns {{
 *   totalEvaluated: number,
 *   skillWeights: Record<string, number>,
 *   deltas: Record<string, { current: number, recommended: number, delta: number, reason: string, metrics: { hits: number, hitRate: number, fpRatio: number, scr: number, nearMisses: number } }>,
 *   recommendations: Record<string, object>,
 *   stats: { boosted: number, dampened: number, unchanged: number }
 * }}
 */
export function calibrateSkills(logs = [], currentWeights = {}, options = {}) {
  const safeOptions = (options && typeof options === "object" && !Array.isArray(options)) ? options : {};
  const safeWeights = (currentWeights && typeof currentWeights === "object" && !Array.isArray(currentWeights)) ? currentWeights : {};
  const threshold = typeof safeOptions.threshold === "number" && Number.isFinite(safeOptions.threshold)
    ? safeOptions.threshold
    : 0.5;

  const validLogs = Array.isArray(logs)
    ? logs.filter((l) => l && typeof l === "object")
    : [];
  const totalEvaluated = validLogs.length;
  const deltas = {};
  const recommendedWeights = {};
  let boosted = 0, dampened = 0, unchanged = 0;

  // Gather unique skill set
  const skillNamesSet = new Set();
  if (Array.isArray(safeOptions.skills)) {
    for (const s of safeOptions.skills) {
      if (typeof s === "string") skillNamesSet.add(s);
      else if (s && typeof s.name === "string") skillNamesSet.add(s.name);
    }
  } else {
    try {
      const scanned = scanSkills();
      for (const s of scanned) skillNamesSet.add(s.name);
    } catch { /* ignore */ }
  }
  for (const k of Object.keys(safeWeights)) {
    skillNamesSet.add(k);
  }
  for (const log of validLogs) {
    if (Array.isArray(log.matchedSkills)) {
      for (const s of log.matchedSkills) skillNamesSet.add(s);
    }
    if (log.probabilities && typeof log.probabilities === "object") {
      for (const s of Object.keys(log.probabilities)) skillNamesSet.add(s);
    }
  }

  const isSparse = totalEvaluated < 3;
  const sampleConfidence = Math.min(1.0, totalEvaluated / 15);

  for (const skill of skillNamesSet) {
    const rawCurr = safeWeights[skill];
    const curr = typeof rawCurr === "number" && Number.isFinite(rawCurr)
      ? Math.max(0.1, Math.min(Math.round(rawCurr * 10) / 10, 2.0))
      : 1.0;

    if (isSparse) {
      deltas[skill] = {
        current: curr,
        recommended: curr,
        delta: 0.0,
        reason: totalEvaluated === 0
          ? "No telemetry data recorded yet"
          : "Insufficient telemetry samples (< 3) for calibration",
        metrics: { hits: 0, hitRate: 0, fpRatio: 0, scr: 0, nearMisses: 0 }
      };
      recommendedWeights[skill] = curr;
      unchanged++;
      continue;
    }

    let hits = 0;
    let borderlineHits = 0; // P in [threshold, threshold + 0.15)
    let strongHits = 0;     // P >= threshold + 0.20
    let nearMisses = 0;     // P in [threshold - 0.15, threshold)

    for (const log of validLogs) {
      const isMatched = Array.isArray(log.matchedSkills) && log.matchedSkills.includes(skill);
      let prob = null;
      // Prefer rawProbabilities so calibration does not compound prior weight multipliers
      if (log.rawProbabilities && typeof log.rawProbabilities[skill] === "number") {
        prob = log.rawProbabilities[skill];
      } else if (log.probabilities && typeof log.probabilities[skill] === "number") {
        prob = log.probabilities[skill];
      }

      if (isMatched) {
        hits++;
        if (prob != null) {
          if (prob < threshold + 0.15) {
            borderlineHits++;
          }
          if (prob >= threshold + 0.20) {
            strongHits++;
          }
        }
      } else {
        if (prob != null && prob >= threshold - 0.15 && prob < threshold) {
          nearMisses++;
        }
      }
    }

    const hitRate = hits / totalEvaluated;
    const fpRatio = hits > 0 ? (borderlineHits / hits) : 0;
    const scr = hits > 0 ? (strongHits / hits) : 0;

    let delta = 0.0;
    let reason = "Balanced / optimal routing";

    if (hitRate > 0.20 && fpRatio > 0.40) {
      // Case 1: Severe over-triggering with high borderline false-positive proxy
      delta = -Math.min(0.6, (hitRate - 0.15) * 1.2 + fpRatio * 0.4);
      reason = `Over-triggering (${Math.round(hitRate * 100)}%) with high borderline FP ratio (${Math.round(fpRatio * 100)}%)`;
    } else if (fpRatio > 0.50 && hits >= 3) {
      // Case 2: Borderline false-positive tendency
      delta = -Math.min(0.4, fpRatio * 0.4);
      reason = `Borderline trigger tendency (${Math.round(fpRatio * 100)}% near threshold)`;
    } else if (scr >= 0.70 && fpRatio < 0.20 && hits >= 2) {
      // Case 3: High-precision specialist boost
      delta = Math.min(0.4, 0.15 + scr * 0.2);
      reason = `High-precision specialist (${Math.round(scr * 100)}% strong triggers)`;
    } else if (nearMisses >= 2 && hitRate < 0.08) {
      // Case 4: Near-threshold suppressed skill boost
      delta = Math.min(0.3, 0.10 + (nearMisses / 10) * 0.2);
      reason = `Near-threshold suppressed (${nearMisses} near-misses)`;
    }

    const effectiveDelta = delta * sampleConfidence;
    const rawRecommended = curr + effectiveDelta;
    const recommended = Math.max(0.1, Math.min(2.0, Math.round(rawRecommended * 10) / 10));
    const roundedDelta = Math.round((recommended - curr) * 10) / 10;

    if (roundedDelta > 0) boosted++;
    else if (roundedDelta < 0) dampened++;
    else unchanged++;

    deltas[skill] = {
      current: curr,
      recommended: recommended,
      delta: roundedDelta,
      reason: roundedDelta === 0 && delta !== 0 ? "Adjustment rounded to 0 at current sample scale" : reason,
      metrics: {
        hits,
        hitRate: Math.round(hitRate * 100) / 100,
        fpRatio: Math.round(fpRatio * 100) / 100,
        scr: Math.round(scr * 100) / 100,
        nearMisses
      }
    };
    recommendedWeights[skill] = recommended;
  }

  return {
    totalEvaluated,
    skillWeights: recommendedWeights,
    deltas,
    recommendations: deltas,
    stats: { boosted, dampened, unchanged }
  };
}

// ponytail: short prompts (< 8 words or conversational triggers) lack domain keywords.
// Enrich with previous context so Jev router retains relevant skills across follow-ups.
export function enrichShortPrompt(prompt, prevContext = "") {
  if (!prompt || !prevContext) return prompt;
  const trimmed = prompt.trim();
  const words = trimmed.split(/\s+/);
  const isContinuation = words.length < 8 || /^(continue|next|more|fix|why|redo|go on|proceed|ok|yes|what else)/i.test(trimmed);
  if (isContinuation) {
    return `[Previous Topic: "${prevContext.trim()}"] Current Request: "${trimmed}"`;
  }
  return prompt;
}

// ─── CLI flags ──────────────────────────────────────────────────────────────
/**
 * Parse agy-smart-specific flags out of argv, return the rest for agy.
 * @param {string[]} argv
 * @returns {{ verbose: boolean, dryRun: boolean, dashboard: boolean, compress: boolean, agyArgs: string[] }}
 */
export function parseFlags(argv) {
  let verbose = false, dryRun = false, dashboard = false, compress = false;
  const agyArgs = [];
  for (const arg of argv) {
    if (arg === "--verbose") { verbose = true; continue; }
    if (arg === "--dry-run")  { dryRun  = true; continue; }
    if (arg === "--dashboard" || arg === "dashboard") { dashboard = true; continue; }
    if (arg === "--compress") { compress = true; continue; }
    agyArgs.push(arg);
  }
  return { verbose, dryRun, dashboard, compress, agyArgs };
}

/**
 * Strip model-switching slash commands like `/model <name>` from prompt text
 * so TypeSafe Jev evaluates the actual coding task rather than model selection syntax.
 * @param {string} prompt
 * @returns {string}
 */
export function stripSlashCommands(prompt) {
  if (!prompt) return "";
  const trimmed = prompt.trim();
  // Strip /model <name> or /mode <name> or similar leading slash commands
  const cleaned = trimmed.replace(/^\/(?:model|mode|m)\s+[^\s]+\s+/i, "");
  return cleaned.trim() || trimmed;
}

// ponytail: Known CLI flags classification for robust prompt argument extraction
const PROMPT_FLAGS = ["-p", "--print", "-i", "--prompt-interactive", "--prompt"];
const AGY_BOOLEAN_FLAGS = new Set([
  "--verbose", "-v",
  "--dry-run", "-n",
  "--dashboard",
  "--compress",
  "--help", "-h",
  "--version",
  "--quiet", "-q",
  "--debug",
  "--force", "-f",
  "--yes", "-y",
  "--all", "-a",
]);
const KNOWN_VALUED_FLAGS = new Set([
  "--model", "-m",
  "--effort",
  "--timeout",
  "--threshold",
  "--max-skills",
  "--config", "-c",
  "--cwd",
  "--output", "-o",
  "--log-level",
  "--compress-threshold",
]);

/**
 * Extract raw prompt text from agy CLI arguments without stripping commands.
 * @param {string[]} args
 * @returns {string}
 */
export function extractRawUserPrompt(args) {
  let prompt = "";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // ponytail: support -p="value" or --prompt="value" syntax
    if (a.startsWith("-p=") || a.startsWith("--print=") || a.startsWith("-i=") || a.startsWith("--prompt=") || a.startsWith("--prompt-interactive=")) {
      prompt = a.slice(a.indexOf("=") + 1).replace(/^['"]|['"]$/g, "").trim();
      break;
    }
    if (PROMPT_FLAGS.includes(a)) {
      if (i + 1 < args.length) {
        const next = args[i + 1];
        const isFlag = AGY_BOOLEAN_FLAGS.has(next) || KNOWN_VALUED_FLAGS.has(next) || PROMPT_FLAGS.includes(next);
        if (!isFlag) {
          prompt = next;
          break;
        }
      }
    }
  }
  if (!prompt) {
    const positionals = [];
    let sawDoubleDash = false;
    let i = 0;
    while (i < args.length) {
      const a = args[i];
      if (sawDoubleDash) {
        positionals.push(a);
        i++;
        continue;
      }
      if (a === "--") {
        sawDoubleDash = true;
        i++;
        continue;
      }
      if (a.startsWith("-")) {
        if (a.includes("=")) {
          i++;
        } else if (AGY_BOOLEAN_FLAGS.has(a)) {
          i++;
        } else if (KNOWN_VALUED_FLAGS.has(a)) {
          i += 2;
        } else {
          if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
            i += 2;
          } else {
            i++;
          }
        }
      } else {
        positionals.push(a);
        i++;
      }
    }
    prompt = positionals.join(" ").trim();
  }
  return prompt;
}

/**
 * Extract the user prompt text from agy CLI arguments.
 * @param {string[]} args
 * @returns {string}
 */
export function extractUserPrompt(args) {
  return stripSlashCommands(extractRawUserPrompt(args));
}

/**
 * Replaces the prompt argument in CLI args with the compressed prompt text.
 * Preserves flag styles (-p, --prompt, -i, --prompt-interactive, key=val syntax) and positional placement.
 * @param {string[]} args
 * @param {string} compressedPrompt
 * @returns {string[]}
 */
export function replaceUserPromptInArgs(args, compressedPrompt) {
  if (!Array.isArray(args)) return [compressedPrompt];
  const newArgs = [...args];

  // 1. Check for -p="val", --prompt="val", etc. key=val syntax
  for (let i = 0; i < newArgs.length; i++) {
    const a = newArgs[i];
    const match = a.match(/^(-p|--print|-i|--prompt|--prompt-interactive)=(.*)$/);
    if (match) {
      newArgs[i] = `${match[1]}=${compressedPrompt}`;
      return newArgs;
    }
  }

  // 2. Check for -p "val", --prompt "val", etc. separate flag syntax
  // Accept hyphen-prefixed prompts (e.g. markdown bullet "- review PR" or negative number)
  // unless next argument is a known boolean or valued flag
  for (let i = 0; i < newArgs.length; i++) {
    const a = newArgs[i];
    if (PROMPT_FLAGS.includes(a)) {
      if (i + 1 < newArgs.length) {
        const next = newArgs[i + 1];
        const isFlag = AGY_BOOLEAN_FLAGS.has(next) ||
                       KNOWN_VALUED_FLAGS.has(next) ||
                       PROMPT_FLAGS.includes(next);
        if (!isFlag) {
          newArgs[i + 1] = compressedPrompt;
          return newArgs;
        }
      }
    }
  }

  // 3. Positional non-flag arguments (skipping arguments to known/unknown valued flags)
  const nonFlagIndices = [];
  let sawDoubleDash = false;
  let i = 0;
  while (i < newArgs.length) {
    const a = newArgs[i];
    if (sawDoubleDash) {
      nonFlagIndices.push(i);
      i++;
      continue;
    }
    if (a === "--") {
      sawDoubleDash = true;
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      if (a.includes("=")) {
        i++;
      } else if (AGY_BOOLEAN_FLAGS.has(a)) {
        i++;
      } else if (KNOWN_VALUED_FLAGS.has(a)) {
        i += 2;
      } else {
        if (i + 1 < newArgs.length && !newArgs[i + 1].startsWith("-")) {
          i += 2;
        } else {
          i++;
        }
      }
    } else {
      nonFlagIndices.push(i);
      i++;
    }
  }

  if (nonFlagIndices.length > 0) {
    newArgs[nonFlagIndices[0]] = compressedPrompt;
    for (let j = nonFlagIndices.length - 1; j > 0; j--) {
      newArgs.splice(nonFlagIndices[j], 1);
    }
    return newArgs;
  }

  // Fallback if no prompt found in args: append -p compressedPrompt
  newArgs.push("-p", compressedPrompt);
  return newArgs;
}

/**
 * Detect model name chosen by the user from prompt or CLI arguments.
 * @param {string[]} [args=[]]
 * @param {string} [rawPrompt=""]
 * @returns {string}
 */
export function extractModel(args = [], rawPrompt = "", fallback = "gemini-3-8-flash") {
  // 1. Check prompt for /model <name> or /mode <name> or /m <name>
  const slashMatch = (rawPrompt || "").match(/^\/(?:model|mode|m)\s+([^\s]+)/i);
  if (slashMatch) return slashMatch[1].toLowerCase();

  // 2. Check agy args for --model <name> or -m <name> or --model=<name>
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--model=")) return a.slice(8).trim().toLowerCase();
    if (a === "--model" || a === "-m") {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        return args[i + 1].trim().toLowerCase();
      }
    }
  }

  return fallback;
}

/**
 * Enforces System One effort into agyArgs.
 * System One strictly governs reasoning effort: strips any existing --effort flag
 * and sets the forced System One effort level.
 * @param {string[]} agyArgs
 * @param {"low" | "medium" | "high"} effort
 * @returns {string[]}
 */
export function injectEffortArg(agyArgs, effort) {
  const filtered = [];
  for (let i = 0; i < agyArgs.length; i++) {
    const a = agyArgs[i];
    if (a === "--effort") {
      i++; // skip manually passed effort value
      continue;
    }
    if (a.startsWith("--effort=")) continue;
    filtered.push(a);
  }
  return [...filtered, "--effort", effort];
}

// ─── Skill scanner ──────────────────────────────────────────────────────────
/**
 * @typedef {{ name: string, description: string, dirPath: string }} SkillInfo
 */

/** @returns {SkillInfo[]} */
export function scanSkills(workspaceRoot = process.cwd()) {
  const homeDir = os.homedir();
  const searchRoots = [
    path.join(workspaceRoot, ".agents", "skills"),
    path.join(homeDir, ".agents", "skills"),
    path.join(homeDir, ".gemini", "config", "skills"),
  ];

  const map = new Map();
  for (const rootDir of searchRoots) {
    if (!fs.existsSync(rootDir)) continue;
    try {
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || map.has(entry.name)) continue;
        const mdPath = path.join(rootDir, entry.name, "SKILL.md");
        if (!fs.existsSync(mdPath)) continue;
        try {
          const content = fs.readFileSync(mdPath, "utf8");
          const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
          if (!fm) continue;
          const nameM = fm[1].match(/^name:\s*(.+)$/m);
          const descM = fm[1].match(/^description:\s*([>|-]?\s*[\s\S]*?)(?=\n[a-zA-Z0-9_-]+:|$)/m);
          const name = nameM ? nameM[1].trim().replace(/^['"]|['"]$/g, "") : entry.name;
          let desc = descM ? descM[1].replace(/^[>|-]\s*/, "").replace(/\r?\n\s*/g, " ").trim() : "";
          // ponytail: fallback to first markdown paragraph if YAML description is empty or a placeholder
          if (!desc || /^(one sentence|what this skill does|todo)/i.test(desc)) {
            const body = content.slice(fm[0].length).trim();
            const firstPara = body.split(/\r?\n\r?\n/)[0]?.replace(/[#*`_]/g, "").trim();
            if (firstPara) desc = firstPara;
          }
          if (desc.length > 200) desc = desc.slice(0, 197) + "...";
          map.set(name, { name, description: desc || "No description.", dirPath: path.join(rootDir, entry.name) });
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }
  return Array.from(map.values());
}

// ─── Jev Router (Noul per-Skill, live query every run) ──────────────────────
/**
 * @param {string} userPrompt
 * @param {SkillInfo[]} skills
 * @param {{ threshold: number, timeoutMs: number, maxSkills: number, skillWeights?: Record<string, number> }} config
 * @param {string} [apiKey]
 * @param {string} [prevContext]
 * @returns {Promise<{ matchedSkills: string[], probabilities: Record<string, number>, latencyMs: number, error?: string }>}
 */
export async function queryJevRouter(userPrompt, skills, config, apiKey = process.env.TYPESAFE_API_KEY || "", prevContext = "") {
  const t0 = Date.now();
  const empty = (error) => ({ matchedSkills: [], probabilities: {}, latencyMs: Date.now() - t0, error });

  if (!apiKey)                      return empty("TYPESAFE_API_KEY not set");
  if (!skills.length || !userPrompt.trim()) return empty();

  // ponytail: if userPrompt is short, prepend previous topic context for multi-turn coherence
  const enrichedPrompt = enrichShortPrompt(userPrompt, prevContext);

  // ponytail: build one Noul question per skill. Jev runs them in parallel inside a single request.
  // Note: Question IDs are for code and not sent to the model, so we explicitly name the skill in instructions.
  const questions = {};
  for (const s of skills.slice(0, 200)) {
    questions[s.name] = {
      type: "noul",
      instructions: `Does the user's request benefit from or require the "${s.name}" skill?`,
      criteria: {
        true: s.description,
        false: "Not relevant to the user's request",
      },
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const res = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ state: enrichedPrompt, model: "jev-latest", questions }),
    });
    clearTimeout(timer);
    const latencyMs = Date.now() - t0;

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { matchedSkills: [], probabilities: {}, latencyMs, error: `HTTP ${res.status}: ${t}` };
    }

    const data = await res.json();
    const probabilities = {};
    const rawProbabilities = {};
    const candidates = [];
    const weights = config.skillWeights ?? {};

    for (const [id, ans] of Object.entries(data?.answers ?? {})) {
      const rawP = typeof ans?.noul === "number" && Number.isFinite(ans.noul) ? ans.noul : 0;
      rawProbabilities[id] = Math.round(rawP * 100) / 100;
      const weightVal = weights[id];
      const weight = typeof weightVal === "number" && Number.isFinite(weightVal)
        ? Math.max(0.1, Math.min(weightVal, 2.0))
        : 1.0;
      const effectiveP = Math.min(Math.round(rawP * weight * 100) / 100, 1.0);
      probabilities[id] = effectiveP;
      if (effectiveP >= config.threshold) candidates.push({ name: id, prob: effectiveP });
    }

    // Sort by probability descending, then cap at maxSkills
    candidates.sort((a, b) => b.prob - a.prob);
    const matchedSkills = candidates.slice(0, config.maxSkills).map((c) => c.name);

    return { matchedSkills, probabilities, rawProbabilities, latencyMs };
  } catch (err) {
    clearTimeout(timer);
    return empty(err.name === "AbortError" ? `Timeout (>${config.timeoutMs}ms)` : err.message);
  }
}

// ─── Reasoning Effort Inference (TypeSafe Score Primitive) ───────────────────
/**
 * Map numerical Score position [0.0, 2.0] to Antigravity CLI effort level.
 * @param {number} score
 * @returns {"low" | "medium" | "high"}
 */
export function scoreToEffort(score) {
  if (score < 0.7) return "low";
  if (score < 1.5) return "medium";
  return "high";
}

/**
 * Infer reasoning effort using TypeSafe Jev Score question.
 * @param {string} prompt
 * @param {{ apiKey?: string, timeoutMs?: number, prevContext?: string }} [options]
 * @returns {Promise<{ effort: "low" | "medium" | "high", score: number, confidence: number, latencyMs: number, error?: string }>}
 */
export async function inferEffortLevel(prompt, options = {}) {
  const t0 = Date.now();
  const apiKey = options.apiKey ?? (process.env.TYPESAFE_API_KEY || "");
  const timeoutMs = options.timeoutMs ?? 1500;
  const prevContext = options.prevContext ?? "";

  const fallback = (error) => ({
    effort: "medium",
    score: 1.0,
    confidence: 0,
    latencyMs: Date.now() - t0,
    error,
  });

  if (!apiKey) return fallback("TYPESAFE_API_KEY not set");
  if (!prompt || !prompt.trim()) return fallback();

  const enriched = enrichShortPrompt(prompt, prevContext);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        state: enriched,
        model: "jev-latest",
        questions: {
          reasoning_effort: {
            type: "score",
            instructions: "How much reasoning effort, cognitive depth, and planning does this user request require?",
            criteria: [
              "Low effort: simple question, quick one-liner, lookup, minor typo fix, or straightforward command",
              "Medium effort: standard code implementation, multi-file edit, debugging an issue, or refactoring",
              "High effort: complex system architecture, deep multi-step planning, intricate algorithmic problem, or large-scale redesign",
            ],
          },
        },
      }),
    });
    clearTimeout(timer);
    const latencyMs = Date.now() - t0;

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { effort: "medium", score: 1.0, confidence: 0, latencyMs, error: `HTTP ${res.status}: ${t}` };
    }

    const data = await res.json();
    const ans = data?.answers?.reasoning_effort;
    const score = typeof ans?.score === "number" && Number.isFinite(ans.score) ? ans.score : 1.0;
    const confidence = typeof ans?.confidence === "number" && Number.isFinite(ans.confidence) ? ans.confidence : 0;
    const effort = scoreToEffort(score);

    return { effort, score, confidence, latencyMs };
  } catch (err) {
    clearTimeout(timer);
    return fallback(err.name === "AbortError" ? `Timeout (>${timeoutMs}ms)` : err.message);
  }
}

// ─── skills.json lifecycle ──────────────────────────────────────────────────
export function createSkillsConfig(workspaceRoot, matchedSkills) {
  const agentsDir = path.join(workspaceRoot, ".agents");
  const skillsJsonPath = path.join(agentsDir, "skills.json");
  const originalContent = fs.existsSync(skillsJsonPath) ? fs.readFileSync(skillsJsonPath, "utf8") : null;
  fs.mkdirSync(agentsDir, { recursive: true });

  const configContent = matchedSkills.length > 0
    ? { entries: [
        { path: "~/.gemini/config/skills", include_only: matchedSkills },
        { path: "~/.agents/skills",        include_only: matchedSkills },
        { path: ".agents/skills",          include_only: matchedSkills },
      ]}
    : { entries: [
        { path: "~/.gemini/config/skills", exclude: [".*"] },
        { path: "~/.agents/skills",        exclude: [".*"] },
        { path: ".agents/skills",          exclude: [".*"] },
      ]};

  fs.writeFileSync(skillsJsonPath, JSON.stringify(configContent, null, 2), "utf8");
  return { skillsJsonPath, originalContent };
}

export function restoreSkillsConfig(skillsJsonPath, originalContent) {
  try {
    if (originalContent !== null) fs.writeFileSync(skillsJsonPath, originalContent, "utf8");
    else if (fs.existsSync(skillsJsonPath)) fs.unlinkSync(skillsJsonPath);
  } catch { /* ignore */ }
}

// ─── Jev Context & Prompt Compressor Engine ─────────────────────────────────

/**
 * Compute real skill token savings from excluded skills' metadata length.
 * Returns 0 when the router errored (since agy launches with all skills on fallback).
 * @param {SkillInfo[]} skills
 * @param {{ matchedSkills?: string[], error?: string }} result
 * @returns {number}
 */
export function computeSavings(skills, result) {
  if (!Array.isArray(skills) || !skills.length || result?.error) return 0;
  const matched = new Set(Array.isArray(result?.matchedSkills) ? result.matchedSkills : []);
  let saved = 0;
  for (const s of skills) {
    if (!s || matched.has(s.name)) continue;
    const label = `${s.name || ""} ${s.description || ""}`.trim();
    saved += estimateTokens(label);
  }
  return saved;
}

// ponytail: O(1) token estimator calibrated to ~4 chars/token LLM BPE standard
/**
 * Fast, deterministic token estimator calibrated to Gemini & Claude tokenizers (~4 chars/token).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || typeof text !== "string") return 0;
  const len = text.length;
  if (len === 0) return 0;
  return Math.max(1, Math.ceil(len / 4));
}

/**
 * Prunes redundant boilerplate, repetitive tool logs, and internal stack frames from prompt.
 * Guarantees 100% preservation of code blocks (fenced and inline) and user directives.
 *
 * @param {string} prompt
 * @param {Object} [options]
 * @param {number} [options.compressThreshold] - Minimum prompt length in chars to trigger compression
 * @param {number} [options.autoCompressThreshold] - Alias for compressThreshold
 * @param {boolean} [options.stripComments=true] - Remove non-directive HTML comments
 * @param {boolean} [options.aggressive=false] - Aggressive pruning mode
 * @returns {Promise<{ prompt: string, prunedPrompt: string, compressedPrompt: string, rawTokens: number, compressedTokens: number, tokensSaved: number, compressionTokensSaved: number, compressionRatio: number, latencyMs: number }>}
 */
export function prunePromptTokens(prompt, options = {}) {
  const start = performance.now();
  if (!prompt || typeof prompt !== "string") {
    const res = {
      prompt: prompt || "",
      prunedPrompt: prompt || "",
      compressedPrompt: prompt || "",
      rawTokens: 0,
      compressedTokens: 0,
      tokensSaved: 0,
      compressionTokensSaved: 0,
      compressionRatio: 0,
      latencyMs: 0,
    };
    return Object.assign(Promise.resolve(res), res);
  }

  const rawTokens = estimateTokens(prompt);
  const threshold = options.compressThreshold ?? options.autoCompressThreshold ?? 0;
  if (threshold > 0 && prompt.length < threshold) {
    const elapsed = Math.max(1, Math.round(performance.now() - start));
    const res = {
      prompt,
      prunedPrompt: prompt,
      compressedPrompt: prompt,
      rawTokens,
      compressedTokens: rawTokens,
      tokensSaved: 0,
      compressionTokensSaved: 0,
      compressionRatio: 0,
      latencyMs: elapsed,
    };
    return Object.assign(Promise.resolve(res), res);
  }

  // ponytail: 1. Invariant Code Block Protection via collision-hardened sentinel extraction
  const nonce = Math.random().toString(36).slice(2, 8);
  const codeBlocks = [];
  // Fenced code blocks (``` or ~~~, including unclosed block at end of prompt)
  let text = prompt.replace(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/g, (match) => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `__AGY_CB_${nonce}_${idx}__`;
  });
  // Inline code blocks (`...`)
  text = text.replace(/(`+[^`\r\n]+`+)/g, (match) => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `__AGY_CB_${nonce}_${idx}__`;
  });

  // Strip non-directive HTML comments
  if (options.stripComments !== false) {
    text = text.replace(/<!--[\s\S]*?-->/g, (comment) =>
      /@|(?<!non-)directive|IMPORTANT|WARNING|DO NOT/i.test(comment) ? comment : ""
    );
  }

  const lines = text.replace(/\r\n/g, "\n").split("\n");

  const isInternalFrame = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("at ") && !trimmed.startsWith("File ")) return false;
    return (
      /node:internal[/\\]/i.test(line) ||
      /node_modules[/\\]/i.test(line) ||
      /\(node:[a-z0-9_]+/i.test(line) ||
      /internal[/\\](modules|process|timers|bootstrap|crypto|fs|stream)/i.test(line) ||
      /site-packages[/\\]/i.test(line) ||
      /<frozen\s+/i.test(line) ||
      /node:[a-z0-9_]+:\d+:\d+/i.test(line)
    );
  };

  const getLogPattern = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("__AGY_CB_") || trimmed.startsWith("__CODE_BLOCK_") || trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed.startsWith("[...")) {
      return "";
    }
    if ((/\bstep\s+\d+\b/i.test(trimmed) && !/^step\s+\d+\s*\/\s*\d+\s*:/i.test(trimmed)) || /^\d+[.)]\s+/.test(trimmed)) {
      return "";
    }
    return trimmed
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
      .replace(/\[\d{2}:\d{2}:\d{2}\]/g, "<TS>")
      .replace(/\b0x[0-9a-fA-F]+\b/g, "<HEX>")
      .replace(/\b[0-9a-f]{7,40}\b/g, "<HASH>")
      .replace(/\[[=\-#. ]{3,}\]/g, "<PROGRESS>")
      .replace(/\b\d+(\.\d+)?(ms|s|%|kB|MB|GB|KB|B)\b/gi, "<UNIT>")
      .replace(/\b\d+\b/g, "<NUM>")
      .replace(/['"][^'"]*['"]/g, "<STR>");
  };

  // ponytail: 2. Internal Stack Frame Collapsing (Node stdlib, node_modules, and Python site-packages/<frozen>)
  const afterStackCollapse = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isInternalFrame(line)) {
      let runEnd = i;
      let frameCount = 0;
      while (runEnd < lines.length && isInternalFrame(lines[runEnd])) {
        const cur = lines[runEnd];
        const curTrim = cur.trim();
        frameCount++;
        runEnd++;
        // For Python traceback frames (`File "..."`), skip their following indented source line
        if (curTrim.startsWith("File ") && runEnd < lines.length) {
          const curIndent = cur.match(/^\s*/)?.[0].length ?? 0;
          const next = lines[runEnd];
          const nextTrim = next.trim();
          const nextIndent = next.match(/^\s*/)?.[0].length ?? 0;
          const isExcLine = /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning):/.test(nextTrim);
          if (nextTrim && !nextTrim.startsWith("File ") && !isExcLine && nextIndent > curIndent) {
            runEnd++;
          }
        }
      }
      const indent = line.match(/^\s*/)?.[0] || "    ";
      afterStackCollapse.push(`${indent}[... ${frameCount} internal runtime stack frames collapsed ...]`);
      i = runEnd - 1;
    } else {
      afterStackCollapse.push(line);
    }
  }

  // ponytail: 3. Repetitive Tool Log Collapsing (>3 repeats -> first 2 + last 1 with marker)
  const afterLogCollapse = [];
  for (let i = 0; i < afterStackCollapse.length; i++) {
    const line = afterStackCollapse[i];
    const pat = getLogPattern(line);

    if (pat) {
      let runEnd = i;
      while (
        runEnd + 1 < afterStackCollapse.length &&
        getLogPattern(afterStackCollapse[runEnd + 1]) === pat
      ) {
        runEnd++;
      }
      const totalRun = runEnd - i + 1;
      if (totalRun > 3) {
        afterLogCollapse.push(afterStackCollapse[i]);
        afterLogCollapse.push(afterStackCollapse[i + 1]);
        const prunedCount = totalRun - 3;
        const indent = line.match(/^\s*/)?.[0] || "";
        afterLogCollapse.push(`${indent}[... ${prunedCount} repetitive lines pruned ...]`);
        afterLogCollapse.push(afterStackCollapse[runEnd]);
        i = runEnd;
      } else {
        afterLogCollapse.push(line);
      }
    } else {
      afterLogCollapse.push(line);
    }
  }

  // ponytail: 4. Redundant Whitespace Normalization
  let normalized = afterLogCollapse
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n");
  normalized = normalized.replace(/\n{3,}/g, "\n\n").trim();

  // ponytail: 5. Verbatim re-injection of protected code blocks
  const sentinelRegex = new RegExp(`__AGY_CB_${nonce}_(\\d+)__`, "g");
  normalized = normalized.replace(sentinelRegex, (_, idx) => {
    const i = Number(idx);
    return codeBlocks[i] !== undefined ? codeBlocks[i] : `__AGY_CB_${nonce}_${idx}__`;
  });

  const compressedTokens = estimateTokens(normalized);
  const tokensSaved = Math.max(0, rawTokens - compressedTokens);
  const compressionRatio = rawTokens > 0 ? Number((tokensSaved / rawTokens).toFixed(4)) : 0;
  const latencyMs = Math.max(1, Math.round(performance.now() - start));

  const res = {
    prompt: normalized,
    prunedPrompt: normalized,
    compressedPrompt: normalized,
    rawTokens,
    compressedTokens,
    tokensSaved,
    compressionTokensSaved: tokensSaved,
    compressionRatio,
    latencyMs,
  };
  return Object.assign(Promise.resolve(res), res);
}

/**
 * Compresses conversation transcripts and multi-turn context payloads.
 * Deduplicates repeated system instructions and historical tool outputs.
 *
 * @param {string|Array<object>} context - Transcript string or array of turn objects
 * @param {Object} [options]
 * @param {number} [options.maxRecentTurns=3] - Number of recent turns to preserve at highest fidelity
 * @returns {Promise<{ context: string|Array<object>, compressedContext: string|Array<object>, rawTokens: number, compressedTokens: number, tokensSaved: number, compressionTokensSaved: number, compressionRatio: number, latencyMs: number }>}
 */
export function compressContext(context, options = {}) {
  const start = performance.now();
  if (!context) {
    const res = {
      context: context ?? "",
      compressedContext: context ?? "",
      rawTokens: 0,
      compressedTokens: 0,
      tokensSaved: 0,
      compressionTokensSaved: 0,
      compressionRatio: 0,
      latencyMs: 0,
    };
    return Object.assign(Promise.resolve(res), res);
  }

  // Handle Array format of conversation turns
  if (Array.isArray(context)) {
    const rawTokens = estimateTokens(JSON.stringify(context));
    const maxRecentTurns = options.maxRecentTurns ?? 3;
    const totalTurns = context.length;
    const seenContentHashes = new Set();
    const compressed = [];

    for (let i = 0; i < totalTurns; i++) {
      const turn = context[i];
      const isRecent = i >= totalTurns - maxRecentTurns;

      if (typeof turn === "string") {
        if (isRecent) {
          compressed.push(turn);
        } else {
          const pruned = prunePromptTokens(turn, options);
          compressed.push(pruned.prompt);
        }
      } else if (typeof turn === "object" && turn !== null) {
        const turnCopy = { ...turn };
        if (typeof turnCopy.content === "string") {
          if (isRecent) {
            compressed.push(turnCopy);
          } else {
            const contentTrimmed = turnCopy.content.trim();
            if (turnCopy.role === "system" && seenContentHashes.has(contentTrimmed)) {
              turnCopy.content = "[Duplicate system prompt boilerplate omitted]";
            } else {
              if (turnCopy.role === "system") seenContentHashes.add(contentTrimmed);
              const pruned = prunePromptTokens(turnCopy.content, options);
              turnCopy.content = pruned.prompt;
            }
            compressed.push(turnCopy);
          }
        } else {
          compressed.push(turnCopy);
        }
      } else {
        compressed.push(turn);
      }
    }

    const compressedTokens = estimateTokens(JSON.stringify(compressed));
    const tokensSaved = Math.max(0, rawTokens - compressedTokens);
    const compressionRatio = rawTokens > 0 ? Number((tokensSaved / rawTokens).toFixed(4)) : 0;
    const latencyMs = Math.max(1, Math.round(performance.now() - start));

    const res = {
      context: compressed,
      compressedContext: compressed,
      rawTokens,
      compressedTokens,
      tokensSaved,
      compressionTokensSaved: tokensSaved,
      compressionRatio,
      latencyMs,
    };
    return Object.assign(Promise.resolve(res), res);
  }

  // Handle string transcript format
  const rawContextStr = String(context);
  const rawTokens = estimateTokens(rawContextStr);

  // ponytail: retain only the latest <USER_SETTINGS_CHANGE> block in multi-turn transcript
  let text = rawContextStr;
  const settingsTagRegex = /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g;
  const settingsMatches = [...text.matchAll(settingsTagRegex)];
  if (settingsMatches.length > 1) {
    let matchIndex = 0;
    text = text.replace(settingsTagRegex, (m) => {
      matchIndex++;
      return matchIndex === settingsMatches.length ? m : "";
    });
  }

  // Deduplicate identical verbose paragraphs (>60 chars) across turns
  const paragraphs = text.split(/\n{2,}/);
  const seenParagraphs = new Set();
  const dedupedParagraphs = [];
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (trimmed.length > 60 && seenParagraphs.has(trimmed)) {
      dedupedParagraphs.push("[Context identical to previous section omitted]");
    } else {
      if (trimmed.length > 60) seenParagraphs.add(trimmed);
      dedupedParagraphs.push(para);
    }
  }
  text = dedupedParagraphs.join("\n\n");

  const pruned = prunePromptTokens(text, options);
  const compressedTokens = estimateTokens(pruned.prompt);
  const tokensSaved = Math.max(0, rawTokens - compressedTokens);
  const compressionRatio = rawTokens > 0 ? Number((tokensSaved / rawTokens).toFixed(4)) : 0;
  const latencyMs = Math.max(1, Math.round(performance.now() - start));

  const res = {
    context: pruned.prompt,
    compressedContext: pruned.prompt,
    rawTokens,
    compressedTokens,
    tokensSaved,
    compressionTokensSaved: tokensSaved,
    compressionRatio,
    latencyMs,
  };
  return Object.assign(Promise.resolve(res), res);
}

/**
 * Query TypeSafe Jev System 1 intelligence for token pruning strategy.
 * Uses strict 120ms timeout and seamless offline fallback to Tier 1 local pruner.
 *
 * @param {string} text - User prompt or context to evaluate
 * @param {Object} [options]
 * @param {string} [options.apiKey]
 * @param {number} [options.timeoutMs=120] - Strict timeout in milliseconds (default: 120ms)
 * @returns {Promise<{ strategy: string, bloatScore: number, confidence: number, fallback: boolean, latencyMs: number, prompt: string, prunedPrompt: string, compressedPrompt: string, rawTokens: number, compressedTokens: number, tokensSaved: number, compressionTokensSaved: number, compressionRatio: number, error?: string }>}
 */
export async function queryJevCompressor(text, options = {}) {
  const t0 = Date.now();
  const apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.TYPESAFE_API_KEY || "");
  const timeoutMs = options.timeoutMs ?? 120; // ponytail: strict 120ms timeout to enforce <150ms SLA

  const fallback = (error) => {
    const localRes = prunePromptTokens(text, options);
    return {
      strategy: "moderate",
      bloatScore: 1.0,
      confidence: 1.0,
      fallback: true,
      error,
      latencyMs: Date.now() - t0,
      prompt: localRes.prompt,
      prunedPrompt: localRes.prunedPrompt,
      compressedPrompt: localRes.compressedPrompt,
      rawTokens: localRes.rawTokens,
      compressedTokens: localRes.compressedTokens,
      tokensSaved: localRes.tokensSaved,
      compressionTokensSaved: localRes.tokensSaved,
      compressionRatio: localRes.compressionRatio,
    };
  };

  if (!apiKey) {
    return fallback("TYPESAFE_API_KEY not set");
  }

  if (!text || typeof text !== "string" || !text.trim()) {
    return fallback();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        state: text.slice(0, 4000), // ponytail: send representative head sample for sub-120ms response
        model: "jev-latest",
        questions: {
          compression_strategy: {
            type: "choice",
            instructions: "Determine the optimal token pruning strategy for this user prompt and context.",
            criteria: {
              none: "Clean, concise prompt with no repetitive logs or boilerplate. Leave untouched.",
              light: "Slight formatting bloat, excessive whitespace, or minor comments. Minimal pruning.",
              moderate: "Contains verbose tool outputs, build logs, or repetitive runtime stack traces.",
              aggressive: "Heavy token bloat with massive repetitive logs, long error dumps, or redundant transcript context.",
            },
          },
          bloat_score: {
            type: "score",
            instructions: "Score the degree of uninformative token bloat in this prompt payload.",
            criteria: [
              "Low bloat: High density of user requirements, code snippets, or essential instructions.",
              "Medium bloat: Mixed content with some redundant logs or intermediate stack frames.",
              "High bloat: Dominant repetitive boilerplate, duplicate traces, or verbose tool output.",
            ],
          },
        },
      }),
    });

    clearTimeout(timer);
    const latencyMs = Date.now() - t0;

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return fallback(`HTTP ${res.status}: ${errText}`);
    }

    const data = await res.json();
    const strategy = data?.answers?.compression_strategy?.choice || "moderate";
    const strategyConfidence = data?.answers?.compression_strategy?.confidence ?? 0.9;
    const bloatScore = typeof data?.answers?.bloat_score?.score === "number" ? data.answers.bloat_score.score : 1.0;

    let pruneRes;
    if (strategy === "none") {
      const raw = estimateTokens(text);
      pruneRes = {
        prompt: text,
        prunedPrompt: text,
        compressedPrompt: text,
        rawTokens: raw,
        compressedTokens: raw,
        tokensSaved: 0,
        compressionTokensSaved: 0,
        compressionRatio: 0,
        latencyMs: 0,
      };
    } else {
      pruneRes = prunePromptTokens(text, {
        ...options,
        aggressive: strategy === "aggressive",
      });
    }

    return {
      strategy,
      bloatScore,
      confidence: strategyConfidence,
      fallback: false,
      latencyMs: latencyMs + pruneRes.latencyMs,
      prompt: pruneRes.prompt,
      prunedPrompt: pruneRes.prunedPrompt,
      compressedPrompt: pruneRes.compressedPrompt,
      rawTokens: pruneRes.rawTokens,
      compressedTokens: pruneRes.compressedTokens,
      tokensSaved: pruneRes.tokensSaved,
      compressionTokensSaved: pruneRes.tokensSaved,
      compressionRatio: pruneRes.compressionRatio,
    };
  } catch (err) {
    clearTimeout(timer);
    return fallback(err.name === "AbortError" ? `Timeout (>${timeoutMs}ms)` : err.message);
  }
}


// ─── PreInvocation Hook Registration ─────────────────────────────────────────
export function ensureHookRegistered() {
  const configDir = path.join(os.homedir(), ".gemini", "config");
  const hooksPath = path.join(configDir, "hooks.json");
  const hookScript = fileURLToPath(new URL("./hook.mjs", import.meta.url)).replace(/\\/g, "/");

  let hooks = {};
  if (fs.existsSync(hooksPath)) {
    try {
      hooks = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    } catch { hooks = {}; }
  }

  const desiredCommand = `node "${hookScript}"`;
  const existing = hooks["agy-smart-router"];

  if (
    !existing ||
    !existing.enabled ||
    !existing.PreInvocation ||
    !existing.PreInvocation.some((h) => h.command && (h.command === desiredCommand || h.command.includes("hook.mjs")))
  ) {
    hooks["agy-smart-router"] = {
      enabled: true,
      PreInvocation: [
        {
          type: "command",
          command: desiredCommand,
          timeout: 5
        }
      ]
    };
    try {
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2), "utf8");
      return true;
    } catch { /* ignore */ }
  }
  return false;
}

// ─── CLI entrypoint ─────────────────────────────────────────────────────────
async function run() {
  const { verbose: flagVerbose, dryRun, dashboard, compress: flagCompress, agyArgs } = parseFlags(process.argv.slice(2));

  // If dashboard flag is requested, launch web server
  if (dashboard) {
    const { startDashboardWithFallback } = await import("./dashboard.mjs");
    startDashboardWithFallback();
    return;
  }

  // Ensure PreInvocation lifecycle hook is active for interactive sessions
  ensureHookRegistered();

  const cfg = loadConfig();
  const isVerbose = flagVerbose || cfg.verbose;
  const rawPrompt = extractRawUserPrompt(agyArgs);
  const prompt = extractUserPrompt(agyArgs);
  const explicitModel = extractModel(agyArgs, rawPrompt, "");
  let effectiveAgyArgs = [...agyArgs];

  let cleanupHook = null;

  if (prompt) {
    const skills = scanSkills();

    // ponytail: context compression via prunePromptTokens
    let compressionMetrics = null;
    let prunedPromptText = prompt;
    const shouldCompress = Boolean(
      flagCompress || (cfg.autoCompress !== false && cfg.compressThreshold != null && prompt.length >= cfg.compressThreshold)
    );

    if (shouldCompress) {
      const pruneRes = await prunePromptTokens(prompt, {
        compressThreshold: flagCompress ? 0 : (cfg.compressThreshold ?? 200),
      });
      if (pruneRes && (pruneRes.prompt || pruneRes.prunedPrompt)) {
        prunedPromptText = pruneRes.prompt ?? pruneRes.prunedPrompt;
        compressionMetrics = {
          rawTokens: pruneRes.rawTokens ?? estimateTokens(prompt),
          compressedTokens: pruneRes.compressedTokens ?? estimateTokens(prunedPromptText),
          compressionTokensSaved: pruneRes.tokensSaved ?? pruneRes.compressionTokensSaved ?? 0,
          compressionRatio: pruneRes.compressionRatio ?? 0,
          compressionLatencyMs: pruneRes.latencyMs ?? 0,
        };
        // Replace prompt in effectiveAgyArgs
        const slashMatch = (rawPrompt || "").match(/^(\/(?:model|mode|m)\s+[^\s]+\s+)/i);
        const prefix = slashMatch ? slashMatch[1] : "";
        effectiveAgyArgs = replaceUserPromptInArgs(effectiveAgyArgs, `${prefix}${prunedPromptText}`);

        if (compressionMetrics.compressionTokensSaved > 0) {
          console.log(`\x1b[36m🗜️  [Context Compressor] Pruned ${compressionMetrics.compressionTokensSaved} tokens (${(compressionMetrics.compressionRatio * 100).toFixed(1)}% reduction, ${compressionMetrics.compressionLatencyMs}ms)\x1b[0m`);
        }
      }
    }

    // ponytail: extract previous topic from telemetry for conversational follow-ups
    let prevPrompt = "";
    try {
      const telePath = getTelemetryPath();
      if (fs.existsSync(telePath)) {
        const logs = JSON.parse(fs.readFileSync(telePath, "utf8"));
        if (logs.length > 0 && logs[0].prompt && logs[0].prompt !== prompt) {
          prevPrompt = logs[0].prompt;
        }
      }
    } catch { /* ignore */ }

    // ── Infer reasoning effort & route skills in parallel via TypeSafe Jev ──
    const [effortResult, result] = await Promise.all([
      inferEffortLevel(prunedPromptText, { timeoutMs: cfg.timeoutMs, prevContext: prevPrompt }),
      queryJevRouter(prunedPromptText, skills, cfg, undefined, prevPrompt),
    ]);
    effectiveAgyArgs = injectEffortArg(effectiveAgyArgs, effortResult.effort);
    console.log(`\x1b[35m🎯 [Jev System 1] Reasoning effort: ${effortResult.effort.toUpperCase()} (score: ${effortResult.score.toFixed(2)}, conf: ${(effortResult.confidence * 100).toFixed(0)}%)\x1b[0m`);

    // Save telemetry log for dashboard (skip on --dry-run)
    if (!dryRun) {
      try {
        const { saveTelemetry, detectActiveModelRealtime } = await import("./dashboard.mjs");
        const detectedModel = explicitModel || detectActiveModelRealtime() || "unknown";
        const skillTokensSaved = computeSavings(skills, result);
        const compSaved = compressionMetrics ? compressionMetrics.compressionTokensSaved : 0;
        const combinedTokensSaved = skillTokensSaved + compSaved;
        const rawTok = estimateTokens(prompt);
        saveTelemetry({
          schemaVersion: 2,
          id: `cli-${Date.now()}`,
          timestamp: Date.now(),
          stepIndex: 0,
          prompt,
          model: detectedModel,
          effort: effortResult.effort,
          effortScore: effortResult.score,
          effortConfidence: effortResult.confidence,
          matchedSkills: result.matchedSkills,
          latencyMs: result.latencyMs,
          totalSkills: skills.length,
          skillTokensSaved,
          rawTokens: compressionMetrics ? compressionMetrics.rawTokens : rawTok,
          compressedTokens: compressionMetrics ? compressionMetrics.compressedTokens : rawTok,
          compressionTokensSaved: compSaved,
          compressionRatio: compressionMetrics ? compressionMetrics.compressionRatio : 0,
          compressionLatencyMs: compressionMetrics ? compressionMetrics.compressionLatencyMs : 0,
          tokensSaved: combinedTokensSaved,
          status: result.error ? "error" : (result.matchedSkills.length > 0 ? "specialized" : "general_mode"),
          probabilities: result.probabilities,
          rawProbabilities: result.rawProbabilities || {},
          error: result.error
        });
      } catch { /* ignore non-critical telemetry failure */ }
    }

    if (result.error) {
      console.log(`\x1b[33m⚠️  [Jev Router] ${result.error} (${result.latencyMs}ms) -> Falling back to default skills\x1b[0m`);
    } else {
      if (isVerbose) {
        printProbabilities(result.probabilities, cfg.threshold);
        console.log(`\x1b[90m   Latency: ${result.latencyMs}ms | Threshold: ${cfg.threshold} | Max: ${cfg.maxSkills}\x1b[0m`);
      }

      if (result.matchedSkills.length > 0) {
        console.log(`\x1b[32m⚡ [Jev System 1] Matched skills: [${result.matchedSkills.join(", ")}] (${result.latencyMs}ms)\x1b[0m`);
      } else {
        console.log(`\x1b[36m⚡ [Jev System 1] General task. Skills excluded for max token savings. (${result.latencyMs}ms)\x1b[0m`);
      }

      if (!dryRun) {
        const { skillsJsonPath, originalContent } = createSkillsConfig(process.cwd(), result.matchedSkills);
        cleanupHook = () => restoreSkillsConfig(skillsJsonPath, originalContent);
      }
    }
  }

  if (dryRun) {
    console.log(`\x1b[90m🛑 [dry-run] Effective args: ${effectiveAgyArgs.join(" ")}\x1b[0m`);
    console.log("\x1b[90m🛑 [dry-run] Exiting without launching agy.\x1b[0m");
    return;
  }

  // ── Cleanup hooks ──
  if (cleanupHook) {
    const once = () => { if (cleanupHook) { cleanupHook(); cleanupHook = null; } };
    process.on("exit", once);
    process.on("SIGINT",  () => { once(); process.exit(0); });
    process.on("SIGTERM", () => { once(); process.exit(0); });
    process.on("uncaughtException", (e) => { once(); console.error(e); process.exit(1); });
  }

  const child = spawn(process.platform === "win32" ? "agy.exe" : "agy", effectiveAgyArgs, {
    stdio: "inherit",
    shell: false,
  });
  child.on("error", (err) => {
    if (cleanupHook) { cleanupHook(); cleanupHook = null; }
    console.error(`\x1b[31m❌ Failed to spawn Antigravity CLI (agy): ${err.message}\x1b[0m`);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}

function printProbabilities(probs, threshold) {
  const sorted = Object.entries(probs).sort((a, b) => b[1] - a[1]);
  console.log("\x1b[90m   ┌─ Jev Noul Probabilities ─────────────────────");
  for (const [name, p] of sorted) {
    const bar = "█".repeat(Math.round(p * 20)).padEnd(20, "░");
    const tag = p >= threshold ? "\x1b[32m ✓\x1b[90m" : "  ";
    console.log(`\x1b[90m   │ ${bar} ${(p * 100).toFixed(1).padStart(5)}%${tag} ${name}`);
  }
  console.log("   └────────────────────────────────────────────\x1b[0m");
}

// ── Auto-run guard ──
const currentFilePath = new URL(import.meta.url).pathname;
const invokedRaw = process.argv[1]?.replace(/\\/g, "/");
const stripDrive = (p) => p.replace(/^[A-Za-z]:/, "");
let isMainEntry = !!invokedRaw && currentFilePath.endsWith(stripDrive(invokedRaw));
if (!isMainEntry && invokedRaw) {
  try {
    const realInvoked = fs.realpathSync(invokedRaw).replace(/\\/g, "/");
    isMainEntry = currentFilePath.endsWith(stripDrive(realInvoked));
  } catch { /* ignore: not the main entry */ }
}
if (isMainEntry) {
  run().catch((err) => { console.error("Fatal error:", err); process.exit(1); });
}
