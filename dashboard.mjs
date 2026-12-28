#!/usr/bin/env node
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { exec } from "node:child_process";
import { scanSkills, queryJevRouter, inferEffortLevel, loadConfig, saveConfig, loadEnv, calibrateSkills, prunePromptTokens, compressContext, estimateTokens, computeSavings, atomicWriteJson, getTelemetryPath, getAgySmartHome, refreshModelCache, readModelCache, isDirectRun } from "./index.mjs";

loadEnv();

const PORT = Number(process.env.AGY_DASHBOARD_PORT) || 3737;

let activeServerBroadcaster = null;

export function broadcastSSE(eventName, payload) {
  if (activeServerBroadcaster) {
    activeServerBroadcaster(eventName, payload);
  }
}

// ponytail: cache scanSkills() with 3000ms TTL to prevent blocking event loop during concurrent SSE bursts
let cachedSkills = null;
let lastSkillsScanTime = 0;
export const SKILLS_CACHE_TTL_MS = 3000;

export function getSkillsCached(force = false) {
  const now = Date.now();
  if (force || !cachedSkills || (now - lastSkillsScanTime > SKILLS_CACHE_TTL_MS)) {
    cachedSkills = scanSkills();
    lastSkillsScanTime = now;
  }
  return cachedSkills;
}

export function clearSkillsCache() {
  cachedSkills = null;
  lastSkillsScanTime = 0;
}

// ponytail: never seed fake rows; drop legacy seed-* rows on load; never overwrite corrupt JSON with []
function readTelemetryRaw(customPath = null) {
  const targetPath = customPath || getTelemetryPath();
  if (!fs.existsSync(targetPath)) {
    return { entries: [], corrupt: false, targetPath };
  }
  let raw;
  try {
    raw = fs.readFileSync(targetPath, "utf8");
  } catch {
    return { entries: [], corrupt: true, targetPath };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("Telemetry root is not an array");
    }
    return {
      entries: parsed.filter((e) => e && typeof e === "object" && !(typeof e.id === "string" && e.id.startsWith("seed-"))),
      corrupt: false,
      targetPath,
    };
  } catch {
    return { entries: [], corrupt: true, targetPath, raw };
  }
}

function preserveCorruptTelemetry(targetPath) {
  const backupPath = `${targetPath}.corrupt-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  fs.copyFileSync(targetPath, backupPath);
  if (!fs.existsSync(backupPath)) {
    throw new Error("corrupt telemetry was not preserved");
  }
  fs.unlinkSync(targetPath);
  return backupPath;
}

function readTelemetryForWrite(customPath = null) {
  const current = readTelemetryRaw(customPath);
  if (!current.corrupt) return current;
  if (current.raw === undefined) return current;
  try {
    preserveCorruptTelemetry(current.targetPath);
    return { entries: [], corrupt: false, targetPath: current.targetPath };
  } catch {
    return { entries: [], corrupt: true, targetPath: current.targetPath };
  }
}

function staleLock(lockPath) {
  let raw = "";
  try {
    raw = fs.readFileSync(lockPath, "utf8").trim();
  } catch {
    return false;
  }
  if (!raw) {
    try { return Date.now() - fs.statSync(lockPath).mtimeMs > 2000; } catch { return false; }
  }
  const pid = Number(String(raw).split(/[-:]/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code !== "EPERM";
  }
}

function publishLock(tmpPath, lockPath, token) {
  try {
    fs.linkSync(tmpPath, lockPath);
    return;
  } catch (err) {
    if (err.code === "EEXIST") throw err;
    if (!["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EPERM", "EMLINK"].includes(err.code)) throw err;
  }
  const fd = fs.openSync(lockPath, "wx");
  try {
    fs.writeSync(fd, token);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
}

function withTelemetryLock(targetPath, fn) {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const started = Date.now();
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${lockPath}.${token}`;
  fs.writeFileSync(tmpPath, token, "utf8");
  while (true) {
    try {
      publishLock(tmpPath, lockPath, token);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw err;
      }
      if (staleLock(lockPath)) {
        try {
          const seen = fs.readFileSync(lockPath, "utf8");
          if (staleLock(lockPath) && fs.readFileSync(lockPath, "utf8") === seen) fs.unlinkSync(lockPath);
        } catch { /* ignore */ }
      }
      if (Date.now() - started > 5000) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw new Error("telemetry lock timeout");
      }
      const waitUntil = Date.now() + 15;
      while (Date.now() < waitUntil) { /* brief sync backoff */ }
    }
  }
  try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  try {
    return fn();
  } finally {
    try {
      if (fs.readFileSync(lockPath, "utf8") === token) fs.unlinkSync(lockPath);
    } catch { /* ignore */ }
  }
}

export function isDashboardOrigin(origin, boundPort) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return false;
    const port = parsed.port ? Number(parsed.port) : 80;
    return port === Number(boundPort);
  } catch {
    return false;
  }
}

function getTelemetry(customPath = null) {
  const targetPath = customPath || getTelemetryPath();
  const current = readTelemetryRaw(targetPath);
  if (!current.corrupt) return current.entries;
  try {
    return withTelemetryLock(targetPath, () => readTelemetryForWrite(targetPath).entries);
  } catch {
    return [];
  }
}

export function saveTelemetry(entry, customPath = null) {
  const targetPath = customPath || getTelemetryPath();
  try {
    return withTelemetryLock(targetPath, () => saveTelemetryUnlocked(entry, targetPath));
  } catch {
    return false;
  }
}

export function clearTelemetry(customPath = null) {
  const targetPath = customPath || getTelemetryPath();
  try {
    return withTelemetryLock(targetPath, () => {
      const current = readTelemetryForWrite(targetPath);
      if (current.corrupt) return false;
      atomicWriteJson(targetPath, []);
      return true;
    });
  } catch {
    return false;
  }
}

function saveTelemetryUnlocked(entry, customPath = null) {
  const { entries, corrupt, targetPath } = readTelemetryForWrite(customPath);
  if (corrupt) {
    return false;
  }
  entries.unshift(entry);
  if (entries.length > 500) {
    const overflow = entries.splice(500);
    const dir = path.dirname(targetPath);
    for (const row of overflow) {
      const d = new Date(typeof row?.timestamp === "number" ? row.timestamp : Date.now());
      const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      const archivePath = path.join(dir, `telemetry-archive-${ym}.jsonl`);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(archivePath, JSON.stringify(row) + "\n", "utf8");
      } catch { /* ignore archive append errors */ }
    }
  }
  atomicWriteJson(targetPath, entries);
  return true;
}

export function telemetryToCsv(logs) {
  const esc = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["id", "timestamp", "model", "profile", "effort", "status", "latencyMs", "matchedSkills", "skillTokensSaved", "compressionTokensSaved", "combinedTokensSaved", "combinedCostSavedUsd", "prompt"];
  const rows = [header.join(",")];
  for (const r of logs) {
    rows.push([
      esc(r.id),
      esc(r.timestamp),
      esc(r.modelName || r.model),
      esc(r.profile || "default"),
      esc(r.effort || ""),
      esc(r.status),
      esc(r.latencyMs ?? 0),
      esc((r.matchedSkills || []).join(";")),
      esc(r.skillTokensSaved ?? 0),
      esc(r.compressionTokensSaved ?? 0),
      esc(r.combinedTokensSaved ?? r.tokensSaved ?? 0),
      esc(r.combinedCostSavedUsd ?? r.costSavedUsd ?? "0.0000"),
      esc(r.prompt || ""),
    ].join(","));
  }
  return rows.join("\n") + "\n";
}

export const MODEL_PRICING_CATALOG = {
  "gemini-3-8-flash": { id: "gemini-3-8-flash", name: "Gemini 3.8 Flash (current)", provider: "Google", inputPerM: 0.15, outputPerM: 0.60 },
  "gemini-3-7-flash": { id: "gemini-3-7-flash", name: "Gemini 3.7 Flash", provider: "Google", inputPerM: 0.15, outputPerM: 0.60 },
  "gemini-3-6-flash": { id: "gemini-3-6-flash", name: "Gemini 3.6 Flash", provider: "Google", inputPerM: 0.10, outputPerM: 0.40 },
  "gemini-3-1-pro":   { id: "gemini-3-1-pro", name: "Gemini 3.1 Pro", provider: "Google", inputPerM: 1.25, outputPerM: 5.00 },
  "claude-sonnet-4-6":{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)", provider: "Anthropic", inputPerM: 3.00, outputPerM: 15.00 },
  "claude-opus-4-6":  { id: "claude-opus-4-6", name: "Claude Opus 4.6 (Thinking)", provider: "Anthropic", inputPerM: 15.00, outputPerM: 75.00 },
  "gpt-oss-120b":     { id: "gpt-oss-120b", name: "GPT-OSS 120B (Medium)", provider: "OpenAI / Open-Source", inputPerM: 0.50, outputPerM: 1.50 }
};

export function resolveModelPricing(modelName = "") {
  const rawName = (modelName || "").trim();
  const norm = rawName.toLowerCase();
  if (!norm || norm === "unknown") {
    return { id: "unknown", name: "Unknown model", provider: "Unknown", inputPerM: 0, outputPerM: 0, isUnknown: true };
  }
  if (MODEL_PRICING_CATALOG[norm]) return { ...MODEL_PRICING_CATALOG[norm] };

  // Fuzzy match exact agy model keywords
  let matchedId = null;
  if (norm.includes("opus")) matchedId = "claude-opus-4-6";
  else if (norm.includes("sonnet") || norm.includes("claude")) matchedId = "claude-sonnet-4-6";
  else if (norm.includes("oss") || norm.includes("120b") || norm.includes("gpt")) matchedId = "gpt-oss-120b";
  else if (norm.includes("3-1") || norm.includes("3.1") || norm.includes("pro")) matchedId = "gemini-3-1-pro";
  else if (norm.includes("3-6") || norm.includes("3.6")) matchedId = "gemini-3-6-flash";
  else if (norm.includes("3-7") || norm.includes("3.7")) matchedId = "gemini-3-7-flash";
  else if (norm.includes("3-8") || norm.includes("3.8") || norm.includes("flash") || norm.includes("current")) {
    matchedId = "gemini-3-8-flash";
  }

  if (matchedId) return { ...MODEL_PRICING_CATALOG[matchedId] };

  // Named models without a catalog id keep an estimated rate. Other unknown names stay unpriced.
  if (/orchestrator|neon|carbon/.test(norm)) {
    return { ...MODEL_PRICING_CATALOG["gemini-3-1-pro"], name: rawName };
  }
  if (/helium|hydrogen/.test(norm)) {
    return { ...MODEL_PRICING_CATALOG["gemini-3-8-flash"], name: rawName };
  }
  return { id: "unknown", name: rawName || "Unknown model", provider: "Unknown", inputPerM: 0, outputPerM: 0, isUnknown: true };
}

// ponytail: robustly extract chosen model name from <USER_SETTINGS_CHANGE> across all depths, whitespace & formats
const SETTING_REGEX = /(?:[\\*_`"']*)Model\s*Selection(?:[\\*_`"']*)\s*(?:from\s+(?:(?!\s+to\s+)[^<])+?\s+to\s+|(?:(?:(?:was|is|has\s+been)\s+)?(?:changed|switched|updated|set)\s+)?to\s+|[:=]|->|=>)\s*([^\r\n<]+)/gi;

function extractFromText(text) {
  if (!text || !/model\s*selection/i.test(text)) return null;
  const matches = [...text.matchAll(SETTING_REGEX)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = sanitizeModelCandidate(matches[i][1]);
    if (candidate) return candidate;
  }
  return null;
}

export function extractModelFromSettings(content) {
  if (!content || typeof content !== "string") return null;
  if (!/model\s*selection/i.test(content)) return null;

  // 1. Within <USER_SETTINGS_CHANGE...>...</USER_SETTINGS_CHANGE>, scan blocks in reverse (newest first)
  const tagMatches = [...content.matchAll(/<USER_SETTINGS_CHANGE[^>]*>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/gi)];
  if (tagMatches.length > 0) {
    for (let i = tagMatches.length - 1; i >= 0; i--) {
      const model = extractFromText(tagMatches[i][1]);
      if (model) return model;
    }
    // If explicit settings change blocks are present, do not leak outside text
    return null;
  }

  // 2. Fallback for unclosed <USER_SETTINGS_CHANGE> tag
  const unclosedIdx = content.search(/<USER_SETTINGS_CHANGE[^>]*>/i);
  if (unclosedIdx !== -1) {
    const afterTag = content.slice(unclosedIdx).replace(/^<USER_SETTINGS_CHANGE[^>]*>/i, "");
    return extractFromText(afterTag);
  }

  // 3. Fallback for direct outside-tag / line-level inputs
  return extractFromText(content);
}

function sanitizeModelCandidate(raw) {
  let candidate = (raw || "").trim();
  if (!candidate) return null;

  // 1. If candidate begins with quote, backtick, or markdown delimiter, match until paired closing delimiter
  const delimitedMatch = candidate.match(/^(\*\*|__|[`"'«“‘\[*])([\s\S]+?)(?:\1|[`"'»”’\]])/);
  if (delimitedMatch) {
    candidate = delimitedMatch[2].trim();
  } else {
    // 2. Unquoted candidate: stop at end-of-sentence (. followed by space/end, preserving version dots like 3.8/4.6),
    // comma/semicolon before subsequent setting, or closing quote/delimiter
    const stopMatch = candidate.match(/^([^`"',;<\r\n]+?)(?=\s*[,;]|\s*\.(?:\s+|$)|[`"']|$)/);
    if (stopMatch) {
      candidate = stopMatch[1].trim();
    }
  }

  // Strip enclosing quotes, backticks, markdown delimiters, brackets
  candidate = candidate.replace(/^[\\*_`"'«“‘\[]+|[\\*_`"'»”’\]]+$/g, "").trim();

  // Strip trailing period(s)
  candidate = candidate.replace(/\.+$/, "").trim();

  // Re-strip enclosing in case period was inside quotes/brackets
  candidate = candidate.replace(/^[\\*_`"'«“‘\[]+|[\\*_`"'»”’\]]+$/g, "").trim();

  if (candidate.toLowerCase() === "none") return null;

  return candidate || null;
}

// ponytail: detect active model in real-time directly from latest Antigravity IDE transcripts across all depths
export function detectActiveModelRealtime(customBrainDir = null) {
  const brainDir = customBrainDir || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  if (!fs.existsSync(brainDir)) return null;
  try {
    const candidateFiles = [];
    if (fs.statSync(brainDir).isFile()) {
      candidateFiles.push(brainDir);
    } else {
      const direct = path.join(brainDir, "transcript.jsonl");
      if (fs.existsSync(direct)) candidateFiles.push(direct);

      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const d of entries) {
        if (d.isDirectory()) {
          const standardPath = path.join(brainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
          if (fs.existsSync(standardPath)) {
            candidateFiles.push(standardPath);
          } else {
            const fullPath = path.join(brainDir, d.name, ".system_generated", "logs", "transcript_full.jsonl");
            if (fs.existsSync(fullPath)) candidateFiles.push(fullPath);
          }
          const simplePath = path.join(brainDir, d.name, "transcript.jsonl");
          if (fs.existsSync(simplePath)) candidateFiles.push(simplePath);
        }
      }
    }

    const uniqueFiles = [...new Set(candidateFiles)];
    const convs = [];
    for (const f of uniqueFiles) {
      try {
        const stat = fs.statSync(f);
        convs.push({ file: f, mtime: stat.mtimeMs });
      } catch { /* skip missing file */ }
    }
    convs.sort((a, b) => b.mtime - a.mtime);

    for (const c of convs.slice(0, 10)) {
      try {
        const lines = fs.readFileSync(c.file, "utf8").trim().split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i];
          if (!line.trim()) continue;
          if (!/model\s*selection/i.test(line)) continue;
          let step;
          try { step = JSON.parse(line); } catch { step = null; }
          if (step?.source === "MODEL") continue;
          const content = (step && typeof step.content === "string") ? step.content : line;
          const model = extractModelFromSettings(content);
          if (model) return model;
        }
      } catch { /* skip unparseable line */ }
    }
  } catch { /* ignore */ }
  return null;
}

export function normalizeEntry(l, defaultTotalSkills = 54) {
  const isError = l.status === "error" || Boolean(l.error);
  const modelKey = l.model || "unknown";
  const pricing = resolveModelPricing(modelKey);
  const compSaved = isError ? 0 : (Number(l.compressionTokensSaved) || 0);
  const rawSkillSaved = l.skillTokensSaved !== undefined
    ? Number(l.skillTokensSaved)
    : (l.tokensSaved !== undefined ? Math.max(0, Number(l.tokensSaved) - compSaved) : 0);
  const skillSaved = isError ? 0 : rawSkillSaved;
  const combinedTokens = skillSaved + compSaved;
  const rawTokens = l.rawTokens ?? (l.prompt ? Math.max(1, Math.ceil(l.prompt.length / 4)) : 0);
  const compressedTokens = l.compressedTokens ?? Math.max(0, rawTokens - compSaved);
  const ratio = isError ? 0 : (l.compressionRatio !== undefined
    ? (Number(l.compressionRatio) <= 1 ? Math.round(Number(l.compressionRatio) * 100) : Math.round(Number(l.compressionRatio)))
    : (rawTokens > 0 && compSaved > 0 ? Math.round((compSaved / rawTokens) * 100) : 0));
  const skillCost = (skillSaved / 1_000_000) * pricing.inputPerM;
  const compCost = (compSaved / 1_000_000) * pricing.inputPerM;
  const combinedCost = skillCost + compCost;
  const totalSkillsForRow = (typeof l.totalSkills === "number" && l.totalSkills > 0) ? l.totalSkills : defaultTotalSkills;
  const matchedCount = Array.isArray(l.matchedSkills) ? l.matchedSkills.length : 0;

  return {
    ...l,
    latencyMs: Number(l.latencyMs) || 0,
    legacy: (l.schemaVersion ?? 1) < 2,
    isError,
    model: modelKey,
    modelName: pricing.name,
    modelRate: pricing.inputPerM,
    pricing,
    totalSkills: totalSkillsForRow,
    matchedSkillsCount: matchedCount,
    skillTokensSaved: skillSaved,
    tokensSaved: combinedTokens,
    combinedTokensSaved: combinedTokens,
    costSavedUsd: combinedCost.toFixed(4),
    skillCostSavedUsd: skillCost.toFixed(4),
    rawTokens,
    compressedTokens,
    compressionTokensSaved: compSaved,
    compressionRatio: ratio,
    compressionLatencyMs: l.compressionLatencyMs || 0,
    compressionCostSavedUsd: compCost.toFixed(4),
    combinedCostSavedUsd: combinedCost.toFixed(4),
    status: isError ? "error" : (matchedCount > 0 ? "specialized" : "general_mode"),
  };
}

function calculateMetrics(logs, totalSkills = 54, customBrainDir = null) {
  const total = logs.length;
  const liveModel = detectActiveModelRealtime(customBrainDir);
  if (total === 0) {
    return {
      totalRequests: 0,
      errorCount: 0,
      avgLatencyMs: 0,
      totalTokensSaved: 0,
      totalSkillTokensSaved: 0,
      totalCompressionTokensSaved: 0,
      combinedTokensSaved: 0,
      avgTokenSavingsPct: 0,
      avgCompressionRatio: 0,
      avgCompressionLatencyMs: 0,
      estimatedCostSavedUsd: "0.0000",
      skillCostSavedUsd: "0.0000",
      compressionCostSavedUsd: "0.0000",
      combinedCostSavedUsd: "0.0000",
      generalModeCount: 0,
      specializedCount: 0,
      discoveredActiveModel: resolveModelPricing(liveModel || "unknown"),
      modelStats: {},
      recentLogs: [],
      trendLogs: [],
      skillStats: {}
    };
  }

  let lastModel = liveModel || "unknown";
  if (!liveModel) {
    for (const log of logs) {
      if (log.model && log.model !== "unknown") {
        lastModel = log.model;
        break;
      }
    }
  }
  const discoveredActiveModel = resolveModelPricing(lastModel);

  const normalized = logs.map((l) => normalizeEntry(l, totalSkills));

  let totalLatency = 0;
  let latencyCount = 0;
  let totalSkillSaved = 0;
  let generalCount = 0;
  let specializedCount = 0;
  let errorCount = 0;
  let totalSkillCostSaved = 0;
  let totalCompTokensSaved = 0;
  let totalCompCostSaved = 0;
  let totalModelRoutingSaved = 0;
  let totalCompLatency = 0;
  let compLogsCount = 0;
  let sumCompRatio = 0;
  let sumSavedPct = 0;
  let savedPctCount = 0;
  const skillCount = {};
  const modelCount = {};
  const frontierRate = MODEL_PRICING_CATALOG["claude-opus-4-6"].inputPerM;

  for (const row of normalized) {
    modelCount[row.modelName] = (modelCount[row.modelName] || 0) + 1;

    if (row.isError) {
      errorCount++;
      continue;
    }

    if (!row.cacheHit) {
      totalLatency += Number(row.latencyMs) || 0;
      latencyCount++;
    }

    totalSkillSaved += row.skillTokensSaved;
    totalCompTokensSaved += row.compressionTokensSaved;
    totalSkillCostSaved += (row.skillTokensSaved / 1_000_000) * row.modelRate;
    totalCompCostSaved += (row.compressionTokensSaved / 1_000_000) * row.modelRate;
    if (row.modelRate > 0 && row.modelRate < frontierRate) {
      const processedTokens = Math.max(row.compressedTokens || 0, row.rawTokens || 0);
      totalModelRoutingSaved += (processedTokens / 1_000_000) * (frontierRate - row.modelRate);
    }

    if (row.compressionLatencyMs) {
      totalCompLatency += row.compressionLatencyMs;
    }
    if (row.compressionRatio > 0) {
      sumCompRatio += row.compressionRatio;
      compLogsCount++;
    }

    if (row.totalSkills > 0) {
      sumSavedPct += ((row.totalSkills - row.matchedSkillsCount) / row.totalSkills) * 100;
      savedPctCount++;
    }

    if (row.matchedSkillsCount === 0) {
      generalCount++;
    } else {
      specializedCount++;
      for (const s of row.matchedSkills) {
        skillCount[s] = (skillCount[s] || 0) + 1;
      }
    }
  }

  const avgLatency = latencyCount > 0 ? Math.round(totalLatency / latencyCount) : 0;
  const avgSavedPct = savedPctCount > 0 ? Math.round(sumSavedPct / savedPctCount) : 0;
  const avgCompRatio = compLogsCount > 0 ? Math.round(sumCompRatio / compLogsCount) : 0;
  const avgCompLatency = compLogsCount > 0 ? Math.round(totalCompLatency / compLogsCount) : 0;

  const totalTokensSaved = totalSkillSaved + totalCompTokensSaved;
  const totalCostSavedUsd = (totalSkillCostSaved + totalCompCostSaved).toFixed(4);

  return {
    totalRequests: total,
    errorCount,
    avgLatencyMs: avgLatency,
    totalTokensSaved,
    totalSkillTokensSaved: totalSkillSaved,
    totalCompressionTokensSaved: totalCompTokensSaved,
    combinedTokensSaved: totalTokensSaved,
    avgTokenSavingsPct: avgSavedPct,
    avgCompressionRatio: avgCompRatio,
    avgCompressionLatencyMs: avgCompLatency,
    estimatedCostSavedUsd: totalCostSavedUsd,
    skillCostSavedUsd: totalSkillCostSaved.toFixed(4),
    compressionCostSavedUsd: totalCompCostSaved.toFixed(4),
    modelRoutingCostSavedUsd: totalModelRoutingSaved.toFixed(4),
    combinedCostSavedUsd: totalCostSavedUsd,
    generalModeCount: generalCount,
    specializedCount,
    discoveredActiveModel,
    modelStats: modelCount,
    recentLogs: normalized.slice(0, 30),
    trendLogs: normalized.slice(0, 20).reverse().map((row, idx) => ({
      idx: idx + 1,
      id: row.id,
      prompt: row.prompt,
      model: row.model,
      latencyMs: row.latencyMs || 0,
      tokensSaved: row.combinedTokensSaved,
      compressionTokensSaved: row.compressionTokensSaved,
      combinedTokensSaved: row.combinedTokensSaved,
      matchedSkillsCount: row.matchedSkillsCount,
      matchedSkills: row.matchedSkills || [],
      status: row.status,
      timestamp: row.timestamp
    })),
    skillStats: skillCount
  };
}

export function createDashboardServer(options = {}) {
  const brainDir = options.brainDir || path.join(getAgySmartHome(), "brain");
  const telemetryPath = options.telemetryPath || getTelemetryPath();
  const getLogs = () => getTelemetry(telemetryPath);

  // Pre-warm skills cache so concurrent initial connections do not block event loop on disk reads
  getSkillsCached();

  const sseClients = new Set();
  function localBroadcast(eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  activeServerBroadcaster = localBroadcast;

  let lastDiscoveredModel = detectActiveModelRealtime(brainDir) || "gemini-3-8-flash";
  let brainWatcher = null;
  let telemetryWatcher = null;
  let brainDebounce = null;
  let teleDebounce = null;

  if (fs.existsSync(brainDir)) {
    try {
      brainWatcher = fs.watch(brainDir, { recursive: true }, () => {
        if (!brainWatcher) return;
        clearTimeout(brainDebounce);
        brainDebounce = setTimeout(() => {
          if (!brainWatcher) return;
          const liveModel = detectActiveModelRealtime(brainDir);
          if (liveModel && liveModel !== lastDiscoveredModel) {
            lastDiscoveredModel = liveModel;
            const pricing = resolveModelPricing(liveModel);
            localBroadcast("model_switch", {
              type: "model_switch",
              model: pricing,
              discoveredActiveModel: pricing,
              timestamp: Date.now()
            });
          }
        }, 25);
      });
    } catch { /* platform without recursive watch */ }
  }

  const teleDir = path.dirname(telemetryPath);
  if (fs.existsSync(teleDir)) {
    try {
      telemetryWatcher = fs.watch(teleDir, (eventType, filename) => {
        if (!telemetryWatcher) return;
        if (!filename || filename.includes("telemetry.json")) {
          clearTimeout(teleDebounce);
          teleDebounce = setTimeout(() => {
            if (!telemetryWatcher) return;
            const logs = getLogs();
            const skills = getSkillsCached();
            const metrics = calculateMetrics(logs, skills.length, brainDir);
            metrics.availableSkillsCount = skills.length;
            metrics.config = loadConfig();
            metrics.models = Object.entries(MODEL_PRICING_CATALOG).map(([id, info]) => ({ id, ...info }));
            metrics.skills = skills.map((s) => ({ ...s, hits: metrics.skillStats[s.name] || 0 }));
            metrics.calibration = calibrateSkills(logs, metrics.config.skillWeights, { threshold: metrics.config.threshold });
            localBroadcast("telemetry", {
              type: "telemetry",
              metrics,
              timestamp: Date.now()
            });
          }, 25);
        }
      });
    } catch {}
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid request URL" }));
      return;
    }

    const origin = req.headers.origin;
    const boundPort = server.address()?.port;
    const isAllowedOrigin = isDashboardOrigin(origin, boundPort);
    if (origin && isAllowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      if (!isAllowedOrigin) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden origin" }));
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "POST" && !isAllowedOrigin) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden cross-origin POST" }));
      return;
    }

    if (url.pathname === "/api/events" && req.method === "GET") {
      const eventHeaders = {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      };
      if (origin && isAllowedOrigin) eventHeaders["Access-Control-Allow-Origin"] = origin;
      res.writeHead(200, eventHeaders);
      if (res.flushHeaders) res.flushHeaders();
      if (req.socket) {
        req.socket.setKeepAlive(true);
        req.socket.setNoDelay(true);
        req.socket.setTimeout(0);
      }

      sseClients.add(res);

      const cleanup = () => {
        sseClients.delete(res);
      };
      req.on("close", cleanup);
      res.on("finish", cleanup);
      res.on("error", cleanup);

      // Initial state handshake
      const logs = getLogs();
      const skills = getSkillsCached();
      const metrics = calculateMetrics(logs, skills.length, brainDir);
      metrics.availableSkillsCount = skills.length;
      metrics.config = loadConfig();
      metrics.models = Object.entries(MODEL_PRICING_CATALOG).map(([id, info]) => ({ id, ...info }));
      metrics.skills = skills.map((s) => ({ ...s, hits: metrics.skillStats[s.name] || 0 }));
      metrics.calibration = calibrateSkills(logs, metrics.config.skillWeights, { threshold: metrics.config.threshold });

      const pricing = metrics.discoveredActiveModel || resolveModelPricing(lastDiscoveredModel);

      const initPayload = {
        type: "init",
        model: pricing,
        discoveredActiveModel: pricing,
        metrics,
        lastUpdated: Date.now(),
        timestamp: Date.now()
      };

      res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);
      return;
    }

    if (url.pathname === "/api/config/calibrate") {
      if (req.method === "GET") {
        const logs = getLogs();
        const cfg = loadConfig();
        const calib = calibrateSkills(logs, cfg.skillWeights, { threshold: cfg.threshold });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          success: true,
          applied: false,
          totalEvaluated: calib.totalEvaluated,
          telemetryCount: calib.totalEvaluated,
          skillWeights: calib.skillWeights,
          deltas: calib.deltas,
          recommendations: calib.deltas,
          stats: calib.stats,
          config: cfg
        }));
        return;
      }

      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          let raw;
          try {
            raw = JSON.parse(body || "{}");
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Malformed JSON payload: " + err.message }));
            return;
          }

          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Request body must be a valid JSON object" }));
            return;
          }

          try {
            const payload = raw;
            const apply = Boolean(payload.apply);
            const options = (payload.options && typeof payload.options === "object" && !Array.isArray(payload.options)) ? payload.options : {};
            const logs = getLogs();
            const cfg = loadConfig();
            const threshold = typeof options.threshold === "number" ? options.threshold : cfg.threshold;

            const calib = calibrateSkills(logs, cfg.skillWeights, { threshold, ...options });

            if (apply) {
              saveConfig({ skillWeights: calib.skillWeights });
            }

            const finalConfig = loadConfig();
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              success: true,
              applied: apply,
              totalEvaluated: calib.totalEvaluated,
              telemetryCount: calib.totalEvaluated,
              skillWeights: calib.skillWeights,
              deltas: calib.deltas,
              recommendations: calib.deltas,
              stats: calib.stats,
              config: finalConfig
            }));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }
    }

    if (url.pathname === "/api/config") {
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(loadConfig()));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          try {
            const updates = JSON.parse(body || "{}");
            const saved = saveConfig(updates);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, config: saved }));
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }
    }

    if (url.pathname === "/api/metrics") {
      const skills = getSkillsCached();
      const logs = getLogs();
      const metrics = calculateMetrics(logs, skills.length, brainDir);
      metrics.availableSkillsCount = skills.length;
      metrics.config = loadConfig();
      metrics.models = Object.entries(MODEL_PRICING_CATALOG).map(([id, info]) => ({
        id,
        ...info
      }));
      metrics.skills = skills.map((s) => ({
        ...s,
        hits: metrics.skillStats[s.name] || 0
      }));
      metrics.calibration = calibrateSkills(logs, metrics.config.skillWeights, { threshold: metrics.config.threshold });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(metrics));
      return;
    }

    if (url.pathname === "/api/models/live" && req.method === "GET") {
      const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      const cache = force ? await refreshModelCache({ force: true }) : (readModelCache() || await refreshModelCache());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cache));
      return;
    }

    if (url.pathname === "/api/models") {
      const q = (url.searchParams.get("q") || "").toLowerCase().trim();
      let list = Object.entries(MODEL_PRICING_CATALOG).map(([id, info]) => ({
        id,
        ...info
      }));
      if (q) {
        list = list.filter((m) =>
          m.id.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q)
        );
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }

    if (url.pathname === "/api/skills") {
      const skills = getSkillsCached();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(skills));
      return;
    }

    if (url.pathname === "/api/export" && req.method === "GET") {
      const format = (url.searchParams.get("format") || "json").toLowerCase();
      const skills = getSkillsCached();
      const logs = getLogs().map((l) => normalizeEntry(l, skills.length));
      if (format === "csv") {
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="agy-smart-telemetry.csv"',
        });
        res.end(telemetryToCsv(logs));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="agy-smart-telemetry.json"',
      });
      res.end(JSON.stringify(logs, null, 2));
      return;
    }

    if (url.pathname === "/api/clear" && req.method === "POST") {
      const cleared = clearTelemetry(telemetryPath);
      res.writeHead(cleared ? 200 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cleared ? { success: true } : { error: "Could not clear telemetry" }));
      return;
    }

    if (url.pathname === "/api/test" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        try {
          const { prompt, prevContext, model, compress } = JSON.parse(body || "{}");
          if (!prompt || !prompt.trim()) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Prompt is required" }));
            return;
          }

          const pickedModel = model || "gemini-3-8-flash";
          const pricing = resolveModelPricing(pickedModel);

          const shouldCompress = compress !== false && compress !== "false";
          const compResult = shouldCompress
            ? await prunePromptTokens(prompt)
            : {
                prompt,
                prunedPrompt: prompt,
                compressedPrompt: prompt,
                rawTokens: estimateTokens(prompt),
                compressedTokens: estimateTokens(prompt),
                tokensSaved: 0,
                compressionTokensSaved: 0,
                compressionRatio: 0,
                latencyMs: 0
              };

          const rawTokens = compResult.rawTokens || estimateTokens(prompt);
          const compressedTokens = compResult.compressedTokens ?? rawTokens;
          const compressionTokensSaved = compResult.compressionTokensSaved ?? compResult.tokensSaved ?? Math.max(0, rawTokens - compressedTokens);
          const compressionRatio = compResult.compressionRatio || 0;
          const compressionLatencyMs = compResult.latencyMs || 0;
          const compressedPrompt = compResult.compressedPrompt || compResult.prompt || prompt;

          const skills = getSkillsCached();
          const cfg = loadConfig();
          const testTimeout = Math.max(cfg.timeoutMs || 2000, 4000);
          let [result, effortResult] = await Promise.all([
            queryJevRouter(compressedPrompt, skills, { ...cfg, timeoutMs: testTimeout }, undefined, prevContext),
            inferEffortLevel(compressedPrompt, { timeoutMs: testTimeout, prevContext })
          ]);
          if ((!result.matchedSkills || result.matchedSkills.length === 0) && result.error) {
            result = await queryJevRouter(compressedPrompt, skills, { ...cfg, timeoutMs: 5000 }, undefined, prevContext);
          }

          const skillTokensSaved = computeSavings(skills, result);
          const costSaved = ((skillTokensSaved / 1_000_000) * pricing.inputPerM).toFixed(4);
          const compSavedActual = result.error ? 0 : compressionTokensSaved;
          const compressionCostSavedUsd = ((compSavedActual / 1_000_000) * pricing.inputPerM).toFixed(4);
          const combinedTokensSaved = skillTokensSaved + compSavedActual;
          const combinedCostSavedUsd = ((combinedTokensSaved / 1_000_000) * pricing.inputPerM).toFixed(4);

          const entry = {
            schemaVersion: 2,
            id: `run-${Date.now()}`,
            timestamp: Date.now(),
            prompt: prompt.trim(),
            model: pickedModel,
            effort: effortResult.effort,
            effortScore: effortResult.score,
            effortConfidence: effortResult.confidence,
            matchedSkills: result.matchedSkills,
            latencyMs: result.latencyMs,
            totalSkills: skills.length,
            skillTokensSaved,
            tokensSaved: combinedTokensSaved,
            costSavedUsd: combinedCostSavedUsd,
            skillCostSavedUsd: costSaved,
            rawTokens,
            compressedTokens,
            compressionTokensSaved: compSavedActual,
            compressionRatio: result.error ? 0 : compressionRatio,
            compressionLatencyMs,
            compressionCostSavedUsd,
            combinedTokensSaved,
            combinedCostSavedUsd,
            compressedPrompt,
            compressionApplied: compSavedActual > 0,
            status: result.error ? "error" : (result.matchedSkills.length > 0 ? "specialized" : "general_mode"),
            probabilities: result.probabilities,
            rawProbabilities: result.rawProbabilities || {},
            error: result.error
          };

          saveTelemetry(entry, telemetryPath);

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ...result,
            effort: effortResult.effort,
            effortScore: effortResult.score,
            effortConfidence: effortResult.confidence,
            skillTokensSaved,
            tokensSaved: combinedTokensSaved,
            totalSkills: skills.length,
            timestamp: entry.timestamp,
            model: pickedModel,
            modelName: pricing.name,
            modelRate: pricing.inputPerM,
            costSavedUsd: combinedCostSavedUsd,
            skillCostSavedUsd: costSaved,
            rawTokens,
            compressedTokens,
            compressionTokensSaved: compSavedActual,
            compressionRatio: result.error ? 0 : compressionRatio,
            compressionLatencyMs,
            compressionCostSavedUsd,
            combinedTokensSaved,
            combinedCostSavedUsd,
            compressedPrompt
          }));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Serve HTML Dashboard
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderDashboardHtml());
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  const origClose = server.close.bind(server);
  server.close = function (cb) {
    if (brainDebounce) { clearTimeout(brainDebounce); brainDebounce = null; }
    if (teleDebounce) { clearTimeout(teleDebounce); teleDebounce = null; }
    if (brainWatcher) {
      const bw = brainWatcher;
      brainWatcher = null;
      try { bw.close(); } catch {}
    }
    if (telemetryWatcher) {
      const tw = telemetryWatcher;
      telemetryWatcher = null;
      try { tw.close(); } catch {}
    }
    for (const client of sseClients) {
      try {
        if (!client.destroyed) {
          client.end();
        }
      } catch {}
    }
    sseClients.clear();
    if (typeof server.closeAllConnections === "function") {
      try { server.closeAllConnections(); } catch {}
    }
    if (activeServerBroadcaster === localBroadcast) {
      activeServerBroadcaster = null;
    }
    return origClose(cb);
  };

  server.broadcastSSE = localBroadcast;
  server.sseClients = sseClients;

  return server;
}

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en" data-bs-theme="light">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Antigravity agy-smart Performance Meter</title>
  <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">
  <script src="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js"></script>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      /* Flip7 Design System Tokens */
      --primary: #2BA8A2;
      --primary-light: #3CC4BD;
      --primary-dark: #1E8C86;
      --primary-bg: #E8F6F5;
      --accent-gold: #FFD23F;
      --accent-light: #FFE47A;
      --accent-dark: #E6B800;
      --coral: #EF6C4A;
      --coral-light: #FF8A6A;
      --coral-dark: #D45233;
      --cream: #FFF8E7;
      --cream-dark: #F5E6C4;
      --sky-blue: #5DADE2;
      --surface-base: #EFF8F7;
      --surface-card: #FFFFFF;
      --ink-dark: #173F3D;
      --ink-muted: #527977;
      --border-soft: rgba(43, 168, 162, 0.22);
      --border-dark: #1E3A38;
      --success: #27AE60;
      --error: #E74C3C;

      /* Colored Glow Elevation */
      --shadow-sm: 0 2px 8px rgba(0, 0, 0, 0.08);
      --shadow-md: 0 4px 16px rgba(0, 0, 0, 0.12);
      --shadow-lg: 0 8px 32px rgba(0, 0, 0, 0.16);
      --shadow-card: 0 4px 20px rgba(43, 168, 162, 0.12);
      --shadow-coral-glow: 0 4px 20px rgba(239, 108, 74, 0.35);
      --shadow-teal-glow: 0 4px 20px rgba(43, 168, 162, 0.30);
      --shadow-accent-glow: 0 4px 20px rgba(255, 210, 63, 0.40);
      --shadow-sky-glow: 0 4px 16px rgba(93, 173, 226, 0.30);
      --shadow-focus: 0 0 0 4px rgba(43, 168, 162, 0.15);

      /* Legacy token aliases */
      --bg-base: var(--surface-base);
      --card-bg: var(--surface-card);
      --card-border: var(--border-soft);
      --accent-cyan: var(--sky-blue);
      --accent-green: var(--success);
      --accent-purple: var(--primary);
      --accent-orange: var(--accent-gold);
      --accent-red: var(--coral);
    }
    body {
      background-color: var(--surface-base);
      background-image:
        radial-gradient(circle at 12% 10%, rgba(255, 210, 63, 0.14), transparent 34%),
        radial-gradient(circle at 88% 8%, rgba(43, 168, 162, 0.14), transparent 38%),
        radial-gradient(circle at 50% 96%, rgba(239, 108, 74, 0.10), transparent 36%);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--ink-dark);
      min-height: 100vh;
    }
    .mono { font-family: 'JetBrains Mono', monospace; }

    /* Flip7 Logo (Fanned cards + tilted badge + folded ribbon) */
    .flip7-header {
      background: var(--surface-card);
      border: 2px solid var(--border-dark);
      border-radius: 20px;
      box-shadow: var(--shadow-card);
      padding: 16px 20px;
    }
    .flip7-logo {
      position: relative;
      display: inline-flex;
      flex-direction: column;
      align-items: center;
      padding: 6px 14px 10px;
      margin-right: 6px;
      isolation: isolate;
    }
    .flip7-fan {
      position: relative;
      width: 112px;
      height: 52px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .flip7-fan-card {
      position: absolute;
      width: 24px;
      height: 36px;
      border-radius: 5px;
      border: 1.5px solid var(--border-dark);
      bottom: 6px;
      transform-origin: bottom center;
      z-index: 0;
      box-shadow: 0 2px 6px rgba(43, 168, 162, 0.18);
    }
    .flip7-fan-card:nth-child(1) { background: var(--coral); transform: rotate(-24deg) translateX(-14px); }
    .flip7-fan-card:nth-child(2) { background: var(--sky-blue); transform: rotate(-12deg) translateX(-7px); }
    .flip7-fan-card:nth-child(3) { background: var(--primary); transform: rotate(0deg); }
    .flip7-fan-card:nth-child(4) { background: var(--accent-gold); transform: rotate(12deg) translateX(7px); }
    .flip7-fan-card:nth-child(5) { background: var(--coral-light); transform: rotate(24deg) translateX(14px); }
    .flip7-title-plate {
      position: relative;
      z-index: 2;
      background: var(--cream);
      border: 2.5px solid var(--border-dark);
      border-radius: 8px;
      padding: 2px 10px;
      transform: rotate(-3deg) skewX(-6deg);
      box-shadow: 3px 3px 0 var(--border-dark);
      display: flex;
      align-items: baseline;
      gap: 2px;
      line-height: 1;
    }
    .flip7-word-main {
      font-weight: 800;
      font-size: 1.05rem;
      letter-spacing: 0.06em;
      color: var(--primary-dark);
      text-shadow: 1px 1px 0 #FFFFFF;
    }
    .flip7-word-accent {
      font-weight: 800;
      font-size: 1.35rem;
      color: var(--accent-gold);
      display: inline-block;
      transform: rotate(5deg);
      text-shadow:
        -1.5px -1.5px 0 var(--border-dark),
        1.5px -1.5px 0 var(--border-dark),
        -1.5px 1.5px 0 var(--border-dark),
        1.5px 1.5px 0 var(--border-dark),
        2px 2px 0 var(--border-dark);
    }
    .flip7-ribbon {
      position: relative;
      z-index: 1;
      margin-top: -4px;
      background: var(--cream);
      border: 2px solid var(--border-dark);
      padding: 2px 10px;
      font-size: 0.62rem;
      font-weight: 800;
      letter-spacing: 0.16em;
      color: var(--primary-dark);
      text-transform: uppercase;
      box-shadow: 0 2px 8px rgba(43, 168, 162, 0.16);
    }
    .flip7-ribbon::before,
    .flip7-ribbon::after {
      content: "";
      position: absolute;
      top: 5px;
      width: 10px;
      height: 14px;
      background: var(--cream-dark);
      border: 2px solid var(--border-dark);
      z-index: -1;
    }
    .flip7-ribbon::before { left: -7px; clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%, 35% 50%); }
    .flip7-ribbon::after { right: -7px; clip-path: polygon(0 0, 100% 0, 65% 50%, 100% 100%, 0 100%); }

    /* Cards with Flip7 left accent bar */
    .card {
      background-color: var(--surface-card);
      border: 1.5px solid var(--border-soft);
      border-left: 5px solid var(--primary-light);
      border-radius: 16px;
      box-shadow: var(--shadow-card);
      color: var(--ink-dark);
    }
    .card.accent-gold {
      border-left-color: var(--accent-gold);
      background: linear-gradient(135deg, #FFFFFF 0%, #FFFDF2 100%);
      box-shadow: var(--shadow-accent-glow);
    }
    .card.accent-coral {
      border-left-color: var(--coral);
      box-shadow: var(--shadow-coral-glow);
    }
    .card.accent-sky {
      border-left-color: var(--sky-blue);
      box-shadow: var(--shadow-sky-glow);
    }
    .card-header {
      background-color: var(--primary-bg);
      border-bottom: 2px dashed rgba(43, 168, 162, 0.35);
      border-radius: 11px 15px 0 0 !important;
      font-weight: 800;
      color: var(--primary-dark);
      letter-spacing: 0.02em;
      padding: 0.75rem 1.1rem;
    }

    /* Pill Buttons & Bounce Micro-Interactions */
    .btn {
      border-radius: 999px !important;
      font-weight: 700;
      min-height: 36px;
      transition: transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.2s ease, background-color 0.2s ease;
    }
    .btn:active {
      transform: scale(0.95);
    }
    .btn-primary,
    .btn-flip7-gold {
      position: relative;
      overflow: hidden;
      background: linear-gradient(180deg, var(--accent-light) 0%, var(--accent-gold) 100%) !important;
      color: var(--border-dark) !important;
      border: 2px solid var(--border-dark) !important;
      box-shadow: var(--shadow-accent-glow) !important;
    }
    .btn-primary::before,
    .btn-flip7-gold::before {
      content: "";
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 45%;
      background: linear-gradient(180deg, rgba(255,255,255,0.55) 0%, rgba(255,255,255,0) 100%);
      pointer-events: none;
    }
    .btn-primary:hover,
    .btn-flip7-gold:hover {
      background: linear-gradient(180deg, var(--accent-gold) 0%, var(--accent-dark) 100%) !important;
      transform: translateY(-1px);
    }
    .btn-outline-info {
      color: var(--primary-dark) !important;
      border: 1.5px solid var(--primary) !important;
      background: var(--primary-bg) !important;
      box-shadow: var(--shadow-teal-glow);
    }
    .btn-outline-info:hover {
      background: var(--primary) !important;
      color: #FFFFFF !important;
    }
    .btn-outline-primary {
      color: #1B6CA8 !important;
      border: 1.5px solid var(--sky-blue) !important;
      background: rgba(93, 173, 226, 0.12) !important;
      box-shadow: var(--shadow-sky-glow);
    }
    .btn-outline-primary:hover {
      background: var(--sky-blue) !important;
      color: #FFFFFF !important;
    }
    .btn-outline-warning {
      color: var(--border-dark) !important;
      border: 1.5px solid var(--accent-dark) !important;
      background: rgba(255, 210, 63, 0.25) !important;
      box-shadow: var(--shadow-accent-glow);
    }
    .btn-outline-warning:hover {
      background: var(--accent-gold) !important;
      color: var(--border-dark) !important;
    }
    .btn-outline-danger {
      color: var(--coral-dark) !important;
      border: 1.5px solid var(--coral) !important;
      background: rgba(239, 108, 74, 0.10) !important;
      box-shadow: var(--shadow-coral-glow);
    }
    .btn-outline-danger:hover {
      background: var(--coral) !important;
      color: #FFFFFF !important;
    }
    .btn-outline-secondary {
      color: var(--primary-dark) !important;
      border: 1.5px solid rgba(43, 168, 162, 0.4) !important;
      background: var(--cream) !important;
    }
    .btn-outline-secondary:hover,
    .btn-outline-secondary.active {
      background: var(--primary) !important;
      color: #FFFFFF !important;
      border-color: var(--primary-dark) !important;
      box-shadow: var(--shadow-teal-glow);
    }

    /* Cream Inputs & Selects */
    .form-control,
    .form-select,
    .input-group-text {
      background-color: var(--cream) !important;
      color: var(--ink-dark) !important;
      border: 1.5px solid rgba(43, 168, 162, 0.35) !important;
      border-radius: 12px !important;
    }
    .input-group > .form-control:not(:first-child),
    .input-group > .form-select:not(:first-child) {
      border-top-left-radius: 0 !important;
      border-bottom-left-radius: 0 !important;
    }
    .input-group > .input-group-text:first-child {
      border-top-right-radius: 0 !important;
      border-bottom-right-radius: 0 !important;
      font-weight: 800;
      color: var(--primary-dark) !important;
      background-color: var(--primary-bg) !important;
    }
    .form-control:focus,
    .form-select:focus {
      box-shadow: var(--shadow-focus) !important;
      border-color: var(--primary) !important;
    }
    .form-range::-webkit-slider-thumb {
      background: var(--primary);
      box-shadow: var(--shadow-teal-glow);
    }

    /* Flip7 light-theme utility remaps (preserves existing markup hooks) */
    .text-light { color: var(--ink-dark) !important; }
    .text-secondary { color: var(--ink-muted) !important; }
    .text-info { color: var(--primary-dark) !important; }
    .text-warning { color: #B8860B !important; }
    .text-success { color: var(--success) !important; }
    .bg-black,
    .bg-dark {
      background-color: var(--cream) !important;
      color: var(--ink-dark) !important;
    }
    .border-secondary,
    .border-secondary-subtle {
      border-color: var(--border-soft) !important;
    }
    .modal-content {
      background-color: var(--surface-card) !important;
      border: 2px solid var(--border-dark) !important;
      border-radius: 22px !important;
      box-shadow: var(--shadow-lg), var(--shadow-teal-glow) !important;
    }
    .modal-header {
      background: var(--primary-bg);
      border-bottom: 2px dashed rgba(43, 168, 162, 0.35) !important;
      border-radius: 20px 20px 0 0 !important;
    }
    .btn-close-white { filter: none !important; }
    .table {
      --bs-table-bg: var(--surface-card);
      --bs-table-hover-bg: var(--primary-bg);
      --bs-table-color: var(--ink-dark);
      --bs-table-border-color: rgba(43, 168, 162, 0.16);
    }
    .table thead th {
      background: var(--cream);
      color: var(--primary-dark);
      font-weight: 800;
      border-bottom: 2px dashed rgba(43, 168, 162, 0.35);
    }

    .meter-circle {
      position: relative;
      width: 170px;
      height: 95px;
      margin: 0 auto;
      overflow: hidden;
    }
    .meter-gauge-svg {
      width: 170px;
      height: 170px;
      transform: rotate(-90deg);
    }
    .meter-value-overlay {
      position: absolute;
      bottom: 2px;
      left: 0;
      right: 0;
      text-align: center;
    }
    .badge {
      border-radius: 999px;
      font-weight: 700;
    }
    .badge-skill {
      background-color: rgba(93, 173, 226, 0.18);
      color: #1B6CA8;
      border: 1.5px solid rgba(93, 173, 226, 0.45);
      border-radius: 999px;
      padding: 3px 9px;
      font-size: 0.72rem;
    }
    .badge-general {
      background-color: rgba(39, 174, 96, 0.15);
      color: #1E8449;
      border: 1.5px solid rgba(39, 174, 96, 0.4);
      border-radius: 999px;
      padding: 3px 9px;
      font-size: 0.72rem;
    }
    .prob-bar {
      height: 8px;
      background: var(--primary-bg);
      border: 1px solid rgba(43, 168, 162, 0.25);
      border-radius: 999px;
      overflow: hidden;
    }
    .prob-fill {
      height: 100%;
      background: linear-gradient(90deg, var(--primary), var(--accent-gold));
      border-radius: 999px;
      transition: width 0.4s ease;
    }
    .pulse-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background-color: var(--success);
      box-shadow: 0 0 8px rgba(39, 174, 96, 0.7);
      animation: pulse 2s infinite;
    }
    @keyframes pulse {
      0% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(1.2); }
      100% { opacity: 1; transform: scale(1); }
    }
    .trend-chart-box {
      position: relative;
      width: 100%;
      height: 190px;
    }
    .trend-tooltip {
      position: absolute;
      display: none;
      background: var(--cream);
      color: var(--ink-dark);
      border: 2px solid var(--border-dark);
      border-radius: 12px;
      padding: 8px 12px;
      font-size: 0.75rem;
      pointer-events: none;
      z-index: 10;
      box-shadow: var(--shadow-teal-glow);
      max-width: 320px;
    }
    .skill-card {
      transition: transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1), border-color 0.18s ease, box-shadow 0.18s ease;
      background: var(--surface-card);
      border: 1.5px solid var(--border-soft);
      border-left: 5px solid var(--primary-light);
      border-radius: 16px;
      box-shadow: var(--shadow-card);
    }
    .skill-card:hover {
      border-color: var(--primary) !important;
      border-left-color: var(--accent-gold) !important;
      box-shadow: var(--shadow-accent-glow);
      transform: translateY(-2px);
    }
    .pill-stat {
      background: var(--surface-card);
      border: 1.5px solid var(--border-soft);
      border-radius: 999px;
      padding: 4px 12px;
      font-size: 0.8rem;
      box-shadow: var(--shadow-sm);
    }
    .x-small { font-size: 0.75rem; }
    .pip-overlay {
      box-sizing: border-box;
      width: 290px;
      max-width: 290px;
      background: var(--surface-card);
      border: 2px solid var(--border-dark);
      border-left: 5px solid var(--accent-gold);
      border-radius: 16px;
      box-shadow: var(--shadow-teal-glow);
    }
    body:not(.pip-mode) .pip-overlay {
      display: none;
    }
    body.pip-mode {
      padding: 12px !important;
      margin: 0 !important;
      box-sizing: border-box !important;
      overflow-x: hidden !important;
      background: var(--surface-base) !important;
      display: flex !important;
      justify-content: center !important;
      align-items: center !important;
      min-height: 100vh !important;
    }
    /* Offline layout fallback (keeps dashboard usable if CDN CSS fails) */
    .container-fluid { width: 100%; margin: 0 auto; box-sizing: border-box; }
    .row { display: flex; flex-wrap: wrap; }
    .d-flex { display: flex; }
    .flex-wrap { flex-wrap: wrap; }
    .flex-column { flex-direction: column; }
    .justify-content-between { justify-content: space-between; }
    .align-items-center { align-items: center; }
    .gap-1 { gap: 0.25rem; }
    .gap-2 { gap: 0.5rem; }
    .gap-3 { gap: 1rem; }
    .mb-0 { margin-bottom: 0; }
    .mb-1 { margin-bottom: 0.25rem; }
    .mb-2 { margin-bottom: 0.5rem; }
    .mb-3 { margin-bottom: 1rem; }
    .mb-4 { margin-bottom: 1.25rem; }
    .p-3 { padding: 1rem; }
    .w-100 { width: 100%; }
    .h-100 { height: 100%; }
    .table-responsive { overflow-x: auto; }
    body.pip-mode #fullDashboardContainer {
      display: none !important;
    }
    body.pip-mode .pip-overlay {
      display: block !important;
      margin: auto;
    }
  </style>
</head>
<body class="p-3 p-md-4">
  <div id="fullDashboardContainer" class="container-fluid max-w-1400" style="max-width: 1400px;">
    
    <!-- Top Navbar (Flip7 3-layer logo + ribbon) -->
    <header class="flip7-header d-flex flex-wrap justify-content-between align-items-center mb-4">
      <div class="d-flex align-items-center gap-3">
        <div class="flip7-logo" aria-label="agy-smart Flip7 emblem">
          <div class="flip7-fan">
            <span class="flip7-fan-card"></span>
            <span class="flip7-fan-card"></span>
            <span class="flip7-fan-card"></span>
            <span class="flip7-fan-card"></span>
            <span class="flip7-fan-card"></span>
            <div class="flip7-title-plate">
              <span class="flip7-word-main">AGY</span><span class="flip7-word-accent">1</span>
            </div>
          </div>
          <div class="flip7-ribbon">SYS-ONE</div>
        </div>
        <div>
          <h4 class="mb-0 fw-extrabold d-flex align-items-center gap-2" style="font-weight:800; letter-spacing:0.03em; color:var(--primary-dark);">
            agy-smart <span class="badge bg-warning bg-opacity-50 text-dark border border-dark border-opacity-25 fs-6">System 1 Router</span>
          </h4>
          <small class="text-secondary fw-semibold">TypeSafe Jev Model Metered Performance Dashboard</small>
        </div>
      </div>
      <div class="d-flex align-items-center gap-2 mt-2 mt-sm-0 flex-wrap">
        <span id="discoveredModelBadge" class="badge bg-primary bg-opacity-10 text-info border border-info border-opacity-25 mono small py-1 px-2 d-flex align-items-center gap-1">
          <span class="pulse-dot me-1"></span> Active: <span id="discoveredModelName" class="fw-bold">Detecting...</span>
        </span>
        <span id="sseLiveBadge" class="badge bg-success bg-opacity-10 text-success-emphasis border border-success border-opacity-25 mono small py-1 px-2 d-flex align-items-center gap-1" title="Real-time Server-Sent Events stream active">
          <span class="pulse-dot me-1"></span> Live SSE
        </span>
        <button id="btnTogglePip" class="btn btn-sm btn-outline-info d-flex align-items-center gap-1" onclick="togglePipMode()" title="Toggle Compact Desktop PiP Overlay">
          🖼️ PiP Overlay
        </button>
        <button class="btn btn-sm btn-outline-info d-flex align-items-center gap-1" data-bs-toggle="modal" data-bs-target="#configModal">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
          Router Settings
        </button>
        <button class="btn btn-sm btn-outline-secondary" onclick="fetchMetrics()">Refresh</button>
      </div>
    </header>

    <!-- Modal: Live Configuration Editor -->
    <div class="modal fade" id="configModal" tabindex="-1" aria-labelledby="configModalLabel" aria-hidden="true">
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content bg-dark border-secondary">
          <div class="modal-header border-secondary-subtle">
            <h5 class="modal-title fw-bold d-flex align-items-center gap-2" id="configModalLabel">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
              Live Router Settings
            </h5>
            <button type="button" class="btn-close btn-close-white" data-bs-dismiss="modal" aria-label="Close"></button>
          </div>
          <div class="modal-body">
            <p class="small text-secondary mb-3">Tune routing threshold, max skill injection cap, and timeout with immediate effect.</p>
            
            <!-- Quick Presets -->
            <div class="mb-3">
              <label class="form-label small text-secondary fw-bold text-uppercase">Presets</label>
              <div class="d-flex gap-2">
                <button type="button" class="btn btn-sm btn-outline-info" onclick="applyPreset(0.35, 7, 2000)">⚡ Aggressive</button>
                <button type="button" class="btn btn-sm btn-outline-primary" onclick="applyPreset(0.50, 5, 2000)">🎯 Balanced</button>
                <button type="button" class="btn btn-sm btn-outline-warning" onclick="applyPreset(0.65, 3, 2000)">🛡️ Strict</button>
              </div>
            </div>

            <!-- Threshold Slider -->
            <div class="mb-3">
              <div class="d-flex justify-content-between align-items-center mb-1">
                <label for="cfgThreshold" class="form-label small text-secondary fw-bold mb-0">PROBABILITY THRESHOLD</label>
                <span id="cfgThresholdVal" class="badge bg-primary mono">--</span>
              </div>
              <input type="range" class="form-range" id="cfgThreshold" min="0.10" max="0.90" step="0.05" value="0.50" oninput="document.getElementById('cfgThresholdVal').textContent=Number(this.value).toFixed(2)">
              <div class="d-flex justify-content-between text-secondary x-small mono">
                <span>0.10 (More skills matched)</span>
                <span>0.90 (High precision only)</span>
              </div>
            </div>

            <!-- Max Skills -->
            <div class="mb-3">
              <label for="cfgMaxSkills" class="form-label small text-secondary fw-bold mb-1">MAX SKILLS CAP</label>
              <input type="number" class="form-control bg-black border-secondary text-light mono" id="cfgMaxSkills" min="1" max="15" value="5">
              <small class="text-secondary">Upper bound of specialized skills injected per session.</small>
            </div>

            <!-- Timeout Ms -->
            <div class="mb-3">
              <label for="cfgTimeoutMs" class="form-label small text-secondary fw-bold mb-1">JEV API TIMEOUT (MS)</label>
              <input type="number" class="form-control bg-black border-secondary text-light mono" id="cfgTimeoutMs" min="300" max="10000" step="100" value="2000">
              <small class="text-secondary">Timeout limit before graceful fallback.</small>
            </div>

            <!-- Compressor Threshold -->
            <div class="mb-3">
              <label for="cfgCompressThreshold" class="form-label small text-secondary fw-bold mb-1">COMPRESSOR THRESHOLD (CHARS)</label>
              <input type="number" class="form-control bg-black border-secondary text-light mono" id="cfgCompressThreshold" min="50" max="2000" step="50" value="200">
              <small class="text-secondary">Minimum prompt length before auto-pruning triggers.</small>
            </div>

            <!-- Verbose Toggle -->
            <div class="form-check form-switch mb-2">
              <input class="form-check-input" type="checkbox" role="switch" id="cfgVerbose">
              <label class="form-check-label small" for="cfgVerbose">Verbose CLI Console Output</label>
            </div>

            <!-- Auto-Compress Toggle -->
            <div class="form-check form-switch mb-2">
              <input class="form-check-input" type="checkbox" role="switch" id="cfgAutoCompress">
              <label class="form-check-label small" for="cfgAutoCompress">Auto-Compress Prompts</label>
            </div>

            <!-- Auto-Model Routing Toggle (Google SDLC) -->
            <div class="form-check form-switch mb-3">
              <input class="form-check-input" type="checkbox" role="switch" id="cfgAutoModel">
              <label class="form-check-label small" for="cfgAutoModel">Auto-Model Routing by Effort</label>
            </div>

            <!-- Cache TTL & Profile -->
            <div class="row g-2 mb-2">
              <div class="col-6">
                <label for="cfgCacheTtlMs" class="form-label small text-secondary fw-bold mb-1">CACHE TTL (MS)</label>
                <input type="number" class="form-control bg-black border-secondary text-light mono" id="cfgCacheTtlMs" min="0" max="86400000" step="1000" value="0">
                <small class="text-secondary">0 = always live</small>
              </div>
              <div class="col-6">
                <label for="cfgProfile" class="form-label small text-secondary fw-bold mb-1">SDLC PROFILE</label>
                <select id="cfgProfile" class="form-select bg-black border-secondary text-light mono">
                  <option value="default">default</option>
                  <option value="vibe">vibe (fast)</option>
                  <option value="prod">prod (strict)</option>
                </select>
              </div>
            </div>

            <div id="cfgAlertBox" class="alert alert-success py-2 px-3 small mt-3" style="display:none;"></div>
          </div>
          <div class="modal-footer border-secondary-subtle">
            <button type="button" class="btn btn-sm btn-secondary" data-bs-dismiss="modal">Close</button>
            <button type="button" class="btn btn-sm btn-primary fw-bold" id="btnSaveConfig" onclick="saveDashboardConfig()">Save Changes</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Row 1: Key Performance Gauges / Meters -->
    <div class="row g-3 mb-4">
      
      <!-- Meter 1: Latency Speedometer -->
      <div class="col-12 col-sm-6 col-xl">
        <div class="card h-100 p-3">
          <div class="d-flex justify-content-between align-items-center mb-2">
            <span class="text-secondary small fw-bold text-uppercase">Avg Response Speed</span>
            <span class="badge bg-success bg-opacity-10 text-success-emphasis border border-success border-opacity-25">Ultra Fast</span>
          </div>
          <div class="meter-circle my-1">
            <svg class="meter-gauge-svg" viewBox="0 0 100 100">
              <circle cx="50" cy="50" r="40" fill="none" stroke="#E8F6F5" stroke-width="12" stroke-dasharray="125.6 251.2"></circle>
              <circle id="gaugeLatency" cx="50" cy="50" r="40" fill="none" stroke="#2BA8A2" stroke-width="12" stroke-dasharray="0 251.2" stroke-linecap="round" style="transition: stroke-dasharray 0.6s ease;"></circle>
            </svg>
            <div class="meter-value-overlay">
              <span id="meterLatencyVal" class="fs-3 fw-bold mono text-light">--</span>
              <small class="text-secondary">ms</small>
            </div>
          </div>
          <div class="d-flex justify-content-between text-secondary x-small px-2 mt-1">
            <span class="mono">0ms</span>
            <span class="mono text-center">1000ms</span>
            <span class="mono">2000ms</span>
          </div>
        </div>
      </div>

      <!-- Meter 2: Skill Efficiency Gauge -->
      <div class="col-12 col-sm-6 col-xl">
        <div class="card h-100 p-3">
          <div class="d-flex justify-content-between align-items-center mb-2">
            <span class="text-secondary small fw-bold text-uppercase">Context Efficiency</span>
            <span class="badge bg-info bg-opacity-10 text-info border border-info border-opacity-25">Savings</span>
          </div>
          <div class="meter-circle my-1">
            <svg class="meter-gauge-svg" viewBox="0 0 100 100">
              <circle cx="50" cy="50" r="40" fill="none" stroke="#E8F6F5" stroke-width="12" stroke-dasharray="125.6 251.2"></circle>
              <circle id="gaugeTokens" cx="50" cy="50" r="40" fill="none" stroke="#5DADE2" stroke-width="12" stroke-dasharray="0 251.2" stroke-linecap="round" style="transition: stroke-dasharray 0.6s ease;"></circle>
            </svg>
            <div class="meter-value-overlay">
              <span id="meterTokenPct" class="fs-3 fw-bold mono text-info">--</span>
              <small class="text-secondary">%</small>
            </div>
          </div>
          <div class="d-flex justify-content-between text-secondary x-small px-2 mt-1">
            <span class="mono">0%</span>
            <span class="mono text-center">Skill Reduction</span>
            <span class="mono">100%</span>
          </div>
        </div>
      </div>

      <!-- Meter 2.5: Context Compressor Savings Gauge -->
      <div class="col-12 col-sm-6 col-xl">
        <div class="card h-100 p-3">
          <div class="d-flex justify-content-between align-items-center mb-2">
            <span class="text-secondary small fw-bold text-uppercase">Context Compressor Savings</span>
            <span class="badge bg-purple bg-opacity-10 text-purple border border-purple border-opacity-25" style="color:#6f42c1; border-color:#6f42c140;">Pruning</span>
          </div>
          <div class="meter-circle my-1">
            <svg class="meter-gauge-svg" viewBox="0 0 100 100">
              <circle cx="50" cy="50" r="40" fill="none" stroke="#FFF8E7" stroke-width="12" stroke-dasharray="125.6 251.2"></circle>
              <circle id="gaugeCompressor" cx="50" cy="50" r="40" fill="none" stroke="#EF6C4A" stroke-width="12" stroke-dasharray="0 251.2" stroke-linecap="round" style="transition: stroke-dasharray 0.6s ease;"></circle>
            </svg>
            <div class="meter-value-overlay">
              <span id="meterCompressorPct" class="fs-3 fw-bold mono" style="color:#bc8cff;">--</span>
              <small class="text-secondary">%</small>
            </div>
          </div>
          <div class="d-flex justify-content-between text-secondary x-small px-2 mt-1">
            <span class="mono">Pruned: <span id="meterCompressorTokens" class="text-light mono">0</span></span>
            <span class="mono">Saved: <span id="meterCompressorCost" class="text-success mono">$0.0000</span></span>
          </div>
        </div>
      </div>

      <!-- Meter 3: Cumulative Tokens Saved & Real Cost Saved -->
      <div class="col-12 col-sm-6 col-xl">
        <div class="card accent-gold h-100 p-3 d-flex flex-column justify-content-between">
          <div>
            <div class="d-flex justify-content-between align-items-center mb-2">
              <span class="text-secondary small fw-bold text-uppercase">Total Combined Savings</span>
              <span class="badge bg-purple bg-opacity-10 text-warning border border-warning border-opacity-25">Combined</span>
            </div>
            <h2 id="totalTokensVal" class="mono fw-bold text-warning mb-1">--</h2>
            <div class="d-flex justify-content-between x-small text-secondary mb-1">
              <span>Skills: <span id="totalSkillTokensBreakdown" class="mono text-info">--</span></span>
              <span>Pruned: <span id="totalCompTokensBreakdown" class="mono" style="color:#bc8cff;">--</span></span>
            </div>
          </div>
          <div class="pt-2 border-top border-secondary-subtle">
            <div class="d-flex justify-content-between align-items-center mb-1">
              <span class="small text-secondary">Real Cost Saved:</span>
              <span id="estCostVal" class="mono fw-bold text-success fs-5">$0.0000</span>
            </div>
            <div class="d-flex justify-content-between x-small text-secondary mb-1">
              <span>Skills: <span id="skillCostBreakdown" class="mono text-light">$0.0000</span></span>
              <span>Pruned: <span id="compCostBreakdown" class="mono text-success">$0.0000</span></span>
              <span>Routed: <span id="modelRoutingCostBreakdown" class="mono text-info">$0.0000</span></span>
            </div>
            <div class="d-flex justify-content-between align-items-center gap-1">
              <small class="text-secondary x-small text-truncate">Price Simulator:</small>
              <select id="simModelSelect" class="form-select form-select-sm bg-black border-secondary text-info mono x-small py-0 px-2" style="width: auto; max-width: 160px; height: 24px;" onchange="recalcCostWithModel(this.value)">
                <option value="actual">Actual User Pickups</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <!-- Meter 4: Routing Ratio -->
      <div class="col-12 col-sm-6 col-xl">
        <div class="card h-100 p-3 d-flex flex-column justify-content-between">
          <div>
            <div class="d-flex justify-content-between align-items-center mb-2">
              <span class="text-secondary small fw-bold text-uppercase">Routing Decisions</span>
              <span id="totalReqBadge" class="badge bg-secondary">0 requests</span>
            </div>
            <div class="d-flex gap-3 my-2">
              <div>
                <small class="text-secondary d-block">Specialized Skills</small>
                <span id="statSpecialized" class="fs-4 fw-bold mono text-light">0</span>
              </div>
              <div class="border-start border-secondary ps-3">
                <small class="text-secondary d-block">General Mode (0 Skills)</small>
                <span id="statGeneral" class="fs-4 fw-bold mono text-success">0</span>
              </div>
              <div class="border-start border-secondary ps-3">
                <small class="text-secondary d-block">Errors</small>
                <span id="statErrors" class="fs-4 fw-bold mono" style="color:var(--coral);">0</span>
              </div>
            </div>
          </div>
          <div class="progress" style="height: 6px;">
            <div id="ratioSpecializedBar" class="progress-bar bg-primary" style="width: 50%"></div>
            <div id="ratioGeneralBar" class="progress-bar bg-success" style="width: 50%"></div>
          </div>
        </div>
      </div>

    </div>

    <!-- Row 1.5: Performance Trend Chart -->
    <div class="card mb-4">
      <div class="card-header d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div class="d-flex align-items-center gap-2">
          <span>📈 Performance & Efficiency Timeline</span>
          <span class="badge bg-secondary">Last 20 Runs</span>
        </div>
        <div class="d-flex flex-wrap align-items-center gap-2">
          <span class="pill-stat mono text-success"><small class="text-secondary">Fastest:</small> <span id="trendFastest">-- ms</span></span>
          <span class="pill-stat mono text-light"><small class="text-secondary">Avg Latency:</small> <span id="trendAvg">-- ms</span></span>
          <span class="pill-stat mono text-info"><small class="text-secondary">Tokens Saved:</small> <span id="trendTokens">--</span></span>
        </div>
      </div>
      <div class="card-body p-3">
        <div class="trend-chart-box">
          <div id="chartTooltip" class="trend-tooltip"></div>
          <svg id="trendSvg" viewBox="0 0 920 180" class="w-100 h-100">
            <!-- Gridlines, Bars, Lines rendered by JS -->
          </svg>
        </div>
        <div class="d-flex justify-content-between align-items-center small text-secondary mt-1 px-1">
          <div class="d-flex gap-3">
            <span class="d-flex align-items-center gap-1"><span style="width:10px;height:10px;background:#58a6ff;opacity:0.4;display:inline-block;border-radius:2px;"></span> Tokens Saved (bars)</span>
            <span class="d-flex align-items-center gap-1"><span style="width:10px;height:10px;background:#3fb950;display:inline-block;border-radius:50%;"></span> Latency (line)</span>
          </div>
          <span class="mono">Recent Requests (Oldest &rarr; Newest)</span>
        </div>
      </div>
    </div>

    <!-- Row 2: Live Prompt Tester & Skills Breakdown -->
    <div class="row g-3 mb-4">
      
      <!-- Interactive Test Bench -->
      <div class="col-12 col-lg-7">
        <div class="card h-100">
          <div class="card-header d-flex justify-content-between align-items-center">
            <span>⚡ Interactive Live Prompt Bench</span>
            <small class="text-secondary">Direct Jev System 1 Execution</small>
          </div>
          <div class="card-body">
            <p class="small text-secondary mb-2">Type any prompt to observe live latency, Noul probabilities, and skill filtration in real time:</p>
            
            <!-- Pickup Model Selector Row -->
            <div class="row g-2 mb-2 align-items-center">
              <div class="col-12 col-md-7">
                <div class="input-group input-group-sm">
                  <span class="input-group-text bg-black border-secondary text-secondary mono x-small">PICKUP MODEL</span>
                  <select id="testModelSelect" class="form-select bg-dark border-secondary text-light mono x-small" onchange="onTestModelChange(this.value)">
                    <!-- Populated dynamically with real model prices -->
                  </select>
                </div>
              </div>
              <div class="col-12 col-md-5 text-md-end">
                <span id="selectedModelRateBadge" class="badge bg-primary bg-opacity-10 text-info border border-info border-opacity-25 mono x-small">
                  Rate: $1.25 / 1M input tokens
                </span>
              </div>
            </div>

            <div class="d-flex justify-content-between align-items-center mb-2">
              <div class="form-check form-switch mb-0">
                <input class="form-check-input" type="checkbox" role="switch" id="testCompressToggle" checked>
                <label class="form-check-label small text-secondary" for="testCompressToggle">⚡ Enable Context Compressor & Token Pruning</label>
              </div>
              <span class="x-small text-secondary mono">Prunes logs, stack traces & boilerplate</span>
            </div>

            <div class="row g-2 mb-3">
              <div class="col-12">
                <input type="text" id="testPromptInput" class="form-control mono bg-dark border-secondary text-light" placeholder="e.g. continue or optimize postgresql query" value="optimize postgresql query with joins">
              </div>
              <div class="col-12 col-md-8">
                <input type="text" id="testContextInput" class="form-control mono bg-dark border-secondary text-light" placeholder="Prior context (optional)">
              </div>
              <div class="col-12 col-md-4">
                <button class="btn btn-primary fw-bold px-3 w-100" id="btnTestPrompt" onclick="runLiveTest()">
                  Meter Query
                </button>
              </div>
            </div>

            <!-- Live Result Display -->
            <div id="liveResultBox" class="p-3 rounded bg-black bg-opacity-30 border border-secondary border-opacity-50" style="display: none;">
              <div class="d-flex justify-content-between align-items-center mb-2">
                <span class="small fw-bold">Live Execution Metrics</span>
                <div class="d-flex gap-2 align-items-center flex-wrap">
                  <span id="liveEffortBadge" class="badge mono fs-6" style="display: none;">EFFORT: --</span>
                  <span id="liveCostBadge" class="badge bg-success bg-opacity-25 text-success-emphasis border border-success border-opacity-25 mono fs-6" style="display: none;">SAVED: $0.0000</span>
                  <span id="liveLatencyBadge" class="badge bg-success mono fs-6">0 ms</span>
                </div>
              </div>

              <!-- Side-by-Side Prompt Token Delta Display -->
              <div id="liveCompressorDeltaBox" class="p-2 mb-3 rounded bg-dark border border-secondary-subtle">
                <div class="d-flex justify-content-between align-items-center mb-1">
                  <span class="small fw-bold text-light">⚡ Context Compression Delta</span>
                  <span id="liveCompressorDelta" class="badge bg-purple bg-opacity-25 text-purple border border-purple border-opacity-25 mono" style="color:#bc8cff; border-color:#bc8cff40;">-0%</span>
                </div>
                <div class="row g-2">
                  <div class="col-6">
                    <div class="p-2 rounded bg-black bg-opacity-50">
                      <small class="text-secondary d-block x-small">Raw Input</small>
                      <span id="liveRawTokens" class="mono fw-bold text-light">0 tokens</span>
                    </div>
                  </div>
                  <div class="col-6">
                    <div class="p-2 rounded bg-black bg-opacity-50">
                      <small class="text-secondary d-block x-small">Pruned Input</small>
                      <span id="liveCompressedTokens" class="mono fw-bold text-success">0 tokens</span>
                    </div>
                  </div>
                </div>
                <div id="liveCompressedTextPreview" class="mt-2 text-secondary x-small mono text-truncate" style="display: none;"></div>
              </div>

              <div class="row g-2 mb-2">
                <div class="col-sm-6">
                  <small class="text-secondary d-block">Matched Skills:</small>
                  <div id="liveSkillsList" class="d-flex flex-wrap gap-1 mt-1"></div>
                </div>
                <div class="col-sm-6">
                  <small class="text-secondary d-block">Token Savings:</small>
                  <span id="liveSavingsVal" class="mono fw-bold text-info">--</span>
                </div>
              </div>

              <!-- Top Probabilities breakdown -->
              <div class="mt-3">
                <small class="text-secondary fw-bold d-block mb-1">Top Skill Probabilities:</small>
                <div id="liveProbList" class="d-flex flex-column gap-2"></div>
              </div>
            </div>

          </div>
        </div>
      </div>

      <!-- Skill Trigger Distribution -->
      <div class="col-12 col-lg-5">
        <div class="card h-100">
          <div class="card-header d-flex justify-content-between align-items-center">
            <span>📊 Top Triggered Skills</span>
            <span id="availSkillsCount" class="badge bg-secondary">54 Available</span>
          </div>
          <div class="card-body">
            <div id="skillDistList" class="d-flex flex-column gap-3">
              <div class="text-secondary small text-center py-4">Loading stats...</div>
            </div>
          </div>
        </div>
      </div>

    </div>

    <!-- Row 3: Telemetry Log Table -->
    <div class="card mb-4">
      <div class="card-header d-flex flex-wrap justify-content-between align-items-center gap-2">
        <span>📜 Real-Time Audit & Telemetry Log</span>
        <div class="d-flex flex-wrap gap-2 align-items-center">
          <input type="text" id="auditSearchInput" class="form-control form-control-sm mono" placeholder="Search logs..." style="width: 170px;" oninput="renderAuditTable()">
          <select id="auditStatusFilter" class="form-select form-select-sm mono" style="width: 130px;" onchange="renderAuditTable()">
            <option value="all">All Status</option>
            <option value="specialized">Specialized</option>
            <option value="general_mode">General</option>
            <option value="error">Error</option>
          </select>
          <a class="btn btn-sm btn-outline-info" href="/api/export?format=csv" download="agy-smart-telemetry.csv">CSV</a>
          <a class="btn btn-sm btn-outline-secondary" href="/api/export?format=json" download="agy-smart-telemetry.json">JSON</a>
          <button class="btn btn-sm btn-outline-danger" onclick="clearTelemetry()">Clear Logs</button>
        </div>
      </div>
      <div class="table-responsive">
        <table class="table table-hover mb-0 align-middle">
          <thead>
            <tr class="text-secondary small text-uppercase">
              <th style="width: 105px;">Time</th>
              <th style="width: 140px;">Model</th>
              <th>Prompt</th>
              <th style="width: 85px;" class="text-center">Effort</th>
              <th style="width: 220px;">Matched Skills</th>
              <th style="width: 90px;" class="text-end">Latency</th>
              <th style="width: 110px;" class="text-end">Tokens Saved</th>
              <th style="width: 110px;" class="text-end">Cost Saved</th>
            </tr>
          </thead>
          <tbody id="telemetryTableBody">
            <tr><td colspan="8" class="text-center text-secondary py-3">Loading telemetry...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Row 4: Skills Catalog & Matrix -->
    <div class="card mb-4" id="skillsCatalogSection">
      <div class="card-header d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div class="d-flex align-items-center gap-2">
          <span>🧩 Installed Skills Catalog & Routing Matrix</span>
          <span id="catalogCountBadge" class="badge bg-primary bg-opacity-25 text-primary-emphasis border border-info border-opacity-25">54 Skills</span>
        </div>
        <div class="d-flex gap-2 align-items-center flex-wrap">
          <button type="button" class="btn btn-sm btn-outline-warning fw-bold d-flex align-items-center gap-1" id="btnAutoCalibrate" onclick="autoCalibrateAll()" title="Auto-calibrate all skill sensitivity multipliers from empirical telemetry">
            ⚡ Auto-Calibrate All
          </button>
          <div class="btn-group btn-group-sm" role="group">
            <button type="button" class="btn btn-outline-secondary active" id="btnFilterAll" onclick="setCatalogFilter('all')">All</button>
            <button type="button" class="btn btn-outline-secondary" id="btnFilterTriggered" onclick="setCatalogFilter('triggered')">Triggered</button>
            <button type="button" class="btn btn-outline-secondary" id="btnFilterDormant" onclick="setCatalogFilter('dormant')">Dormant</button>
          </div>
          <input type="text" id="catalogSearchInput" class="form-control form-control-sm bg-dark border-secondary text-light mono" placeholder="Search skills..." style="width: 220px;" oninput="renderSkillsCatalog()">
        </div>
      </div>
      <div class="card-body p-3">
        <div id="skillsCatalogGrid" class="row g-3">
          <div class="text-secondary small text-center py-4">Loading catalog...</div>
        </div>
      </div>
    </div>

  </div>

  <!-- Compact Floating Desktop / PiP Overlay (<320px) -->
  <div id="pipWidget" class="pip-overlay card shadow-lg border-secondary-subtle">
    <div class="card-header d-flex justify-content-between align-items-center py-2 px-3 bg-dark border-secondary-subtle">
      <div class="d-flex align-items-center gap-2">
        <span class="pulse-dot"></span>
        <span class="fw-bold fs-6 text-light mono">agy-smart</span>
        <span id="pipSseStatus" class="badge bg-success bg-opacity-25 text-success-emphasis mono x-small">LIVE</span>
      </div>
      <button type="button" id="btnPipExpand" class="btn btn-sm btn-outline-secondary py-0 px-2 x-small mono" onclick="togglePipMode()" title="Switch to Full Dashboard">
        ⤢ Expand
      </button>
    </div>
    <div class="card-body p-3">
      <!-- Active Model -->
      <div class="mb-2">
        <div class="text-secondary text-uppercase fw-bold x-small mb-1">Active Model</div>
        <div class="d-flex justify-content-between align-items-center">
          <span id="pipActiveModel" class="fw-bold text-info mono small text-truncate" style="max-width: 190px;">Detecting...</span>
          <span id="pipModelRate" class="badge bg-secondary bg-opacity-25 text-light mono x-small">$0.15/1M</span>
        </div>
      </div>
      <!-- System One Effort -->
      <div class="mb-2">
        <div class="text-secondary text-uppercase fw-bold x-small mb-1">System 1 Effort</div>
        <div class="d-flex justify-content-between align-items-center">
          <span id="pipEffortBadge" class="badge bg-success mono small">🎯 LOW</span>
          <span id="pipEffortConfidence" class="text-secondary mono x-small">conf 82%</span>
        </div>
      </div>
      <!-- Cumulative Cost Saved -->
      <div class="p-2 rounded bg-black bg-opacity-25 border border-secondary-subtle mt-2">
        <div class="d-flex justify-content-between align-items-center">
          <span class="text-secondary text-uppercase fw-bold x-small">Cost Saved</span>
          <span id="pipCostSaved" class="fw-bold text-success mono fs-6">$0.0000</span>
        </div>
        <div class="d-flex justify-content-between align-items-center mt-1">
          <span class="text-secondary x-small">Tokens Saved</span>
          <span id="pipTokensSaved" class="text-info mono x-small">0 tok</span>
        </div>
        <div class="d-flex justify-content-between align-items-center mt-1 pt-1 border-top border-secondary-subtle">
          <span class="text-secondary x-small" style="font-size: 0.68rem;">⚡ Prompt Pruned</span>
          <span id="pipCompressorSaved" class="mono text-warning x-small" style="font-size: 0.68rem;">+0 tok (0%)</span>
        </div>
      </div>
    </div>
  </div>

  <script>
    let cachedSkills = [];
    let cachedMetrics = {};
    let cachedModels = [];
    let catalogFilter = 'all';

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    async function fetchMetrics() {
      try {
        const res = await fetch('/api/metrics');
        const data = await res.json();
        cachedMetrics = data;
        cachedSkills = data.skills || [];
        cachedModels = data.models || [];
        populateModelSelects(cachedModels);
        updateDashboard(data);
        renderTrendChart(data.trendLogs || []);
        syncConfigForm(data.config);
        renderSkillsCatalog();
      } catch (err) {
        console.error('Failed to load metrics:', err);
      }
    }

    function populateModelSelects(models) {
      if (!models || models.length === 0) return;
      const testSelect = document.getElementById('testModelSelect');
      const simSelect = document.getElementById('simModelSelect');

      if (testSelect && testSelect.options.length <= 1) {
        const currVal = testSelect.value;
        testSelect.innerHTML = models.map(m => {
          return '<option value="' + m.id + '">' + m.name + ' ($' + m.inputPerM.toFixed(2) + ' / 1M tokens)</option>';
        }).join('');
        const defaultModelId = (cachedMetrics.discoveredActiveModel && cachedMetrics.discoveredActiveModel.id) || 'gemini-3-8-flash';
        if (currVal && models.some(m => m.id === currVal)) {
          testSelect.value = currVal;
        } else {
          testSelect.value = defaultModelId;
        }
        onTestModelChange(testSelect.value);
      }

      if (simSelect && simSelect.options.length <= 1) {
        const currSim = simSelect.value;
        let simHtml = '<option value="actual">Actual User Pickups</option>';
        simHtml += models.map(m => {
          return '<option value="' + m.id + '">' + m.name + ' ($' + m.inputPerM.toFixed(2) + '/M)</option>';
        }).join('');
        simSelect.innerHTML = simHtml;
        if (currSim) simSelect.value = currSim;
      }
    }

    let userSelectedModelManually = false;

    function onTestModelChange(val) {
      userSelectedModelManually = true;
      const m = cachedModels.find(x => x.id === val);
      const badge = document.getElementById('selectedModelRateBadge');
      if (badge && m) {
        badge.textContent = 'Rate: $' + m.inputPerM.toFixed(2) + ' / 1M input tokens (' + m.provider + ')';
      }
    }

    function recalcCostWithModel(val) {
      const costEl = document.getElementById('estCostVal');
      if (!costEl) return;
      if (val === 'actual') {
        costEl.textContent = '$' + (cachedMetrics.combinedCostSavedUsd || cachedMetrics.estimatedCostSavedUsd || '0.0000');
        return;
      }
      const m = cachedModels.find(x => x.id === val);
      if (!m) return;
      const totalTokens = cachedMetrics.combinedTokensSaved !== undefined ? cachedMetrics.combinedTokensSaved : (cachedMetrics.totalTokensSaved || 0);
      const simCost = (totalTokens / 1000000) * m.inputPerM;
      costEl.textContent = '$' + simCost.toFixed(4);
    }

    function syncConfigForm(cfg) {
      if (!cfg) return;
      if (document.getElementById('cfgThreshold')) {
        document.getElementById('cfgThreshold').value = cfg.threshold;
        document.getElementById('cfgThresholdVal').textContent = Number(cfg.threshold).toFixed(2);
      }
      if (document.getElementById('cfgMaxSkills')) {
        document.getElementById('cfgMaxSkills').value = cfg.maxSkills;
      }
      if (document.getElementById('cfgTimeoutMs')) {
        document.getElementById('cfgTimeoutMs').value = cfg.timeoutMs;
      }
      if (document.getElementById('cfgCompressThreshold') && cfg.compressThreshold !== undefined) {
        document.getElementById('cfgCompressThreshold').value = cfg.compressThreshold;
      }
      if (document.getElementById('cfgVerbose')) {
        document.getElementById('cfgVerbose').checked = Boolean(cfg.verbose);
      }
      if (document.getElementById('cfgAutoCompress')) {
        document.getElementById('cfgAutoCompress').checked = cfg.autoCompress !== false;
      }
      if (document.getElementById('cfgAutoModel')) {
        document.getElementById('cfgAutoModel').checked = Boolean(cfg.autoModel);
      }
      if (document.getElementById('cfgCacheTtlMs') && cfg.cacheTtlMs !== undefined) {
        document.getElementById('cfgCacheTtlMs').value = cfg.cacheTtlMs;
      }
      if (document.getElementById('cfgProfile') && cfg.profile) {
        document.getElementById('cfgProfile').value = cfg.profile;
      }
    }

    function applyPreset(threshold, maxSkills, timeoutMs) {
      document.getElementById('cfgThreshold').value = threshold;
      document.getElementById('cfgThresholdVal').textContent = Number(threshold).toFixed(2);
      document.getElementById('cfgMaxSkills').value = maxSkills;
      document.getElementById('cfgTimeoutMs').value = timeoutMs;
    }

    async function saveDashboardConfig() {
      const btn = document.getElementById('btnSaveConfig');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span> Saving...';
      const alertBox = document.getElementById('cfgAlertBox');
      alertBox.style.display = 'none';

      try {
        const payload = {
          threshold: parseFloat(document.getElementById('cfgThreshold').value),
          maxSkills: parseInt(document.getElementById('cfgMaxSkills').value, 10),
          timeoutMs: parseInt(document.getElementById('cfgTimeoutMs').value, 10),
          compressThreshold: parseInt(document.getElementById('cfgCompressThreshold')?.value || 200, 10),
          verbose: document.getElementById('cfgVerbose').checked,
          autoCompress: Boolean(document.getElementById('cfgAutoCompress')?.checked),
          autoModel: Boolean(document.getElementById('cfgAutoModel')?.checked),
          cacheTtlMs: parseInt(document.getElementById('cfgCacheTtlMs')?.value || 0, 10),
          profile: document.getElementById('cfgProfile')?.value || 'default'
        };
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
          alertBox.className = 'alert alert-success py-2 px-3 small mt-3';
          alertBox.textContent = 'Configuration saved and active for subsequent runs!';
          alertBox.style.display = 'block';
          fetchMetrics();
        } else {
          throw new Error(data.error || 'Failed to save');
        }
      } catch (err) {
        alertBox.className = 'alert alert-danger py-2 px-3 small mt-3';
        alertBox.textContent = 'Error: ' + err.message;
        alertBox.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.innerHTML = 'Save Changes';
      }
    }

    function renderTrendChart(trendLogs) {
      const svg = document.getElementById('trendSvg');
      const tooltip = document.getElementById('chartTooltip');
      if (!trendLogs || trendLogs.length === 0) {
        svg.innerHTML = '<text x="460" y="90" text-anchor="middle" fill="#6e7681" font-size="14">No trend samples recorded yet.</text>';
        return;
      }

      // Compute stats
      const latencies = trendLogs.map(l => l.latencyMs || 0);
      const fastest = Math.min(...latencies);
      const avg = Math.round(latencies.reduce((a,b) => a+b, 0) / latencies.length);
      const totalTokens = trendLogs.reduce((a,b) => a + (b.tokensSaved || 0), 0);
      document.getElementById('trendFastest').textContent = fastest + ' ms';
      document.getElementById('trendAvg').textContent = avg + ' ms';
      document.getElementById('trendTokens').textContent = '+' + totalTokens.toLocaleString();

      const W = 920;
      const H = 180;
      const padL = 50;
      const padR = 40;
      const padT = 20;
      const padB = 30;
      const chartW = W - padL - padR;
      const chartH = H - padT - padB;

      const maxLat = Math.max(1200, ...latencies, 2000);
      const maxTok = Math.max(100, ...trendLogs.map(l => l.tokensSaved || 0));
      const count = trendLogs.length;
      const stepX = count > 1 ? chartW / (count - 1) : chartW / 2;

      let svgHtml = '';

      // Horizontal Grid lines & Y-axis labels
      const yTicks = [0.25, 0.5, 0.75, 1];
      yTicks.forEach(t => {
        const y = padT + chartH * (1 - t);
        const latVal = Math.round(maxLat * t);
        svgHtml += \`<line x1="\${padL}" y1="\${y}" x2="\${W - padR}" y2="\${y}" stroke="#D6EAE8" stroke-dasharray="3 3"/>\`;
        svgHtml += \`<text x="\${padL - 8}" y="\${y + 4}" fill="#527977" font-size="10" text-anchor="end" class="mono">\${latVal}ms</text>\`;
      });

      // Bottom baseline
      svgHtml += \`<line x1="\${padL}" y1="\${H - padB}" x2="\${W - padR}" y2="\${H - padB}" stroke="#2BA8A2" stroke-width="1.5"/>\`;

      // Token Saved Bars (Teal)
      trendLogs.forEach((l, i) => {
        const x = count === 1 ? padL + chartW / 2 : padL + i * stepX;
        const barW = Math.max(8, Math.min(24, (chartW / count) * 0.45));
        const tokH = Math.min(chartH, ((l.tokensSaved || 0) / maxTok) * chartH);
        const y = (H - padB) - tokH;
        svgHtml += \`
          <rect x="\${x - barW/2}" y="\${y}" width="\${barW}" height="\${tokH}" fill="#2BA8A2" opacity="0.32" rx="4"
                data-idx="\${i}" class="chart-hover-target"/>
        \`;
      });

      // Latency Line points & path
      const points = trendLogs.map((l, i) => {
        const x = count === 1 ? padL + chartW / 2 : padL + i * stepX;
        const frac = Math.min((l.latencyMs || 0) / maxLat, 1);
        const y = (H - padB) - frac * chartH;
        return { x, y, log: l, i };
      });

      if (points.length > 1) {
        const pathData = points.map((p, idx) => (idx === 0 ? \`M \${p.x} \${p.y}\` : \`L \${p.x} \${p.y}\`)).join(' ');
        svgHtml += \`<path d="\${pathData}" fill="none" stroke="#EF6C4A" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>\`;
      }

      // Latency node dots
      points.forEach(p => {
        const color = p.log.latencyMs < 800 ? '#27AE60' : (p.log.latencyMs < 1400 ? '#FFD23F' : '#EF6C4A');
        svgHtml += \`
          <circle cx="\${p.x}" cy="\${p.y}" r="4.5" fill="\${color}" stroke="#1E3A38" stroke-width="1.8"
                  data-idx="\${p.i}" class="chart-hover-target" style="cursor:pointer;"/>
        \`;
      });

      svg.innerHTML = svgHtml;

      // Tooltip hover interactions
      const box = document.querySelector('.trend-chart-box');
      svg.querySelectorAll('.chart-hover-target').forEach(el => {
        el.addEventListener('mouseenter', (e) => {
          const idx = parseInt(el.getAttribute('data-idx'), 10);
          const log = trendLogs[idx];
          if (!log) return;
          const skillsList = log.matchedSkills && log.matchedSkills.length > 0 
            ? log.matchedSkills.join(', ') 
            : 'General Mode (0 skills)';
          tooltip.innerHTML = \`
            <div class="fw-bold mb-1 text-light text-truncate">\${escapeHtml(log.prompt || 'Untitled')}</div>
            <div class="d-flex justify-content-between mb-1 mono">
              <span class="text-secondary">Latency:</span>
              <span class="\${log.latencyMs < 800 ? 'text-success' : 'text-warning'} fw-bold">\${log.latencyMs}ms</span>
            </div>
            <div class="d-flex justify-content-between mb-1 mono">
              <span class="text-secondary">Tokens Saved:</span>
              <span class="text-info fw-bold">+\${(log.tokensSaved || 0).toLocaleString()}</span>
            </div>
            <div class="text-secondary x-small mt-1 text-truncate">
              <span class="text-light">Skills:</span> \${escapeHtml(skillsList)}
            </div>
          \`;
          tooltip.style.display = 'block';
        });

        el.addEventListener('mousemove', (e) => {
          const rect = box.getBoundingClientRect();
          let x = e.clientX - rect.left + 12;
          let y = e.clientY - rect.top - 20;
          if (x + 280 > rect.width) x = e.clientX - rect.left - 290;
          if (y < 0) y = 10;
          tooltip.style.left = x + 'px';
          tooltip.style.top = y + 'px';
        });

        el.addEventListener('mouseleave', () => {
          tooltip.style.display = 'none';
        });
      });
    }

    function setCatalogFilter(filter) {
      catalogFilter = filter;
      document.getElementById('btnFilterAll').className = 'btn btn-outline-secondary ' + (filter === 'all' ? 'active' : '');
      document.getElementById('btnFilterTriggered').className = 'btn btn-outline-secondary ' + (filter === 'triggered' ? 'active' : '');
      document.getElementById('btnFilterDormant').className = 'btn btn-outline-secondary ' + (filter === 'dormant' ? 'active' : '');
      renderSkillsCatalog();
    }

    function renderSkillsCatalog() {
      const grid = document.getElementById('skillsCatalogGrid');
      const search = (document.getElementById('catalogSearchInput')?.value || '').toLowerCase().trim();
      let list = cachedSkills.slice();

      if (catalogFilter === 'triggered') {
        list = list.filter(s => (s.hits || 0) > 0);
      } else if (catalogFilter === 'dormant') {
        list = list.filter(s => (s.hits || 0) === 0);
      }

      if (search) {
        list = list.filter(s => 
          s.name.toLowerCase().includes(search) || 
          (s.description && s.description.toLowerCase().includes(search))
        );
      }

      // Sort by hits descending, then alphabetically
      list.sort((a,b) => (b.hits || 0) - (a.hits || 0) || a.name.localeCompare(b.name));

      const totalRequests = cachedMetrics.totalRequests || 1;
      const countBadge = document.getElementById('catalogCountBadge');
      if (countBadge) countBadge.textContent = list.length + ' Skills shown';

      if (list.length === 0) {
        grid.innerHTML = '<div class="text-secondary small text-center py-4">No matching skills found.</div>';
        return;
      }

      const samplePrompts = {
        'postgresql-optimization': 'optimize my slow postgresql query with joins',
        'react-nextjs-development': 'build a react nextjs 14 dashboard component',
        'react-best-practices': 'refactor react component for optimal re-renders',
        'docker-expert': 'write a hardened multi-stage Dockerfile',
        'kubernetes-deployment': 'deploy helm chart with ingress on k8s',
        'landing-page-generator': 'generate responsive SaaS landing page in React',
        'typesafe-ai': 'implement typesafe ai system 1 judgment classifier',
        'git-workflow-and-versioning': 'resolve git merge conflict cleanly',
        'github': 'create a github pull request using gh cli',
        'security-audit': 'run penetration test and security vulnerability scan',
        'pitch-psychologist': 'review our pitch deck psychology and user framing',
        'business-analyst': 'build executive KPI dashboard framework',
        'observability-engineer': 'configure prometheus grafana alerts and logs',
        'plan-writing': 'break down complex full-stack feature architecture plan'
      };

      grid.innerHTML = list.map(s => {
        const hits = s.hits || 0;
        const rate = totalRequests > 0 ? Math.round((hits / totalRequests) * 100) : 0;
        const sample = samplePrompts[s.name] || \`How do I use \${s.name} effectively?\`;
        const isTriggered = hits > 0;
        const weights = (cachedMetrics.config && cachedMetrics.config.skillWeights) || {};
        const currentWeight = typeof weights[s.name] === 'number' ? weights[s.name] : 1.0;
        const weightBadgeClass = currentWeight > 1.0 ? 'bg-primary' : currentWeight < 1.0 ? 'bg-warning text-dark' : 'bg-secondary';

        const calibDeltas = (cachedMetrics.calibration && (cachedMetrics.calibration.deltas || cachedMetrics.calibration.recommendations)) || {};
        const rec = calibDeltas[s.name];
        const safeName = escapeHtml(s.name);
        const safeDesc = escapeHtml(s.description || '');
        const safeSample = escapeHtml(sample);
        const safeDir = escapeHtml(s.dirPath ? s.dirPath.split(/[\\\\/]/).slice(-2).join('/') : '');
        let calibBadgeHtml = '';
        if (rec) {
          const safeReason = escapeHtml(rec.reason || '');
          if (rec.delta > 0) {
            calibBadgeHtml = \`
              <div class="d-flex justify-content-between align-items-center mt-2 pt-1 border-top border-secondary-subtle">
                <span class="badge bg-success bg-opacity-25 text-success-emphasis border border-success border-opacity-25 mono x-small" title="\${safeReason}">
                  +\${rec.delta.toFixed(1)}x rec (\${rec.recommended.toFixed(1)}x)
                </span>
                <button type="button" class="btn btn-sm btn-outline-info px-1 py-0 x-small mono fw-bold" data-skill="\${safeName}" onclick="applySingleCalibration(this.dataset.skill, \${rec.recommended})">
                  Apply
                </button>
              </div>\`;
          } else if (rec.delta < 0) {
            calibBadgeHtml = \`
              <div class="d-flex justify-content-between align-items-center mt-2 pt-1 border-top border-secondary-subtle">
                <span class="badge bg-warning bg-opacity-25 text-warning-emphasis border border-warning border-opacity-25 mono x-small" title="\${safeReason}">
                  \${rec.delta.toFixed(1)}x rec (\${rec.recommended.toFixed(1)}x)
                </span>
                <button type="button" class="btn btn-sm btn-outline-info px-1 py-0 x-small mono fw-bold" data-skill="\${safeName}" onclick="applySingleCalibration(this.dataset.skill, \${rec.recommended})">
                  Apply
                </button>
              </div>\`;
          } else {
            calibBadgeHtml = \`
              <div class="d-flex justify-content-between align-items-center mt-2 pt-1 border-top border-secondary-subtle">
                <span class="badge bg-secondary bg-opacity-25 text-secondary mono x-small" title="\${safeReason}">
                  Optimal ✓
                </span>
              </div>\`;
          }
        }

        return \`
          <div class="col-12 col-md-6 col-xl-4">
            <div class="skill-card p-3 h-100 d-flex flex-column justify-content-between">
              <div>
                <div class="d-flex justify-content-between align-items-start mb-2">
                  <span class="mono fw-bold text-info fs-6">\${safeName}</span>
                  <span class="badge \${isTriggered ? 'bg-success bg-opacity-25 text-success-emphasis border border-success border-opacity-25' : 'bg-secondary bg-opacity-25 text-secondary'} mono">
                    \${hits} hits (\${rate}%)
                  </span>
                </div>
                <p class="small text-secondary mb-2" style="display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;" title="\${safeDesc}">
                  \${safeDesc}
                </p>
                <div class="my-2 p-2 rounded bg-black bg-opacity-25 border border-secondary-subtle">
                  <div class="d-flex justify-content-between align-items-center mb-1">
                    <span class="x-small text-secondary text-uppercase fw-bold">Sensitivity Multiplier</span>
                    <span id="weightBadge_\${safeName}" class="badge \${weightBadgeClass} mono x-small">
                      \${currentWeight.toFixed(1)}x
                    </span>
                  </div>
                  <input type="range" class="form-range" min="0.1" max="2.0" step="0.1" value="\${currentWeight}"
                    data-skill="\${safeName}"
                    oninput="onSkillWeightInput(this.dataset.skill, this.value)"
                    onchange="updateSkillWeight(this.dataset.skill, this.value)">
                  \${calibBadgeHtml}
                </div>
              </div>
              <div class="pt-2 border-top border-secondary-subtle d-flex justify-content-between align-items-center">
                <span class="x-small text-secondary mono text-truncate" style="max-width: 140px;">
                  \${safeDir}
                </span>
                <button class="btn btn-sm btn-outline-primary px-2 py-1 x-small fw-bold" data-prompt="\${safeSample}" onclick="testSkill(this.dataset.prompt)">
                  ⚡ Test Prompt
                </button>
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }

    function onSkillWeightInput(name, val) {
      const badge = document.getElementById('weightBadge_' + name);
      const n = parseFloat(val);
      if (badge) {
        badge.textContent = n.toFixed(1) + 'x';
        badge.className = 'badge mono x-small ' + (n > 1.0 ? 'bg-primary' : n < 1.0 ? 'bg-warning text-dark' : 'bg-secondary');
      }
    }

    async function updateSkillWeight(name, val) {
      const n = parseFloat(val);
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ skillWeights: { [name]: n } })
        });
        const data = await res.json();
        if (data.success && data.config) {
          if (!cachedMetrics.config) cachedMetrics.config = {};
          cachedMetrics.config.skillWeights = data.config.skillWeights;
        }
      } catch (err) {
        console.error('Failed to update skill weight:', err);
      }
    }

    function testSkill(promptText) {
      const input = document.getElementById('testPromptInput');
      input.value = promptText;
      window.scrollTo({ top: input.offsetTop - 120, behavior: 'smooth' });
      runLiveTest();
    }

    function updateDashboard(data) {
      // 0. Discovered Active Model Badge
      if (data.discoveredActiveModel) {
        const nameEl = document.getElementById('discoveredModelName');
        if (nameEl) nameEl.textContent = data.discoveredActiveModel.name || 'Gemini 3.8 Flash (current)';

        // Auto-sync test bench model selector if user hasn't manually overridden it
        const testSelect = document.getElementById('testModelSelect');
        if (testSelect && !userSelectedModelManually && data.discoveredActiveModel.id) {
          testSelect.value = data.discoveredActiveModel.id;
          const badge = document.getElementById('selectedModelRateBadge');
          if (badge) {
            badge.textContent = 'Rate: $' + data.discoveredActiveModel.inputPerM.toFixed(2) + ' / 1M input tokens (' + data.discoveredActiveModel.provider + ')';
          }
        }
      }

      // 1. Latency Meter
      const lat = data.avgLatencyMs || 0;
      document.getElementById('meterLatencyVal').textContent = lat;
      const latFraction = Math.min(lat / 2000, 1);
      const latDash = latFraction * 125.6;
      const gaugeLat = document.getElementById('gaugeLatency');
      gaugeLat.setAttribute('stroke-dasharray', \`\${latDash} 251.2\`);
      if (lat < 800) gaugeLat.setAttribute('stroke', '#27AE60');
      else if (lat < 1400) gaugeLat.setAttribute('stroke', '#FFD23F');
      else gaugeLat.setAttribute('stroke', '#EF6C4A');

      // 2. Token Efficiency Meter
      const pct = data.avgTokenSavingsPct || 0;
      document.getElementById('meterTokenPct').textContent = pct;
      const tokenDash = (pct / 100) * 125.6;
      document.getElementById('gaugeTokens').setAttribute('stroke-dasharray', \`\${tokenDash} 251.2\`);

      // 2.5 Context Compressor Meter
      const compPct = data.avgCompressionRatio || 0;
      const compPctEl = document.getElementById('meterCompressorPct');
      if (compPctEl) compPctEl.textContent = compPct;
      const compDash = (compPct / 100) * 125.6;
      const gaugeComp = document.getElementById('gaugeCompressor');
      if (gaugeComp) gaugeComp.setAttribute('stroke-dasharray', \`\${compDash} 251.2\`);
      const compTokEl = document.getElementById('meterCompressorTokens');
      if (compTokEl) compTokEl.textContent = (data.totalCompressionTokensSaved || 0).toLocaleString();
      const compCostEl = document.getElementById('meterCompressorCost');
      if (compCostEl) compCostEl.textContent = '$' + (data.compressionCostSavedUsd || '0.0000');

      // 3. Totals
      const combinedTokens = data.combinedTokensSaved !== undefined ? data.combinedTokensSaved : (data.totalTokensSaved || 0);
      document.getElementById('totalTokensVal').textContent = combinedTokens.toLocaleString();
      const skillTokEl = document.getElementById('totalSkillTokensBreakdown');
      if (skillTokEl) skillTokEl.textContent = (data.totalSkillTokensSaved !== undefined ? data.totalSkillTokensSaved : (data.totalTokensSaved || 0)).toLocaleString();
      const compTokBreakdownEl = document.getElementById('totalCompTokensBreakdown');
      if (compTokBreakdownEl) compTokBreakdownEl.textContent = (data.totalCompressionTokensSaved || 0).toLocaleString();
      const skillCostEl = document.getElementById('skillCostBreakdown');
      if (skillCostEl) skillCostEl.textContent = '$' + (data.skillCostSavedUsd || data.estimatedCostSavedUsd || '0.0000');
      const compCostBreakdownEl = document.getElementById('compCostBreakdown');
      if (compCostBreakdownEl) compCostBreakdownEl.textContent = '$' + (data.compressionCostSavedUsd || '0.0000');
      const modelRoutingEl = document.getElementById('modelRoutingCostBreakdown');
      if (modelRoutingEl) modelRoutingEl.textContent = '$' + (data.modelRoutingCostSavedUsd || '0.0000');
      const statErrorsEl = document.getElementById('statErrors');
      if (statErrorsEl) statErrorsEl.textContent = data.errorCount || 0;
      const currentSim = document.getElementById('simModelSelect')?.value || 'actual';
      recalcCostWithModel(currentSim);

      // 4. Counts
      document.getElementById('totalReqBadge').textContent = (data.totalRequests || 0) + ' requests';
      document.getElementById('statSpecialized').textContent = data.specializedCount || 0;
      document.getElementById('statGeneral').textContent = data.generalModeCount || 0;
      if (data.availableSkillsCount) {
        document.getElementById('availSkillsCount').textContent = data.availableSkillsCount + ' Total Skills';
      }

      const totalReq = (data.specializedCount || 0) + (data.generalModeCount || 0);
      if (totalReq > 0) {
        const specPct = Math.round((data.specializedCount / totalReq) * 100);
        document.getElementById('ratioSpecializedBar').style.width = specPct + '%';
        document.getElementById('ratioGeneralBar').style.width = (100 - specPct) + '%';
      }

      // 5. Skill Distribution List
      const distContainer = document.getElementById('skillDistList');
      const stats = data.skillStats || {};
      const sortedSkills = Object.entries(stats).sort((a,b) => b[1] - a[1]);
      if (sortedSkills.length === 0) {
        distContainer.innerHTML = '<div class="text-secondary small text-center py-4">No skills triggered yet.</div>';
      } else {
        const maxHits = sortedSkills[0][1] || 1;
        distContainer.innerHTML = sortedSkills.slice(0, 6).map(([name, count]) => {
          const w = Math.round((count / maxHits) * 100);
          return \`
            <div>
              <div class="d-flex justify-content-between small mb-1">
                <span class="mono fw-bold text-light">\${escapeHtml(name)}</span>
                <span class="text-secondary mono">\${count} hits</span>
              </div>
              <div class="prob-bar">
                <div class="prob-fill" style="width: \${w}%;"></div>
              </div>
            </div>
          \`;
        }).join('');
      }

      // 6. Recent Logs Table (with search & status filter)
      renderAuditTable(data.recentLogs || []);
      updatePipWidgetMetrics();
    }

    function renderAuditTable(logsArg) {
      const tbody = document.getElementById('telemetryTableBody');
      if (!tbody) return;
      const source = Array.isArray(logsArg) ? logsArg : (cachedMetrics.recentLogs || []);
      const q = (document.getElementById('auditSearchInput')?.value || '').toLowerCase().trim();
      const statusFilter = document.getElementById('auditStatusFilter')?.value || 'all';
      const logs = source.filter(l => {
        if (statusFilter !== 'all' && (l.status || '') !== statusFilter) return false;
        if (q) {
          const hay = ((l.prompt || '') + ' ' + (l.modelName || l.model || '') + ' ' + (l.matchedSkills || []).join(' ')).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (logs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" class="text-center text-secondary py-3">No matching telemetry logs.</td></tr>';
      } else {
        tbody.innerHTML = logs.map(l => {
          const d = new Date(l.timestamp);
          const timeStr = d.toLocaleTimeString();
          let skillsHtml = '';
          if (l.status === 'error' || l.isError) {
            skillsHtml = '<span class="badge bg-danger bg-opacity-25 text-danger-emphasis border border-danger border-opacity-25">Error</span>';
          } else if (l.matchedSkills && l.matchedSkills.length > 0) {
            skillsHtml = l.matchedSkills.map(s => \`<span class="badge badge-skill me-1 mb-1">\${escapeHtml(s)}</span>\`).join('');
          } else {
            skillsHtml = '<span class="badge badge-general">General (0 skills)</span>';
          }
          const eff = (l.effort || 'medium').toLowerCase();
          const effBadgeClass = eff === 'low'
            ? 'bg-success bg-opacity-25 text-success-emphasis border border-success border-opacity-25'
            : eff === 'high'
            ? 'bg-danger bg-opacity-25 text-danger-emphasis border border-danger border-opacity-25'
            : 'bg-warning bg-opacity-25 text-warning-emphasis border border-warning border-opacity-25';

          const mKey = (l.model || 'unknown').toLowerCase();
          let badgeColor = 'bg-secondary bg-opacity-25 text-light';
          if (mKey.includes('claude') || mKey.includes('sonnet') || mKey.includes('opus')) {
            badgeColor = 'bg-primary bg-opacity-25 text-info border border-info border-opacity-25';
          } else if (mKey.includes('gemini') || mKey.includes('flash') || mKey.includes('pro')) {
            badgeColor = 'bg-info bg-opacity-25 text-primary border border-primary border-opacity-25';
          } else if (mKey.includes('gpt') || mKey.includes('oss')) {
            badgeColor = 'bg-success bg-opacity-25 text-success-emphasis border border-success border-opacity-25';
          }

          const modelName = l.modelName || l.model || 'Unknown model';
          const safeModelName = escapeHtml(modelName);
          const safePrompt = escapeHtml(l.prompt || '');
          const costDisplay = l.combinedCostSavedUsd ? '+$' + l.combinedCostSavedUsd : (l.costSavedUsd ? '+$' + l.costSavedUsd : '+$0.0000');
          const tokSavedTotal = l.combinedTokensSaved !== undefined ? l.combinedTokensSaved : (l.tokensSaved || 0);
          const compBadge = (l.compressionTokensSaved && l.compressionTokensSaved > 0)
            ? \`<span class="badge bg-purple bg-opacity-25 text-purple border border-purple border-opacity-25 me-1 mb-1" style="color:#bc8cff;" title="Pruned \${l.compressionTokensSaved} tokens">⚡ -\${l.compressionRatio}%</span>\`
            : '';

          return \`
            <tr>
              <td class="mono small text-secondary">\${timeStr}</td>
              <td><span class="badge \${badgeColor} mono x-small text-truncate" style="max-width: 135px;" title="\${safeModelName}">\${safeModelName}</span></td>
              <td class="text-truncate" style="max-width: 260px;" title="\${safePrompt}">\${safePrompt}</td>
              <td class="text-center"><span class="badge \${effBadgeClass} mono x-small">\${escapeHtml(eff.toUpperCase())}</span></td>
              <td>\${compBadge}\${skillsHtml}</td>
              <td class="mono text-end \${Number(l.latencyMs) < 1000 ? 'text-success' : 'text-warning'}">\${l.cacheHit ? '<span class="badge bg-info bg-opacity-25 text-primary border border-primary border-opacity-25 me-1">cached</span>' : ''}\${escapeHtml(String(l.latencyMs ?? 0))}ms</td>
              <td class="mono text-end text-info">+\${tokSavedTotal.toLocaleString()}</td>
              <td class="mono text-end text-success fw-bold">\${costDisplay}</td>
            </tr>
          \`;
        }).join('');
      }
    }

    async function runLiveTest() {
      const input = document.getElementById('testPromptInput');
      const prompt = input.value.trim();
      const prevContext = document.getElementById('testContextInput')?.value.trim() || '';
      const model = document.getElementById('testModelSelect')?.value || 'gemini-3-8-flash';
      const compressToggle = document.getElementById('testCompressToggle');
      const compress = compressToggle ? compressToggle.checked : true;
      if (!prompt) return;

      const btn = document.getElementById('btnTestPrompt');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span> Metering...';

      const resultBox = document.getElementById('liveResultBox');
      resultBox.style.display = 'block';

      try {
        const res = await fetch('/api/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, prevContext, model, compress })
        });
        const data = await res.json();

        const latBadge = document.getElementById('liveLatencyBadge');
        latBadge.textContent = data.latencyMs + ' ms';
        latBadge.className = 'badge mono fs-6 ' + (data.latencyMs < 1000 ? 'bg-success' : 'bg-warning');

        const effBadge = document.getElementById('liveEffortBadge');
        if (effBadge && data.effort) {
          const eff = (data.effort || 'medium').toLowerCase();
          const effScore = typeof data.effortScore === 'number' ? data.effortScore.toFixed(2) : '';
          effBadge.textContent = '🎯 ' + eff.toUpperCase() + (effScore ? ' (' + effScore + ')' : '');
          effBadge.className = 'badge mono fs-6 ' + (eff === 'low' ? 'bg-success' : eff === 'high' ? 'bg-danger' : 'bg-warning text-dark');
          effBadge.style.display = 'inline-block';
        }

        const costBadge = document.getElementById('liveCostBadge');
        const displayCost = data.combinedCostSavedUsd || data.costSavedUsd;
        if (costBadge && displayCost) {
          costBadge.textContent = '💵 SAVED: +$' + displayCost + ' (' + (data.modelName || data.model) + ')';
          costBadge.style.display = 'inline-block';
        }

        const rawTok = data.rawTokens !== undefined ? data.rawTokens : (prompt.length ? Math.max(1, Math.ceil(prompt.length / 4)) : 0);
        const compTok = data.compressedTokens !== undefined ? data.compressedTokens : rawTok;
        const compSaved = data.compressionTokensSaved || 0;
        const compRatio = data.compressionRatio !== undefined 
          ? (data.compressionRatio <= 1 ? Math.round(data.compressionRatio * 100) : Math.round(data.compressionRatio)) 
          : 0;

        const deltaBox = document.getElementById('liveCompressorDeltaBox');
        if (deltaBox) deltaBox.style.display = 'block';
        const rawEl = document.getElementById('liveRawTokens');
        if (rawEl) rawEl.textContent = rawTok.toLocaleString() + ' tokens';
        const compEl = document.getElementById('liveCompressedTokens');
        if (compEl) compEl.textContent = compTok.toLocaleString() + ' tokens';
        const deltaBadge = document.getElementById('liveCompressorDelta');
        if (deltaBadge) {
          deltaBadge.textContent = '-' + compRatio + '%';
          deltaBadge.title = 'Pruned ' + compSaved.toLocaleString() + ' tokens (' + (data.compressionLatencyMs || 0) + 'ms)';
        }
        const previewEl = document.getElementById('liveCompressedTextPreview');
        if (previewEl) {
          if (data.compressedPrompt && data.compressedPrompt !== prompt) {
            previewEl.style.display = 'block';
            previewEl.textContent = 'Pruned payload: ' + (data.compressedPrompt.length > 120 ? data.compressedPrompt.slice(0, 120) + '...' : data.compressedPrompt);
          } else {
            previewEl.style.display = 'none';
          }
        }

        const skillTok = data.skillTokensSaved !== undefined ? data.skillTokensSaved : Math.max(0, (data.tokensSaved || 0) - compSaved);
        const totalTok = data.combinedTokensSaved !== undefined ? data.combinedTokensSaved : (skillTok + compSaved);
        document.getElementById('liveSavingsVal').textContent = '+' + totalTok.toLocaleString() + ' tokens (~$' + (displayCost || '0.0000') + ' on ' + (data.modelName || 'Gemini Pro') + ') [Skills: +' + skillTok.toLocaleString() + ' | Pruned: +' + compSaved.toLocaleString() + ']';

        const skillsList = document.getElementById('liveSkillsList');
        if (data.matchedSkills && data.matchedSkills.length > 0) {
          skillsList.innerHTML = data.matchedSkills.map(s => \`<span class="badge badge-skill me-1 mb-1">\${escapeHtml(s)}</span>\`).join('');
        } else {
          skillsList.innerHTML = '<span class="badge badge-general">General Mode (Zero tokens wasted)</span>';
        }

        const probList = document.getElementById('liveProbList');
        if (data.probabilities) {
          const sorted = Object.entries(data.probabilities).sort((a,b) => b[1] - a[1]).slice(0, 5);
          const rawMap = data.rawProbabilities || {};
          probList.innerHTML = sorted.map(([name, p]) => {
            const pct = (p * 100).toFixed(1);
            const rawP = typeof rawMap[name] === 'number' ? rawMap[name] : null;
            const labelPct = (rawP !== null && Math.abs(rawP - p) >= 0.005)
              ? \`\${(rawP * 100).toFixed(0)}% → \${pct}%\`
              : \`\${pct}%\`;
            const isMatch = (data.matchedSkills || []).includes(name);
            return \`
              <div>
                <div class="d-flex justify-content-between small mb-1">
                  <span class="mono \${isMatch ? 'text-success fw-bold' : 'text-secondary'}">
                    \${isMatch ? '✓ ' : ''}\${escapeHtml(name)}
                  </span>
                  <span class="mono \${isMatch ? 'text-success fw-bold' : 'text-secondary'}">\${labelPct}</span>
                </div>
                <div class="prob-bar">
                  <div class="prob-fill" style="width: \${pct}%; background: \${isMatch ? '#27AE60' : '#2BA8A2'};"></div>
                </div>
              </div>
            \`;
          }).join('');
        }

        fetchMetrics();
      } catch (err) {
        alert('Test failed: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = 'Meter Query';
      }
    }

    async function clearTelemetry() {
      if (confirm('Clear telemetry log history?')) {
        await fetch('/api/clear', { method: 'POST' });
        fetchMetrics();
      }
    }

    function updatePipWidgetMetrics() {
      if (!cachedMetrics) return;
      const activeModel = cachedMetrics.discoveredActiveModel;
      if (activeModel) syncModelUI(activeModel);

      const costEl = document.getElementById('pipCostSaved');
      if (costEl) costEl.textContent = '$' + (cachedMetrics.combinedCostSavedUsd || cachedMetrics.estimatedCostSavedUsd || '0.0000');

      const tokEl = document.getElementById('pipTokensSaved');
      if (tokEl) {
        const totalTok = cachedMetrics.combinedTokensSaved !== undefined ? cachedMetrics.combinedTokensSaved : (cachedMetrics.totalTokensSaved || 0);
        tokEl.textContent = totalTok.toLocaleString() + ' tok';
      }

      const compTok = cachedMetrics.totalCompressionTokensSaved || 0;
      const compRatio = cachedMetrics.avgCompressionRatio || 0;
      const pipComp = document.getElementById('pipCompressorSaved');
      if (pipComp) {
        pipComp.textContent = '+' + compTok.toLocaleString() + ' tok (' + compRatio + '%)';
      }

      const latestLog = cachedMetrics.recentLogs && cachedMetrics.recentLogs[0];
      const effBadge = document.getElementById('pipEffortBadge');
      const effConf = document.getElementById('pipEffortConfidence');
      if (effBadge) {
        const eff = (latestLog?.effort || 'medium').toLowerCase();
        effBadge.textContent = '🎯 ' + eff.toUpperCase();
        effBadge.className = 'badge mono small ' + (eff === 'low' ? 'bg-success' : eff === 'high' ? 'bg-danger' : 'bg-warning text-dark');
      }
      if (effConf && latestLog && typeof latestLog.effortConfidence === 'number') {
        effConf.textContent = 'conf ' + Math.round(latestLog.effortConfidence * 100) + '%';
      }
    }

    function syncModelUI(modelObj) {
      if (!modelObj) return;
      const nameEl = document.getElementById('discoveredModelName');
      if (nameEl && modelObj.name) nameEl.textContent = modelObj.name;

      const testSelect = document.getElementById('testModelSelect');
      if (testSelect && !userSelectedModelManually && modelObj.id) {
        testSelect.value = modelObj.id;
        const badge = document.getElementById('selectedModelRateBadge');
        if (badge && typeof modelObj.inputPerM === 'number') {
          badge.textContent = 'Rate: $' + modelObj.inputPerM.toFixed(2) + ' / 1M input tokens (' + (modelObj.provider || '') + ')';
        }
      }

      const pipModel = document.getElementById('pipActiveModel');
      if (pipModel && modelObj.name) pipModel.textContent = modelObj.name;
      const pipRate = document.getElementById('pipModelRate');
      if (pipRate && typeof modelObj.inputPerM === 'number') {
        pipRate.textContent = '$' + modelObj.inputPerM.toFixed(2) + '/1M';
      }
    }

    function togglePipMode() {
      const isPip = document.body.classList.toggle('pip-mode');
      try { localStorage.setItem('agy_pip_mode', isPip ? '1' : '0'); } catch {}
      updatePipWidgetMetrics();
    }

    async function autoCalibrateAll() {
      const btn = document.getElementById('btnAutoCalibrate');
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span> Calibrating...';
      }
      try {
        const res = await fetch('/api/config/calibrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apply: true })
        });
        const data = await res.json();
        if (data.success) {
          if (!cachedMetrics.config) cachedMetrics.config = {};
          cachedMetrics.config.skillWeights = data.config?.skillWeights || data.skillWeights;
          cachedMetrics.calibration = data;
          renderSkillsCatalog();
        }
      } catch (err) {
        alert('Auto-calibration failed: ' + err.message);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = '⚡ Auto-Calibrate All';
        }
      }
    }

    async function applySingleCalibration(name, recVal) {
      onSkillWeightInput(name, recVal);
      await updateSkillWeight(name, recVal);
      fetchMetrics();
    }

    let sseSource = null;
    let pollingTimer = null;

    function startPollingFallback() {
      if (pollingTimer) return;
      pollingTimer = setInterval(fetchMetrics, 2000);
    }

    function stopPollingFallback() {
      if (pollingTimer) {
        clearInterval(pollingTimer);
        pollingTimer = null;
      }
    }

    function updateSseStatus(connected) {
      const badge = document.getElementById('sseLiveBadge');
      if (badge) {
        if (connected) {
          badge.className = 'badge bg-success bg-opacity-10 text-success-emphasis border border-success border-opacity-25 mono small py-1 px-2 d-flex align-items-center gap-1';
          badge.innerHTML = '<span class="pulse-dot me-1"></span> Live SSE';
          badge.title = 'Real-time Server-Sent Events stream active';
        } else {
          badge.className = 'badge bg-info bg-opacity-10 text-info-emphasis border border-info border-opacity-25 mono small py-1 px-2 d-flex align-items-center gap-1';
          badge.innerHTML = '<span class="me-1 text-warning">⚠️</span> <span class="text-info fw-bold">Polling (2s)</span>';
          badge.title = 'SSE stream disconnected. Polling fallback active.';
        }
      }
      const pipStatus = document.getElementById('pipSseStatus');
      if (pipStatus) {
        pipStatus.textContent = connected ? 'LIVE' : 'POLL';
        pipStatus.className = 'badge mono x-small ' + (connected ? 'bg-success bg-opacity-25 text-success-emphasis' : 'bg-info bg-opacity-25 text-info-emphasis border border-info border-opacity-25 fw-bold');
      }
    }

    function initSSE() {
      if (!window.EventSource) {
        startPollingFallback();
        updateSseStatus(false);
        return;
      }

      try {
        sseSource = new EventSource('/api/events');

        sseSource.onopen = () => {
          stopPollingFallback();
          updateSseStatus(true);
        };

        sseSource.addEventListener('init', (e) => {
          try {
            const data = JSON.parse(e.data);
            if (data.metrics) {
              cachedMetrics = data.metrics;
              cachedSkills = data.metrics.skills || [];
              cachedModels = data.metrics.models || [];
              populateModelSelects(cachedModels);
              updateDashboard(data.metrics);
              renderTrendChart(data.metrics.trendLogs || []);
              syncConfigForm(data.metrics.config);
              renderSkillsCatalog();
            }
            const activeModel = data.discoveredActiveModel || data.model;
            if (activeModel) syncModelUI(activeModel);
            updatePipWidgetMetrics();
          } catch (err) {
            console.error('SSE init error:', err);
          }
        });

        sseSource.addEventListener('model_switch', (e) => {
          try {
            const data = JSON.parse(e.data);
            const activeModel = data.discoveredActiveModel || data.model;
            if (activeModel) {
              if (cachedMetrics) cachedMetrics.discoveredActiveModel = activeModel;
              syncModelUI(activeModel);
              updatePipWidgetMetrics();
            }
          } catch (err) {
            console.error('SSE model_switch error:', err);
          }
        });

        sseSource.addEventListener('telemetry', (e) => {
          try {
            const data = JSON.parse(e.data);
            if (data.metrics) {
              cachedMetrics = data.metrics;
              cachedSkills = data.metrics.skills || [];
              cachedModels = data.metrics.models || [];
              populateModelSelects(cachedModels);
              updateDashboard(data.metrics);
              renderTrendChart(data.metrics.trendLogs || []);
              syncConfigForm(data.metrics.config);
              renderSkillsCatalog();
              updatePipWidgetMetrics();
            }
          } catch (err) {
            console.error('SSE telemetry error:', err);
          }
        });

        sseSource.onmessage = (e) => {
          try {
            const data = JSON.parse(e.data);
            if (data.metrics) updateDashboard(data.metrics);
            const activeModel = data.discoveredActiveModel || data.model;
            if (activeModel) syncModelUI(activeModel);
            updatePipWidgetMetrics();
          } catch {}
        };

        sseSource.onerror = () => {
          updateSseStatus(false);
          startPollingFallback();
        };
      } catch {
        updateSseStatus(false);
        startPollingFallback();
      }
    }

    // Restore PiP mode on load if saved in localStorage
    try {
      if (localStorage.getItem('agy_pip_mode') === '1') {
        document.body.classList.add('pip-mode');
      }
    } catch {}

    // Auto-fetch on page load and start SSE stream with polling fallback
    fetchMetrics().then(() => {
      initSSE();
    }).catch(() => {
      initSSE();
    });
  </script>
</body>
</html>`;
}

export function startDashboardWithFallback(startPort = PORT) {
  let port = startPort;
  const server = createDashboardServer();

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      // Check if existing dashboard on this port is responsive
      http.get(`http://localhost:${port}/api/metrics`, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          console.log(`\x1b[32m⚡ agy-smart Dashboard is already running at http://localhost:${port}\x1b[0m`);
          if (process.platform === "win32") {
            exec(`start http://localhost:${port}`);
          }
          try { server.close(); } catch { /* ignore */ }
        } else {
          // Occupied by something else, close and try next port
          try { server.close(); } catch { /* ignore */ }
          startDashboardWithFallback(port + 1);
        }
      }).on("error", () => {
        try { server.close(); } catch { /* ignore */ }
        startDashboardWithFallback(port + 1);
      });
    } else {
      console.error("Dashboard server error:", err);
    }
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`\x1b[32m🚀 agy-smart Performance Dashboard running at http://127.0.0.1:${port}\x1b[0m`);
    console.log(`\x1b[90mPress Ctrl+C to stop the dashboard server.\x1b[0m`);
    if (process.platform === "win32") {
      exec(`start http://127.0.0.1:${port}`);
    }
  });

  return server;
}

// Auto-run if executed directly
if (isDirectRun(import.meta.url)) {
  startDashboardWithFallback();
}
