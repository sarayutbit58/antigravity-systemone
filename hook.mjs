#!/usr/bin/env node
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { scanSkills, queryJevRouter, inferEffortLevel, stripSlashCommands, extractModel, loadConfig, loadEnv, estimateTokens, getTelemetryPath, resolveProfile, isDirectRun, getAgySmartHome, atomicWriteJson, enrichShortPrompt } from "./index.mjs";
import { saveTelemetry, extractModelFromSettings } from "./dashboard.mjs";

export function alreadyLogged(prompt, stepIndex, telemetryPath = getTelemetryPath(), conversationKey = "", turnKey = "") {
  try {
    const arr = JSON.parse(fs.readFileSync(telemetryPath, "utf8"));
    if (!Array.isArray(arr) || !arr.length) return false;
    return arr.some((e) => {
      if (!e || e.prompt !== prompt) return false;
      const rowKey = e.conversationId || e.transcriptPath || "";
      if (!conversationKey || rowKey !== conversationKey) return false;
      if (turnKey) return e.turnKey === turnKey;
      if (stepIndex !== undefined && stepIndex >= 0) return e.stepIndex === stepIndex;
      return false;
    });
  } catch { return false; }
}

export function getHookJevCachePath() {
  return path.join(getAgySmartHome(), "hook-jev-cache.json");
}

const HOOK_JEV_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const HOOK_JEV_EFFORTS = new Set(["low", "medium", "high"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumberRecord(value) {
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((n) => typeof n === "number" && Number.isFinite(n));
}

function parseHookJevCacheEntry(hit, now = Date.now()) {
  if (!isPlainObject(hit)) return null;
  if (typeof hit.ts !== "number" || !Number.isFinite(hit.ts)) return null;
  if (now - hit.ts > HOOK_JEV_CACHE_TTL_MS) return null;
  if (!isPlainObject(hit.router) || !Array.isArray(hit.router.matchedSkills)) return null;
  if (!hit.router.matchedSkills.every((name) => typeof name === "string")) return null;
  if (!isFiniteNumberRecord(hit.router.probabilities) || !isFiniteNumberRecord(hit.router.rawProbabilities)) return null;
  if (!isPlainObject(hit.effort) || !HOOK_JEV_EFFORTS.has(hit.effort.effort)) return null;
  if (typeof hit.effort.score !== "number" || !Number.isFinite(hit.effort.score)) return null;
  if (typeof hit.effort.confidence !== "number" || !Number.isFinite(hit.effort.confidence)) return null;
  return hit;
}

export function getHookJevCacheKey({ prompt = "", prevContext = "", skills = [], config = {} } = {}) {
  const skillPart = (Array.isArray(skills) ? skills : []).map((s) => [
    s?.name || "",
    s?.description || "",
    s?.dirPath || "",
  ]);
  const payload = JSON.stringify({
    jevPrompt: enrichShortPrompt(prompt, prevContext),
    skills: skillPart,
    threshold: config?.threshold,
    maxSkills: config?.maxSkills,
    skillWeights: Object.fromEntries(Object.entries(config?.skillWeights || {}).sort()),
    profile: config?.profile || "default",
    preserveQualitySkills: Boolean(config?.preserveQualitySkills),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export function readHookJevCache(key, cachePath = getHookJevCachePath()) {
  if (!key) return null;
  try {
    if (!fs.existsSync(cachePath)) return null;
    const store = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!isPlainObject(store)) return null;
    return parseHookJevCacheEntry(store[key]);
  } catch {
    return null;
  }
}

export function writeHookJevCache(key, entry, cachePath = getHookJevCachePath()) {
  if (!key || entry?.router?.error || entry?.effort?.error) return;
  const normalized = parseHookJevCacheEntry({
    ts: typeof entry?.ts === "number" ? entry.ts : Date.now(),
    router: {
      matchedSkills: entry?.router?.matchedSkills,
      probabilities: entry?.router?.probabilities,
      rawProbabilities: entry?.router?.rawProbabilities,
    },
    effort: {
      effort: entry?.effort?.effort,
      score: entry?.effort?.score,
      confidence: entry?.effort?.confidence,
    },
  });
  if (!normalized) return;
  if (!Object.keys(normalized.router.probabilities).length && !Object.keys(normalized.router.rawProbabilities).length) return;
  try {
    let store = {};
    if (fs.existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
        if (isPlainObject(parsed)) store = parsed;
      } catch {
        store = {};
      }
    }
    store[key] = {
      ts: normalized.ts,
      router: {
        matchedSkills: normalized.router.matchedSkills,
        probabilities: normalized.router.probabilities,
        rawProbabilities: normalized.router.rawProbabilities,
      },
      effort: {
        effort: normalized.effort.effort,
        score: normalized.effort.score,
        confidence: normalized.effort.confidence,
      },
    };
    const entries = Object.entries(store).sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0)).slice(0, 200);
    atomicWriteJson(cachePath, Object.fromEntries(entries));
  } catch {}
}

export function extractTranscriptModel(lines) {
  if (!Array.isArray(lines)) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || typeof line !== "string" || !/model\s*selection/i.test(line)) continue;
    let step = null;
    try { step = JSON.parse(line); } catch { step = null; }
    if (step?.source === "MODEL") continue;
    const content = (step && typeof step.content === "string") ? step.content : line;
    const m = extractModelFromSettings(content);
    if (m) return m;
  }
  return null;
}

loadEnv();

async function main() {
  let inputStr = "";
  process.stdin.setEncoding("utf8");

  for await (const chunk of process.stdin) {
    inputStr += chunk;
  }

  let outputData = {};
  try {
    const data = JSON.parse(inputStr || "{}");
    const transcriptPath = data.transcriptPath;
    const conversationId = typeof data.conversationId === "string" ? data.conversationId : "";
    const workspaceRoot = (Array.isArray(data.workspacePaths) && data.workspacePaths[0]) || data.cwd || process.cwd();

    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const content = fs.readFileSync(transcriptPath, "utf8");
      const lines = content.trim().split("\n");

      let lastUserPrompt = "";
      let lastRawPrompt = "";
      let prevUserPrompt = "";
      let lastStepIndex = -1;
      let userTurnOrdinal = 0;
      let transcriptModel = "";

      for (const line of lines) {
        if (!line || typeof line !== "string") continue;
        let step = null;
        try { step = JSON.parse(line); } catch { step = null; }
        if (step?.source === "MODEL") continue;
        const rawCandidate = (step?.type === "USER_INPUT" && step?.content)
          ? step.content
          : (typeof step?.content === "string" && /<USER_REQUEST>/.test(step.content) ? step.content : "");
        if (rawCandidate) userTurnOrdinal += 1;
      }

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || typeof line !== "string") continue;
        let step = null;
        try { step = JSON.parse(line); } catch { step = null; }
        if (step?.source === "MODEL") continue;

        if (!transcriptModel) {
          const lineContent = (step && typeof step.content === "string") ? step.content : line;
          if (/model\s*selection/i.test(lineContent)) {
            const m = extractModelFromSettings(lineContent);
            if (m) {
              transcriptModel = m;
              if (lastUserPrompt && prevUserPrompt) break;
            }
          }
        }

        const rawCandidate = (step?.type === "USER_INPUT" && step?.content)
          ? step.content
          : (typeof step?.content === "string" && /<USER_REQUEST>/.test(step.content) ? step.content : "");
        if (rawCandidate) {
          const m = rawCandidate.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
          const rawText = (m ? m[1] : rawCandidate).trim();
          const text = stripSlashCommands(rawText);
          if (!lastUserPrompt) {
            lastRawPrompt = rawText;
            lastUserPrompt = text;
            lastStepIndex = typeof step.step_index === "number" ? step.step_index : -1;
          } else if (!prevUserPrompt && text !== lastUserPrompt) {
            prevUserPrompt = text;
            if (transcriptModel) break;
          }
        }
      }

      if (!lastUserPrompt && typeof data.lastUserInput === "string" && data.lastUserInput.trim()) {
        lastRawPrompt = data.lastUserInput.trim();
        lastUserPrompt = stripSlashCommands(lastRawPrompt);
        lastStepIndex = -1;
        userTurnOrdinal = 1;
      }

      const conversationKey = conversationId || transcriptPath || "";
      const turnKey = lastStepIndex >= 0 ? `step:${lastStepIndex}` : `turn:${userTurnOrdinal}`;
      if (lastUserPrompt && conversationKey && !alreadyLogged(lastUserPrompt, lastStepIndex, getTelemetryPath(), conversationKey, turnKey)) {
        const skills = scanSkills(workspaceRoot);
        const cfg = resolveProfile(loadConfig().profile, loadConfig());
        const cacheKey = getHookJevCacheKey({
          prompt: lastUserPrompt,
          prevContext: prevUserPrompt,
          skills,
          config: cfg,
        });
        const cached = readHookJevCache(cacheKey);

        let result;
        let effortResult;
        let cacheHit = false;
        if (cached) {
          cacheHit = true;
          result = {
            matchedSkills: cached.router.matchedSkills || [],
            probabilities: cached.router.probabilities || {},
            rawProbabilities: cached.router.rawProbabilities || {},
            latencyMs: 0,
            cacheHit: true,
          };
          effortResult = {
            effort: cached.effort.effort || "medium",
            score: typeof cached.effort.score === "number" ? cached.effort.score : 1,
            confidence: typeof cached.effort.confidence === "number" ? cached.effort.confidence : 0,
            latencyMs: 0,
          };
        } else {
          [result, effortResult] = await Promise.all([
            queryJevRouter(lastUserPrompt, skills, cfg, undefined, prevUserPrompt),
            inferEffortLevel(lastUserPrompt, { timeoutMs: cfg.timeoutMs, prevContext: prevUserPrompt }),
          ]);
          if (!result.error && !effortResult.error) {
            writeHookJevCache(cacheKey, {
              ts: Date.now(),
              router: {
                matchedSkills: result.matchedSkills,
                probabilities: result.probabilities,
                rawProbabilities: result.rawProbabilities || {},
              },
              effort: {
                effort: effortResult.effort,
                score: effortResult.score,
                confidence: effortResult.confidence,
              },
            });
          }
        }

        const rawTokens = estimateTokens(lastUserPrompt);
        const skillTokensSaved = 0;
        const hasPromptSlash = /^\s*\/(?:model|mode|m)\s+([^\s]+)/i.test(lastRawPrompt);
        const promptModel = hasPromptSlash ? extractModel([], lastRawPrompt, "") : "";
        const explicitModel = (data.modelName && typeof data.modelName === "string" && data.modelName.toLowerCase() !== "auto") ? data.modelName : "";
        const detectedModel = promptModel || transcriptModel || explicitModel || extractTranscriptModel(lines) || "unknown";
        saveTelemetry({
          schemaVersion: 2,
          id: `ide-${Date.now()}`,
          timestamp: Date.now(),
          conversationId,
          transcriptPath,
          turnKey,
          stepIndex: lastStepIndex,
          prompt: lastUserPrompt,
          model: detectedModel,
          effort: effortResult.effort,
          effortScore: effortResult.score,
          effortConfidence: effortResult.confidence,
          matchedSkills: result.matchedSkills,
          latencyMs: result.latencyMs,
          totalSkills: skills.length,
          skillTokensSaved,
          rawTokens,
          compressedTokens: rawTokens,
          compressionTokensSaved: 0,
          compressionRatio: 0,
          compressionLatencyMs: 0,
          tokensSaved: 0,
          cacheHit,
          status: result.error ? "error" : (result.matchedSkills.length > 0 ? "specialized" : "general_mode"),
          probabilities: result.probabilities,
          rawProbabilities: result.rawProbabilities || {},
          error: result.error
        });

        outputData = {};
      }
    }
  } catch (err) {
    // Non-critical: hooks must not crash Antigravity
  }

  process.stdout.write(JSON.stringify(outputData || {}));
}

if (isDirectRun(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({}));
  });
}
