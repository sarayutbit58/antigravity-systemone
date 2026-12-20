#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { scanSkills, queryJevRouter, inferEffortLevel, stripSlashCommands, extractModel, loadConfig, loadEnv, prunePromptTokens, estimateTokens, computeSavings, getTelemetryPath } from "./index.mjs";
import { saveTelemetry, extractModelFromSettings, detectActiveModelRealtime } from "./dashboard.mjs";

// ponytail: PreInvocation fires on every model invocation (each tool-call cycle),
// not once per user message. Dedup by checking if recent telemetry already has
// the exact prompt AND stepIndex to avoid cross-conversation collision.
export function alreadyLogged(prompt, stepIndex, telemetryPath = getTelemetryPath()) {
  try {
    const arr = JSON.parse(fs.readFileSync(telemetryPath, "utf8"));
    if (!arr.length) return false;
    if (stepIndex !== undefined && stepIndex >= 0) {
      return arr.slice(0, 10).some((e) => (e.stepIndex === stepIndex || (stepIndex === 0 && e.stepIndex === undefined)) && e.prompt === prompt);
    }
    return arr[0]?.prompt === prompt;
  } catch { return false; }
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

    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const content = fs.readFileSync(transcriptPath, "utf8");
      const lines = content.trim().split("\n");

      // Find the most recent USER_INPUT line, previous prompt, and any model changes
      let lastUserPrompt = "";
      let lastRawPrompt = "";
      let prevUserPrompt = "";
      let lastStepIndex = -1;
      let transcriptModel = "";

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || typeof line !== "string") continue;
        let step = null;
        try { step = JSON.parse(line); } catch { step = null; }
        if (step?.source === "MODEL") continue;

        // Check for settings changes (e.g. <USER_SETTINGS_CHANGE> Model Selection ... </USER_SETTINGS_CHANGE>)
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

        if (step?.type === "USER_INPUT" && step?.content) {
          const raw = step.content;
          // Extract from <USER_REQUEST> if present
          const m = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
          const rawText = (m ? m[1] : raw).trim();
          const text = stripSlashCommands(rawText);
          if (!lastUserPrompt) {
            lastRawPrompt = rawText;
            lastUserPrompt = text;
            lastStepIndex = typeof step.step_index === "number" ? step.step_index : i;
          } else if (!prevUserPrompt && text !== lastUserPrompt) {
            prevUserPrompt = text;
            if (transcriptModel) break;
          }
        }
      }

      if (lastUserPrompt && !alreadyLogged(lastUserPrompt, lastStepIndex)) {
        const skills = scanSkills();
        const cfg = loadConfig();
        const threshold = cfg.compressThreshold ?? 200;
        const autoCompress = cfg.autoCompress !== false;
        const shouldCompress = autoCompress && typeof lastUserPrompt === "string" && lastUserPrompt.length >= threshold;

        const [result, effortResult, compRes] = await Promise.all([
          queryJevRouter(lastUserPrompt, skills, cfg, undefined, prevUserPrompt),
          inferEffortLevel(lastUserPrompt, { timeoutMs: cfg.timeoutMs, prevContext: prevUserPrompt }),
          shouldCompress ? prunePromptTokens(lastUserPrompt, { compressThreshold: threshold }) : null,
        ]);

        const rawTok = estimateTokens(lastUserPrompt);
        const compTokensSaved = compRes ? (compRes.tokensSaved ?? compRes.compressionTokensSaved ?? 0) : 0;
        const rawTokens = compRes ? (compRes.rawTokens ?? rawTok) : rawTok;
        const compressedTokens = compRes ? (compRes.compressedTokens ?? rawTok) : rawTok;
        const compRatio = compRes ? (compRes.compressionRatio ?? 0) : 0;
        const compLatency = compRes ? (compRes.latencyMs ?? 0) : 0;

        const skillTokensSaved = computeSavings(skills, result);
        const combinedTokensSaved = skillTokensSaved + compTokensSaved;
        const hasPromptSlash = /^\s*\/(?:model|mode|m)\s+([^\s]+)/i.test(lastRawPrompt);
        const promptModel = hasPromptSlash ? extractModel([], lastRawPrompt, "") : "";
        const explicitModel = (data.modelName && typeof data.modelName === "string" && data.modelName.toLowerCase() !== "auto") ? data.modelName : "";
        const detectedModel = promptModel || transcriptModel || explicitModel || detectActiveModelRealtime() || "unknown";
        saveTelemetry({
          schemaVersion: 2,
          id: `ide-${Date.now()}`,
          timestamp: Date.now(),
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
          compressedTokens,
          compressionTokensSaved: compTokensSaved,
          compressionRatio: compRatio,
          compressionLatencyMs: compLatency,
          tokensSaved: combinedTokensSaved,
          status: result.error ? "error" : (result.matchedSkills.length > 0 ? "specialized" : "general_mode"),
          probabilities: result.probabilities,
          rawProbabilities: result.rawProbabilities || {},
          error: result.error
        });

        const injectSteps = [
          { ephemeralMessage: `[Jev System 1] Reasoning effort enforced: ${effortResult.effort.toUpperCase()} (score: ${effortResult.score.toFixed(2)})` }
        ];
        if (compTokensSaved > 0) {
          injectSteps.push({ ephemeralMessage: `[Jev System 1] Context Compressor pruned ${compTokensSaved} tokens (${(compRatio * 100).toFixed(1)}% reduction)` });
        }

        outputData = { injectSteps };
      }
    }
  } catch (err) {
    // Non-critical: hooks must not crash Antigravity
  }

  // Antigravity hook expects JSON on stdout
  process.stdout.write(JSON.stringify(outputData || {}));
}

// ponytail: auto-run guard - only read stdin and execute when invoked directly as CLI hook script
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
  main().catch(() => {
    process.stdout.write(JSON.stringify({}));
  });
}
