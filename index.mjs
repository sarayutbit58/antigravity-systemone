#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const invoked = fs.realpathSync(argv1);
    const self = fs.realpathSync(fileURLToPath(metaUrl));
    return process.platform === "win32" ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
  } catch {
    return false;
  }
}

export function getTypesafeUrl() {
  const override = process.env.TYPESAFE_API_URL || "";
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(override)) return override;
  return "https://api.typesafe.ai/v1/systemone";
}

export const AGY_SUBCOMMANDS = new Set([
  "acp", "agents", "agent", "agentview", "changelog", "conversations", "help",
  "install", "login", "logout", "mcp", "mic-serve", "models", "plugin", "plugins",
  "remote-control", "server", "update", "usage",
]);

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
  const loadedUrl = process.env.TYPESAFE_API_URL || "";
  if (loadedUrl && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(loadedUrl)) {
    delete process.env.TYPESAFE_API_URL;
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

export const DEFAULT_MODEL_ROUTING = {
  low: "gemini-3-8-flash",
  medium: "gemini-3-1-pro",
  high: "claude-opus-4-6",
};

export const PROD_GUARDRAIL_SKILLS = ["systematic-debugging", "tdd", "security-audit"];

export const DEFAULTS = {
  threshold: 0.5,
  timeoutMs: 2000,
  maxSkills: 5,
  verbose: false,
  skillWeights: {},
  compressThreshold: 200,
  autoCompress: true,
  autoModel: false,
  modelRouting: { ...DEFAULT_MODEL_ROUTING },
  profile: "default",
  cacheTtlMs: 0,
};

/** @returns {typeof DEFAULTS} */
export function loadConfig() {
  const configPath = getConfigPath();
  let file = {};
  if (fs.existsSync(configPath)) {
    try { file = JSON.parse(fs.readFileSync(configPath, "utf8")); } catch (err) {
      console.error(`agy-smart: ignoring corrupt config ${configPath}: ${err.message}`);
      file = {};
    }
  }

  const fileRouting = (file.modelRouting && typeof file.modelRouting === "object" && !Array.isArray(file.modelRouting))
    ? file.modelRouting
    : {};
  const profileRaw = (process.env.AGY_SMART_PROFILE || file.profile || DEFAULTS.profile).toLowerCase();
  const profile = ["vibe", "prod", "default"].includes(profileRaw) ? profileRaw : "default";
  const cacheEnv = process.env.AGY_SMART_CACHE_TTL_MS != null ? Number(process.env.AGY_SMART_CACHE_TTL_MS) : undefined;
  const cacheFile = typeof file.cacheTtlMs === "number" && Number.isFinite(file.cacheTtlMs) ? file.cacheTtlMs : undefined;

  // ponytail: env vars override file values; file values override defaults
  return {
    threshold: clampNum(num(process.env.AGY_SMART_THRESHOLD) ?? file.threshold ?? DEFAULTS.threshold, 0.05, 0.95, DEFAULTS.threshold),
    timeoutMs: clampNum(num(process.env.AGY_SMART_TIMEOUT_MS) ?? file.timeoutMs ?? DEFAULTS.timeoutMs, 200, 10000, DEFAULTS.timeoutMs, true),
    maxSkills: clampNum(num(process.env.AGY_SMART_MAX_SKILLS)  ?? file.maxSkills ?? DEFAULTS.maxSkills, 1, 20, DEFAULTS.maxSkills, true),
    verbose:   bool(process.env.AGY_SMART_VERBOSE)    ?? file.verbose   ?? DEFAULTS.verbose,
    skillWeights: typeof file.skillWeights === "object" && file.skillWeights !== null ? file.skillWeights : DEFAULTS.skillWeights,
    compressThreshold: num(process.env.AGY_SMART_COMPRESS_THRESHOLD) ?? (typeof file.compressThreshold === "number" && Number.isFinite(file.compressThreshold) ? file.compressThreshold : undefined) ?? DEFAULTS.compressThreshold,
    autoCompress: bool(process.env.AGY_SMART_AUTO_COMPRESS) ?? (typeof file.autoCompress === "boolean" ? file.autoCompress : undefined) ?? DEFAULTS.autoCompress,
    autoModel: bool(process.env.AGY_SMART_AUTO_MODEL) ?? (typeof file.autoModel === "boolean" ? file.autoModel : undefined) ?? DEFAULTS.autoModel,
    modelRouting: {
      low: typeof fileRouting.low === "string" && fileRouting.low.trim() ? fileRouting.low.trim() : DEFAULT_MODEL_ROUTING.low,
      medium: typeof fileRouting.medium === "string" && fileRouting.medium.trim() ? fileRouting.medium.trim() : DEFAULT_MODEL_ROUTING.medium,
      high: typeof fileRouting.high === "string" && fileRouting.high.trim() ? fileRouting.high.trim() : DEFAULT_MODEL_ROUTING.high,
    },
    profile,
    cacheTtlMs: Number.isFinite(cacheEnv) ? Math.max(0, Math.round(cacheEnv)) : (cacheFile !== undefined ? Math.max(0, Math.round(cacheFile)) : DEFAULTS.cacheTtlMs),
  };
}

function num(v)  { return v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined; }
function bool(v) {
  if (v == null) return undefined;
  const s = String(v).trim().toLowerCase();
  if (s === "true" || s === "1") return true;
  if (s === "false" || s === "0") return false;
  return undefined;
}
function clampNum(value, min, max, fallback, round = false) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return round ? Math.round(clamped) : clamped;
}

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
    ...file,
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
    autoModel: typeof updates.autoModel === "boolean"
      ? updates.autoModel
      : (typeof file.autoModel === "boolean" ? file.autoModel : DEFAULTS.autoModel),
    modelRouting: {
      low: typeof updates.modelRouting?.low === "string" && updates.modelRouting.low.trim()
        ? updates.modelRouting.low.trim()
        : (typeof file.modelRouting?.low === "string" && file.modelRouting.low.trim() ? file.modelRouting.low.trim() : DEFAULT_MODEL_ROUTING.low),
      medium: typeof updates.modelRouting?.medium === "string" && updates.modelRouting.medium.trim()
        ? updates.modelRouting.medium.trim()
        : (typeof file.modelRouting?.medium === "string" && file.modelRouting.medium.trim() ? file.modelRouting.medium.trim() : DEFAULT_MODEL_ROUTING.medium),
      high: typeof updates.modelRouting?.high === "string" && updates.modelRouting.high.trim()
        ? updates.modelRouting.high.trim()
        : (typeof file.modelRouting?.high === "string" && file.modelRouting.high.trim() ? file.modelRouting.high.trim() : DEFAULT_MODEL_ROUTING.high),
    },
    profile: ["vibe", "prod", "default"].includes(String(updates.profile || "").toLowerCase())
      ? String(updates.profile).toLowerCase()
      : (["vibe", "prod", "default"].includes(String(file.profile || "").toLowerCase()) ? String(file.profile).toLowerCase() : DEFAULTS.profile),
    cacheTtlMs: typeof updates.cacheTtlMs === "number" && Number.isFinite(updates.cacheTtlMs)
      ? Math.max(0, Math.min(Math.round(Number(updates.cacheTtlMs)), 86_400_000))
      : (typeof file.cacheTtlMs === "number" && Number.isFinite(file.cacheTtlMs) ? Math.max(0, Math.round(file.cacheTtlMs)) : DEFAULTS.cacheTtlMs),
  };
  atomicWriteJson(configPath, merged);
  return merged;
}

/**
 * Resolve effective routing configuration for Google SDLC mode profiles (`vibe` vs `prod`).
 * Never mutates the passed config object or persisted file.
 * @param {"vibe" | "prod" | "default" | string} profile
 * @param {object} cfg
 */
export function resolveProfile(profile, cfg = DEFAULTS) {
  const name = String(profile || cfg.profile || "default").toLowerCase();
  const baseRouting = { ...DEFAULT_MODEL_ROUTING, ...(cfg.modelRouting || {}) };
  if (name === "vibe") {
    return {
      ...cfg,
      profile: "vibe",
      threshold: Math.min(cfg.threshold ?? DEFAULTS.threshold, 0.45),
      modelRouting: { ...baseRouting, medium: baseRouting.low },
      preserveQualitySkills: false,
    };
  }
  if (name === "prod") {
    return {
      ...cfg,
      profile: "prod",
      threshold: Math.max(cfg.threshold ?? DEFAULTS.threshold, 0.55),
      modelRouting: baseRouting,
      preserveQualitySkills: true,
    };
  }
  return {
    ...cfg,
    profile: "default",
    modelRouting: baseRouting,
    preserveQualitySkills: false,
  };
}

/**
 * Map effort tier to target model ID using configured `modelRouting`.
 * @param {"low" | "medium" | "high"} effort
 * @param {object} [cfg]
 */
export function resolveRoutedModel(effort, cfg = DEFAULTS) {
  const routing = { ...DEFAULT_MODEL_ROUTING, ...(cfg?.modelRouting || {}) };
  return routing[effort] || routing.medium || DEFAULT_MODEL_ROUTING.medium;
}

// ─── Live Model Discovery, Expiry Check & Capabilities Ranking Cache ────────
export const MODEL_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours default

export function getModelCachePath() {
  return path.join(getAgySmartHome(), "models-cache.json");
}

/**
 * Parse TSV output from `agy models` (`<id>\t<display name>`).
 * @param {string} output
 * @returns {Array<{ id: string, name: string }>}
 */
export function parseAgyModelsOutput(output) {
  if (!output || typeof output !== "string") return [];
  const seen = new Set();
  const models = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("\t")) continue;
    const [idRaw, ...rest] = line.split("\t");
    const id = (idRaw || "").trim();
    const name = rest.join(" ").trim() || id;
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name });
  }
  return models;
}

/**
 * Score a model's capability tier heuristically from its ID and display name.
 * Works for future model releases (e.g. gemini-5-*, claude-opus-6-*, etc.) without hardcoding exact IDs.
 * @param {{ id: string, name: string }} model
 */
export function scoreModelCapability(model) {
  const text = `${model.id} ${model.name}`.toLowerCase();
  const verMatch = text.match(/(\d+)[.-](\d+)/) || text.match(/(?:gemini|claude|gpt)[-_ ]+(\d+)/);
  const version = verMatch ? Number(`${verMatch[1]}.${verMatch[2] || 0}`) : 1.0;

  const isOrchestrator = text.includes("orchestrator");
  const isOpus = text.includes("opus");
  const isSonnet = text.includes("sonnet");
  const isNeon = text.includes("neon");
  const isCarbon = text.includes("carbon");
  const isHelium = text.includes("helium");
  const isHydrogen = text.includes("hydrogen");
  const isFlash = text.includes("flash");
  const isPro = text.includes("pro") && !isOrchestrator;

  const effortBonus = text.includes("xhigh") ? 2.5
    : text.includes("high") ? 2.0
    : text.includes("medium") ? 1.0
    : text.includes("low") ? 0.2 : 0.8;

  // High-tier score (max reasoning / complex architecture)
  let highScore = version * 3 + effortBonus;
  if (isOpus) highScore += 20;
  else if (isOrchestrator) highScore += 18;
  else if (isNeon) highScore += 14;
  else if (isCarbon) highScore += 12;
  else if (isPro) highScore += 10;
  else if (isSonnet) highScore += 8;

  // Medium-tier score (balanced coding & debugging)
  let mediumScore = version * 3 + (text.includes("medium") ? 4 : 0);
  if (isSonnet) mediumScore += 16;
  else if (isNeon) mediumScore += 14;
  else if (isCarbon) mediumScore += 13;
  else if (isHydrogen) mediumScore += 12;
  else if (isPro) mediumScore += 11;
  else if (isHelium) mediumScore += 8;
  if (text.includes("low") || text.includes("xhigh")) mediumScore -= 2;

  // Low-tier score (fast, cheap, deterministic)
  let lowScore = version * 2 + (text.includes("low") ? 5 : text.includes("medium") ? 2 : 0);
  if (isHelium) lowScore += 18;
  else if (isFlash) lowScore += 17;
  else if (isHydrogen) lowScore += 14;
  else if (isCarbon) lowScore += 9;
  else if (isSonnet) lowScore += 6;
  if (isOpus || isOrchestrator || text.includes("xhigh") || text.includes("high")) lowScore -= 6;

  const tier = (isOpus || isOrchestrator) ? "frontier"
    : (isHelium || isFlash) ? "fast"
    : "balanced";

  return {
    ...model,
    version,
    tier,
    scores: {
      low: Math.round(lowScore * 10) / 10,
      medium: Math.round(mediumScore * 10) / 10,
      high: Math.round(highScore * 10) / 10,
    },
  };
}

/**
 * Rank live models and pick best recommended model ID for low/medium/high effort tiers.
 * @param {Array<{ id: string, name: string }>} models
 * @param {Array<{ id: string }>} [previousModels=[]]
 */
export function rankModelCapabilities(models, previousModels = []) {
  const ranked = models.map(scoreModelCapability);
  const pickBest = (tier) => {
    if (!ranked.length) return DEFAULT_MODEL_ROUTING[tier];
    return [...ranked].sort((a, b) => b.scores[tier] - a.scores[tier] || b.version - a.version)[0].id;
  };
  const prevIds = new Set(previousModels.map((m) => m.id));
  const currIds = new Set(ranked.map((m) => m.id));
  const added = ranked.filter((m) => !prevIds.has(m.id)).map((m) => m.id);
  const removed = previousModels.filter((m) => !currIds.has(m.id)).map((m) => m.id);

  return {
    models: ranked.sort((a, b) => b.scores.high - a.scores.high),
    recommended: {
      low: pickBest("low"),
      medium: pickBest("medium"),
      high: pickBest("high"),
    },
    added,
    removed,
  };
}

export function readModelCache() {
  const cachePath = getModelCachePath();
  if (!fs.existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    return (parsed && Array.isArray(parsed.models)) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Auto-check live models via `agy models` with TTL caching, expiry diff, and capability ranking.
 * @param {{ force?: boolean, ttlMs?: number, fetchOutputFn?: () => Promise<string> }} [options]
 */
export async function refreshModelCache(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : MODEL_CACHE_TTL_MS;
  const force = Boolean(options.force);
  const existing = readModelCache();

  if (!force && existing && typeof existing.fetchedAt === "number" && (Date.now() - existing.fetchedAt) < ttlMs) {
    return { ...existing, cacheHit: true };
  }

  const fetchOutput = options.fetchOutputFn || (() => new Promise((resolve, reject) => {
    const cmd = process.platform === "win32" ? "agy.exe" : "agy";
    execFile(cmd, ["models"], { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve(`${stdout || ""}\n${stderr || ""}`);
    });
  }));

  try {
    const raw = await fetchOutput();
    const parsed = parseAgyModelsOutput(raw);
    if (!parsed.length) {
      throw new Error("No models returned by agy models");
    }
    const ranked = rankModelCapabilities(parsed, existing?.models || []);
    const payload = {
      fetchedAt: Date.now(),
      ttlMs,
      ...ranked,
    };
    atomicWriteJson(getModelCachePath(), payload);
    return { ...payload, cacheHit: false };
  } catch (err) {
    if (existing) {
      return { ...existing, cacheHit: true, stale: true, error: err.message };
    }
    return {
      fetchedAt: 0,
      ttlMs,
      models: [],
      recommended: { ...DEFAULT_MODEL_ROUTING },
      added: [],
      removed: [],
      cacheHit: false,
      error: err.message,
    };
  }
}

/**
 * Resolve model for an effort tier, automatically replacing expired models using the live cache.
 * @param {"low" | "medium" | "high"} effort
 * @param {object} cfg
 * @param {object|null} modelCache
 */
export function resolveRoutedModelLive(effort, cfg = DEFAULTS, modelCache = null) {
  const configured = resolveRoutedModel(effort, cfg);
  if (!modelCache || !Array.isArray(modelCache.models) || !modelCache.models.length) {
    return { model: configured, expiredFrom: null, cacheHit: Boolean(modelCache?.cacheHit) };
  }
  const liveIds = new Set(modelCache.models.map((m) => m.id));
  if (liveIds.has(configured)) {
    return { model: configured, expiredFrom: null, cacheHit: Boolean(modelCache.cacheHit) };
  }
  const replacement = modelCache.recommended?.[effort] || modelCache.models[0].id;
  return { model: replacement, expiredFrom: configured, cacheHit: Boolean(modelCache.cacheHit) };
}

/**
 * Inject `--model <model>` only when the user did not explicitly specify a model flag or slash command.
 * @param {string[]} agyArgs
 * @param {string} routedModel
 * @param {string} [rawPrompt=""]
 */
export function injectModelArg(agyArgs, routedModel, rawPrompt = "") {
  if (!routedModel) return [...agyArgs];
  if (/^\s*\/(?:model|mode|m)\s+[^\s]+/i.test(rawPrompt || "")) return [...agyArgs];
  for (const a of argsBeforeDash(agyArgs)) {
    if (a === "--model" || a === "-m" || a.startsWith("--model=") || a.startsWith("-m=")) return [...agyArgs];
  }
  return insertBeforeDash(agyArgs, ["--model", routedModel]);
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
  let autoModel = false, noCache = false, doctor = false, syncModels = false, evalPath = null, profile = null;
  const agyArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      agyArgs.push(...argv.slice(i));
      break;
    }
    if (arg === "--verbose") { verbose = true; continue; }
    if (arg === "--dry-run")  { dryRun  = true; continue; }
    if (arg === "--dashboard" || (arg === "dashboard" && agyArgs.length === 0)) { dashboard = true; continue; }
    if (arg === "--compress") { compress = true; continue; }
    if (arg === "--auto-model") { autoModel = true; continue; }
    if (arg === "--no-cache") { noCache = true; continue; }
    if (arg === "--doctor" || arg === "--status") { doctor = true; continue; }
    if (arg === "--sync-models") { syncModels = true; continue; }
    if (arg.startsWith("--profile=")) { profile = arg.slice(10).trim().toLowerCase(); continue; }
    if (arg === "--profile" && i + 1 < argv.length) { profile = argv[++i].trim().toLowerCase(); continue; }
    if (arg.startsWith("--eval=")) { evalPath = arg.slice(7).trim(); continue; }
    if (arg === "--eval") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) evalPath = argv[++i];
      else evalPath = "evalset.example.json";
      continue;
    }
    agyArgs.push(arg);
  }
  return { verbose, dryRun, dashboard, compress, autoModel, noCache, doctor, syncModels, evalPath, profile, agyArgs };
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
  "--auto-model",
  "--no-cache",
  "--doctor",
  "--status",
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
  "--profile",
  "--eval",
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
    if (a === "--") break;
    if (a.startsWith("--model=")) return a.slice(8).trim().toLowerCase();
    if (a.startsWith("-m=")) return a.slice(3).trim().toLowerCase();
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
function argsBeforeDash(agyArgs) {
  const dash = agyArgs.indexOf("--");
  return dash === -1 ? agyArgs : agyArgs.slice(0, dash);
}

function insertBeforeDash(agyArgs, extra) {
  const dash = agyArgs.indexOf("--");
  if (dash === -1) return [...agyArgs, ...extra];
  return [...agyArgs.slice(0, dash), ...extra, ...agyArgs.slice(dash)];
}

export function hasExplicitEffort(agyArgs) {
  return argsBeforeDash(agyArgs).some((a) => a === "--effort" || a.startsWith("--effort="));
}

export function injectEffortArg(agyArgs, effort) {
  if (hasExplicitEffort(agyArgs)) return [...agyArgs];
  return insertBeforeDash(agyArgs, ["--effort", effort]);
}

// ─── Skill scanner ──────────────────────────────────────────────────────────
/**
 * @typedef {{ name: string, description: string, dirPath: string }} SkillInfo
 */

/** @returns {SkillInfo[]} */
export function findRepoRoot(workspaceRoot) {
  let dir = path.resolve(workspaceRoot);
  while (true) {
    if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, ".jj"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function workspaceSkillRoots(workspaceRoot) {
  const start = path.resolve(workspaceRoot);
  const roots = [path.join(start, ".agents", "skills")];
  const repoRoot = findRepoRoot(start);
  if (!repoRoot) return roots;
  let dir = start;
  while (dir !== repoRoot) {
    dir = path.dirname(dir);
    roots.push(path.join(dir, ".agents", "skills"));
  }
  return roots;
}

export function skillDirName(skill) {
  if (skill?.dirPath) return path.basename(skill.dirPath);
  return skill?.name || "";
}

export function resolveSkillDirNames(matchedNames, skills = scanSkills()) {
  const byName = new Map(skills.map((s) => [s.name, skillDirName(s)]));
  return matchedNames.map((name) => byName.get(name) || name).filter(Boolean);
}

export function scanSkills(workspaceRoot = process.cwd()) {
  const homeDir = os.homedir();
  const searchRoots = [
    ...workspaceSkillRoots(workspaceRoot),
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

// ─── TTL Routing Cache (opt-in via cacheTtlMs > 0) ──────────────────────────
export function getRouterCachePath() {
  return path.join(getAgySmartHome(), "router-cache.json");
}

export function getCacheKey(prompt, skills, config) {
  const skillsHash = crypto.createHash("sha256")
    .update(skills.map((s) => `${s.name}:${s.description || ""}`).join("|"))
    .digest("hex")
    .slice(0, 16);
  const weightsHash = crypto.createHash("sha256")
    .update(JSON.stringify(Object.entries(config?.skillWeights || {}).sort()))
    .digest("hex")
    .slice(0, 16);
  return crypto.createHash("sha256")
    .update(`${prompt}|${skillsHash}|${config?.threshold}|${config?.maxSkills}|${weightsHash}|${config?.profile || "default"}`)
    .digest("hex");
}

function readRouterCache(key, ttlMs) {
  if (!ttlMs || ttlMs <= 0) return null;
  const cachePath = getRouterCachePath();
  if (!fs.existsSync(cachePath)) return null;
  try {
    const store = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const hit = store?.[key];
    if (hit && typeof hit.ts === "number" && (Date.now() - hit.ts) <= ttlMs && hit.result) {
      return hit.result;
    }
  } catch { /* ignore */ }
  return null;
}

function writeRouterCache(key, result) {
  const cachePath = getRouterCachePath();
  let store = {};
  if (fs.existsSync(cachePath)) {
    try { store = JSON.parse(fs.readFileSync(cachePath, "utf8")) || {}; } catch { store = {}; }
  }
  store[key] = { ts: Date.now(), result };
  // ponytail: cap cache at 200 newest entries to bound disk usage
  const entries = Object.entries(store).sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0)).slice(0, 200);
  try { atomicWriteJson(cachePath, Object.fromEntries(entries)); } catch { /* ignore */ }
}

// ─── Jev Router (Noul per-Skill, live query or opt-in TTL cache) ────────────
/**
 * @param {string} userPrompt
 * @param {SkillInfo[]} skills
 * @param {{ threshold: number, timeoutMs: number, maxSkills: number, skillWeights?: Record<string, number>, cacheTtlMs?: number, noCache?: boolean, preserveQualitySkills?: boolean, profile?: string }} config
 * @param {string} [apiKey]
 * @param {string} [prevContext]
 * @returns {Promise<{ matchedSkills: string[], probabilities: Record<string, number>, rawProbabilities?: Record<string, number>, latencyMs: number, cacheHit?: boolean, error?: string }>}
 */
export async function queryJevRouter(userPrompt, skills, config, apiKey = process.env.TYPESAFE_API_KEY || "", prevContext = "") {
  const t0 = Date.now();
  const empty = (error) => ({ matchedSkills: [], probabilities: {}, latencyMs: Date.now() - t0, error });

  if (!apiKey)                      return empty("TYPESAFE_API_KEY not set");
  if (!skills.length || !userPrompt.trim()) return empty();

  // ponytail: if userPrompt is short, prepend previous topic context for multi-turn coherence
  const enrichedPrompt = enrichShortPrompt(userPrompt, prevContext);

  const ttlMs = config?.noCache ? 0 : (Number(config?.cacheTtlMs) || 0);
  const cacheKey = ttlMs > 0 ? getCacheKey(enrichedPrompt, skills, config) : "";
  if (cacheKey) {
    const cached = readRouterCache(cacheKey, ttlMs);
    if (cached) {
      return { ...cached, latencyMs: Date.now() - t0, cacheHit: true };
    }
  }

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
    const res = await fetch(getTypesafeUrl(), {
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

    // In `prod` profile, retain core verification/security skills when mildly relevant (>= 0.35 raw)
    if (config.preserveQualitySkills) {
      for (const gs of PROD_GUARDRAIL_SKILLS) {
        if (!matchedSkills.includes(gs) && (rawProbabilities[gs] ?? 0) >= 0.35 && matchedSkills.length < Math.max(config.maxSkills, PROD_GUARDRAIL_SKILLS.length + 2)) {
          matchedSkills.push(gs);
        }
      }
    }

    const out = { matchedSkills, probabilities, rawProbabilities, latencyMs };
    if (cacheKey) writeRouterCache(cacheKey, out);
    return out;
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
    const res = await fetch(getTypesafeUrl(), {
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
  const manifestRoot = findRepoRoot(workspaceRoot) || path.resolve(workspaceRoot);
  const agentsDir = path.join(manifestRoot, ".agents");
  const skillsJsonPath = path.join(agentsDir, "skills.json");
  const originalContent = fs.existsSync(skillsJsonPath) ? fs.readFileSync(skillsJsonPath, "utf8") : null;
  fs.mkdirSync(agentsDir, { recursive: true });

  const skills = scanSkills(workspaceRoot);
  const keep = new Set(resolveSkillDirNames(matchedSkills, skills));
  const scanned = [...new Set(skills.map(skillDirName).filter(Boolean))];
  const hide = matchedSkills.length > 0 ? scanned.filter((name) => !keep.has(name)) : scanned;

  let existing = null;
  if (originalContent !== null) {
    try {
      const parsed = JSON.parse(originalContent);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
    } catch {
      existing = null;
    }
  }
  const priorExclude = Array.isArray(existing?.exclude) ? existing.exclude.filter((name) => typeof name === "string") : [];
  const configContent = {
    ...(existing || {}),
    exclude: [...new Set([...priorExclude, ...hide])],
  };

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
    const res = await fetch(getTypesafeUrl(), {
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
    } catch {
      const backupPath = `${hooksPath}.corrupt.json`;
      if (!fs.existsSync(backupPath)) {
        try { fs.copyFileSync(hooksPath, backupPath); } catch { /* ignore */ }
      }
      console.error(`agy-smart: refusing to overwrite corrupt hooks file (backed up to ${backupPath})`);
      return false;
    }
  }

  const desiredCommand = `node "${hookScript}"`;
  const existing = hooks["agy-smart-router"];

  if (
    !existing ||
    !existing.enabled ||
    !existing.PreInvocation ||
    !existing.PreInvocation.some((h) => h.command && h.command === desiredCommand)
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

// ─── Google SDLC Harness Diagnostics (--doctor / --status) ──────────────────
export async function runDoctor(options = {}) {
  const port = Number(options.port || process.env.AGY_DASHBOARD_PORT) || 3737;
  const nodeOk = (() => {
    const [maj, min] = process.versions.node.split(".").map(Number);
    return maj > 20 || (maj === 20 && min >= 6);
  })();
  const apiKeySet = Boolean(process.env.TYPESAFE_API_KEY);
  const agentsPaths = [
    path.join(process.cwd(), "AGENTS.md"),
    path.join(os.homedir(), "AGENTS.md"),
  ];
  const agentsFound = agentsPaths.find((p) => fs.existsSync(p)) || null;
  const configPath = getConfigPath();
  let configValid = true;
  let configErr = "";
  let cfg = DEFAULTS;
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Config root must be an object");
      cfg = loadConfig();
    } catch (e) { configValid = false; configErr = e.message; }
  } else {
    cfg = loadConfig();
  }
  const skills = scanSkills();
  const noisySkills = skills.filter((s) => !s.description || s.description === "No description." || /^(one sentence|what this skill does|todo)/i.test(s.description)).map((s) => s.name);

  const hooksPath = path.join(os.homedir(), ".gemini", "config", "hooks.json");
  let hookRegistered = false;
  if (fs.existsSync(hooksPath)) {
    try {
      const h = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
      hookRegistered = Boolean(h?.["agy-smart-router"]?.enabled);
    } catch { hookRegistered = false; }
  }

  const dashReachable = await new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/metrics`, { timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });

  const modelCache = await refreshModelCache({ force: Boolean(options.refreshModels) });
  const liveIds = new Set((modelCache.models || []).map((m) => m.id));
  const expiredRoutes = Object.entries(cfg.modelRouting || {})
    .filter(([, id]) => liveIds.size > 0 && !liveIds.has(id))
    .map(([tier, id]) => `${tier}:${id} -> ${modelCache.recommended?.[tier] || "?"}`);

  const checks = [
    { name: "Node.js >= 20.6.0", ok: nodeOk, detail: `v${process.versions.node}` },
    { name: "TYPESAFE_API_KEY", ok: apiKeySet, detail: apiKeySet ? "configured" : "missing (fallback mode)" },
    { name: "AGENTS.md harness", ok: Boolean(agentsFound), detail: agentsFound || "not found in cwd or home" },
    { name: "Config JSON validity", ok: configValid, detail: configValid ? `${configPath} (profile=${cfg.profile}, threshold=${cfg.threshold}, autoModel=${cfg.autoModel}, cacheTtlMs=${cfg.cacheTtlMs})` : configErr },
    { name: "Skills catalog", ok: skills.length > 0 && noisySkills.length === 0, detail: `${skills.length} skills${noisySkills.length ? `, ${noisySkills.length} placeholder: ${noisySkills.join(", ")}` : ", descriptions clean"}` },
    { name: "Live models cache", ok: liveIds.size > 0 && expiredRoutes.length === 0, detail: liveIds.size > 0 ? `${liveIds.size} live${expiredRoutes.length ? ` | EXPIRED: ${expiredRoutes.join(", ")}` : " | routing up-to-date"}${modelCache.added?.length ? ` | +${modelCache.added.length} new` : ""}` : (modelCache.error || "unavailable") },
    { name: "PreInvocation hook", ok: hookRegistered, detail: hookRegistered ? `${hooksPath} (enabled)` : "not registered yet" },
    { name: "Dashboard server", ok: dashReachable, detail: dashReachable ? `http://127.0.0.1:${port} (reachable)` : `http://127.0.0.1:${port} (not running)` },
  ];

  console.log("\x1b[36m🩺 agy-smart Harness Doctor (Google SDLC Audit)\x1b[0m\n");
  for (const c of checks) {
    const icon = c.ok ? "\x1b[32m✓\x1b[0m" : "\x1b[33m!\x1b[0m";
    console.log(`  ${icon} ${c.name.padEnd(22)} ${c.detail}`);
  }
  return { checks, healthy: checks.slice(0, 4).every((c) => c.ok) };
}

// ─── Google SDLC Golden-Set Routing Eval Runner (--eval) ────────────────────
export function scoreEvalCase(item, result, effortResult) {
  const expected = new Set(Array.isArray(item.expectedSkills) ? item.expectedSkills : []);
  const actual = new Set(Array.isArray(result?.matchedSkills) ? result.matchedSkills : []);
  let tp = 0;
  for (const s of actual) if (expected.has(s)) tp++;
  const precision = actual.size > 0 ? tp / actual.size : (expected.size === 0 ? 1 : 0);
  const recall = expected.size > 0 ? tp / expected.size : (actual.size === 0 ? 1 : 0);
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const effortOk = item.expectedEffort ? (effortResult?.effort === item.expectedEffort) : true;
  const generalFp = expected.size === 0 && actual.size > 0 ? 1 : 0;
  return {
    id: item.id || item.prompt,
    prompt: item.prompt,
    expectedSkills: [...expected],
    actualSkills: [...actual],
    expectedEffort: item.expectedEffort || null,
    actualEffort: effortResult?.effort || null,
    precision,
    recall,
    f1,
    effortOk,
    generalFp,
    latencyMs: result?.latencyMs ?? 0,
    error: result?.error || null,
  };
}

export function summarizeEval(cases, { minF1 = 0.5, minEffortAccuracy = 0.6 } = {}) {
  const n = cases.length || 1;
  const avgPrecision = cases.reduce((a, c) => a + c.precision, 0) / n;
  const avgRecall = cases.reduce((a, c) => a + c.recall, 0) / n;
  const avgF1 = cases.reduce((a, c) => a + c.f1, 0) / n;
  const effortCases = cases.filter((c) => c.expectedEffort);
  const effortAccuracy = effortCases.length ? effortCases.filter((c) => c.effortOk).length / effortCases.length : 1;
  const generalCases = cases.filter((c) => c.expectedSkills.length === 0);
  const generalFpRate = generalCases.length ? generalCases.reduce((a, c) => a + c.generalFp, 0) / generalCases.length : 0;
  const lats = cases.map((c) => c.latencyMs || 0).sort((a, b) => a - b);
  const p95LatencyMs = lats.length ? lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.95))] : 0;
  const passed = avgF1 >= minF1 && effortAccuracy >= minEffortAccuracy;
  return { total: cases.length, avgPrecision, avgRecall, avgF1, effortAccuracy, generalFpRate, p95LatencyMs, passed };
}

export async function runEval(evalPath, cfg = loadConfig(), options = {}) {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const resolved = path.isAbsolute(evalPath)
    ? evalPath
    : (fs.existsSync(evalPath) ? path.resolve(evalPath) : path.join(currentDir, evalPath));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Eval file not found: ${resolved}`);
  }
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new Error(`Eval file is not valid JSON: ${err.message}`);
  }
  const items = Array.isArray(spec) ? spec : (Array.isArray(spec.cases) ? spec.cases : []);
  const skills = options.skills || scanSkills();
  const routeFn = options.routeFn || ((p) => queryJevRouter(p, skills, { ...cfg, noCache: true }));
  const effortFn = options.effortFn || ((p) => inferEffortLevel(p, { timeoutMs: cfg.timeoutMs }));

  const results = [];
  for (const item of items) {
    const [r, e] = await Promise.all([routeFn(item.prompt), effortFn(item.prompt)]);
    results.push(scoreEvalCase(item, r, e));
  }
  const summary = summarizeEval(results, {
    minF1: options.minF1 ?? spec.minF1 ?? 0.5,
    minEffortAccuracy: options.minEffortAccuracy ?? spec.minEffortAccuracy ?? 0.6,
  });

  if (!options.silent) {
    console.log(`\x1b[36m🧪 agy-smart Eval Rubric (${results.length} cases from ${path.basename(resolved)})\x1b[0m\n`);
    for (const c of results) {
      const icon = c.f1 >= 0.5 && c.effortOk ? "\x1b[32m✓\x1b[0m" : "\x1b[31m✗\x1b[0m";
      console.log(`  ${icon} ${String(c.id).padEnd(18)} F1=${(c.f1 * 100).toFixed(0).padStart(3)}% | Effort=${c.actualEffort || "-"}${c.expectedEffort ? ` (exp ${c.expectedEffort})` : ""} | ${c.latencyMs}ms`);
    }
    console.log(`\n  Precision: ${(summary.avgPrecision * 100).toFixed(1)}% | Recall: ${(summary.avgRecall * 100).toFixed(1)}% | F1: ${(summary.avgF1 * 100).toFixed(1)}%`);
    console.log(`  Effort Acc: ${(summary.effortAccuracy * 100).toFixed(1)}% | General FP Rate: ${(summary.generalFpRate * 100).toFixed(1)}% | p95 Latency: ${summary.p95LatencyMs}ms`);
    console.log(`  Result: ${summary.passed ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"}`);
  }
  return { cases: results, summary };
}

export function hasInteractiveFlag(args) {
  if (!Array.isArray(args)) return false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-i" || arg === "--prompt-interactive") return true;
    if (typeof arg === "string" && (arg.startsWith("-i=") || arg.startsWith("--prompt-interactive="))) return true;
  }
  return false;
}

export function decideInteractivePicker({
  args = [],
  prompt = "",
  dryRun = false,
  passThrough = false,
  stdinIsTTY = false,
  stdoutIsTTY = false,
  skillCount = 0,
} = {}) {
  if (!hasInteractiveFlag(args)) return null;
  if (passThrough) return { status: "skipped", reason: "passthrough" };
  if (dryRun) return { status: "skipped", reason: "dry-run" };
  if (prompt) return { status: "skipped", reason: "has-prompt" };
  if (!stdinIsTTY || !stdoutIsTTY) return { status: "skipped", reason: "not-tty" };
  if (!skillCount) return { status: "skipped", reason: "no-skills" };
  return { status: "open" };
}

export function parsePickerSelection(input, skills = []) {
  const raw = String(input ?? "").trim();
  if (!raw) return { status: "selected", skillNames: [] };
  const lowered = raw.toLowerCase();
  if (lowered === "q") return { status: "cancelled", exitCode: 0 };
  if (lowered === "all") return { status: "selected", skillNames: skills.map((s) => s.name).filter(Boolean) };
  const parts = raw.split(/[,\s]+/).filter(Boolean);
  const skillNames = [];
  const seen = new Set();
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return { status: "invalid" };
    const idx = Number(part);
    if (idx < 1 || idx > skills.length) return { status: "invalid" };
    const name = skills[idx - 1]?.name;
    if (name && !seen.has(name)) {
      seen.add(name);
      skillNames.push(name);
    }
  }
  return { status: "selected", skillNames };
}

export function restorePickerStdin(stdin = process.stdin) {
  try {
    if (stdin?.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
  } catch { /* ignore */ }
  try { stdin?.pause?.(); } catch { /* ignore */ }
}

export async function promptSkillPicker(skills, options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  stdout.write("Discovered skills:\n");
  skills.forEach((skill, i) => {
    const desc = skill.description ? ` — ${skill.description}` : "";
    stdout.write(`  ${i + 1}. ${skill.name}${desc}\n`);
  });
  stdout.write('Enter numbers separated by commas, "all", empty for none, or q to cancel.\n');

  const rl = readline.createInterface({
    input: stdin,
    output: stdout,
    terminal: Boolean(stdin.isTTY),
  });

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", onSigInt);
      try { rl.close(); } catch { /* ignore */ }
      restorePickerStdin(stdin);
      resolve(outcome);
    };
    const onSigInt = () => finish({ status: "cancelled", exitCode: 130 });
    process.on("SIGINT", onSigInt);
    rl.on("SIGINT", onSigInt);
    rl.on("close", () => finish({ status: "cancelled", exitCode: 0 }));

    const ask = () => {
      rl.question("> ", (line) => {
        const parsed = parsePickerSelection(line, skills);
        if (parsed.status === "invalid") {
          stdout.write("Invalid selection. Try again.\n");
          ask();
          return;
        }
        finish(parsed);
      });
    };
    ask();
  });
}

// ─── CLI entrypoint ─────────────────────────────────────────────────────────
async function run() {
  const { verbose: flagVerbose, dryRun, dashboard, compress: flagCompress, autoModel: flagAutoModel, noCache, doctor, syncModels, evalPath, profile: flagProfile, agyArgs } = parseFlags(process.argv.slice(2));

  // If dashboard flag is requested, launch web server
  if (dashboard) {
    const { startDashboardWithFallback } = await import("./dashboard.mjs");
    startDashboardWithFallback();
    return;
  }

  if (syncModels) {
    const cache = await refreshModelCache({ force: true });
    console.log(`\x1b[36m🔄 [agy-smart] Synced ${cache.models.length} live models from agy${cache.error ? ` (error: ${cache.error})` : ""}\x1b[0m`);
    if (cache.added?.length) console.log(`\x1b[32m   + New models: ${cache.added.join(", ")}\x1b[0m`);
    if (cache.removed?.length) console.log(`\x1b[33m   - Expired models: ${cache.removed.join(", ")}\x1b[0m`);
    console.log(`   Recommended routing: low=${cache.recommended.low} | medium=${cache.recommended.medium} | high=${cache.recommended.high}`);
    return;
  }

  if (doctor) {
    await runDoctor();
    return;
  }

  const baseCfg = loadConfig();
  const cfg = resolveProfile(flagProfile || baseCfg.profile, { ...baseCfg, noCache });

  if (evalPath) {
    try {
      const { summary } = await runEval(evalPath, cfg);
      process.exitCode = summary.passed ? 0 : 1;
    } catch (err) {
      console.error(`agy-smart: ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  const isVerbose = flagVerbose || cfg.verbose;
  const rawPrompt = extractRawUserPrompt(agyArgs);
  const prompt = extractUserPrompt(agyArgs);
  const leading = agyArgs[0];
  const passThrough = Boolean(leading && !leading.startsWith("-") && AGY_SUBCOMMANDS.has(leading));

  if (!passThrough && !dryRun) ensureHookRegistered();
  const explicitModel = extractModel(agyArgs, rawPrompt, "");
  const useAutoModel = Boolean(flagAutoModel || cfg.autoModel);
  let effectiveAgyArgs = [...agyArgs];

  let cleanupHook = null;

  if (!passThrough && prompt) {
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

    // ── Infer reasoning effort, route skills & refresh live models in parallel ──
    const [effortResult, result, modelCache] = await Promise.all([
      inferEffortLevel(prunedPromptText, { timeoutMs: cfg.timeoutMs, prevContext: prevPrompt }),
      queryJevRouter(prunedPromptText, skills, cfg, undefined, prevPrompt),
      (useAutoModel && !explicitModel) ? refreshModelCache({ force: noCache }) : Promise.resolve(null),
    ]);
    if (!effortResult.error) {
      effectiveAgyArgs = injectEffortArg(effectiveAgyArgs, effortResult.effort);
    }
    const liveRoute = (useAutoModel && !explicitModel && !effortResult.error)
      ? resolveRoutedModelLive(effortResult.effort, cfg, modelCache)
      : { model: "", expiredFrom: null };
    const routedModel = liveRoute.model;
    if (liveRoute.expiredFrom) {
      console.log(`\x1b[33m⚠️  [Model Guard] Configured model "${liveRoute.expiredFrom}" is expired -> auto-switched to "${routedModel}" (run agy-smart --sync-models to review)\x1b[0m`);
    }
    if (routedModel) {
      effectiveAgyArgs = injectModelArg(effectiveAgyArgs, routedModel, rawPrompt);
    }
    const cacheTag = result.cacheHit ? " [CACHE]" : "";
    console.log(`\x1b[35m🎯 [Jev System 1] Reasoning effort: ${effortResult.effort.toUpperCase()} (score: ${effortResult.score.toFixed(2)}, conf: ${(effortResult.confidence * 100).toFixed(0)}%)${routedModel ? ` -> model: ${routedModel}` : ""}${cacheTag}\x1b[0m`);

    // Save telemetry log for dashboard (skip on --dry-run)
    if (!dryRun) {
      try {
        const { saveTelemetry, detectActiveModelRealtime } = await import("./dashboard.mjs");
        const detectedModel = explicitModel || routedModel || detectActiveModelRealtime() || "unknown";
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
          routedBy: routedModel ? "auto-model" : (explicitModel ? "explicit" : "detected"),
          profile: cfg.profile,
          cacheHit: Boolean(result.cacheHit),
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

  if (!passThrough && !prompt && hasInteractiveFlag(agyArgs)) {
    const skills = scanSkills();
    const decision = decideInteractivePicker({
      args: agyArgs,
      prompt,
      dryRun,
      passThrough,
      stdinIsTTY: Boolean(process.stdin.isTTY),
      stdoutIsTTY: Boolean(process.stdout.isTTY),
      skillCount: skills.length,
    });
    if (decision?.status === "open") {
      const outcome = await promptSkillPicker(skills);
      if (outcome.status === "cancelled") {
        process.exit(outcome.exitCode ?? 0);
      }
      if (outcome.status === "selected") {
        const { skillsJsonPath, originalContent } = createSkillsConfig(process.cwd(), outcome.skillNames);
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
if (isDirectRun(import.meta.url)) {
  run().catch((err) => { console.error("Fatal error:", err); process.exit(1); });
}
