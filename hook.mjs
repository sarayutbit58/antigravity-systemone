#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { scanSkills, queryJevRouter, inferEffortLevel, stripSlashCommands, extractModel, loadConfig, loadEnv, estimateTokens, computeSavings, getTelemetryPath, resolveProfile, createSkillsConfig, isDirectRun } from "./index.mjs";
import { saveTelemetry, extractModelFromSettings, detectActiveModelRealtime } from "./dashboard.mjs";

export function alreadyLogged(prompt, stepIndex, telemetryPath = getTelemetryPath(), conversationId = "") {
  try {
    const arr = JSON.parse(fs.readFileSync(telemetryPath, "utf8"));
    if (!Array.isArray(arr) || !arr.length) return false;
    return arr.some((e) => {
      if (!e || e.prompt !== prompt) return false;
      if (conversationId && e.conversationId && e.conversationId !== conversationId) return false;
      if (stepIndex !== undefined && stepIndex >= 0) {
        return e.stepIndex === stepIndex || (stepIndex === 0 && e.stepIndex === undefined);
      }
      return true;
    });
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
    const conversationId = typeof data.conversationId === "string" ? data.conversationId : "";
    const workspaceRoot = (Array.isArray(data.workspacePaths) && data.workspacePaths[0]) || data.cwd || process.cwd();

    if (transcriptPath && fs.existsSync(transcriptPath)) {
      const content = fs.readFileSync(transcriptPath, "utf8");
      const lines = content.trim().split("\n");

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
        lastStepIndex = typeof data.invocationNum === "number" ? data.invocationNum : -1;
      }

      if (lastUserPrompt && !alreadyLogged(lastUserPrompt, lastStepIndex, getTelemetryPath(), conversationId)) {
        const skills = scanSkills(workspaceRoot);
        const cfg = resolveProfile(loadConfig().profile, loadConfig());

        const [result, effortResult] = await Promise.all([
          queryJevRouter(lastUserPrompt, skills, cfg, undefined, prevUserPrompt),
          inferEffortLevel(lastUserPrompt, { timeoutMs: cfg.timeoutMs, prevContext: prevUserPrompt }),
        ]);

        const rawTokens = estimateTokens(lastUserPrompt);
        const skillTokensSaved = computeSavings(skills, result);
        const hasPromptSlash = /^\s*\/(?:model|mode|m)\s+([^\s]+)/i.test(lastRawPrompt);
        const promptModel = hasPromptSlash ? extractModel([], lastRawPrompt, "") : "";
        const explicitModel = (data.modelName && typeof data.modelName === "string" && data.modelName.toLowerCase() !== "auto") ? data.modelName : "";
        const detectedModel = promptModel || transcriptModel || explicitModel || extractTranscriptModel(lines) || "unknown";
        saveTelemetry({
          schemaVersion: 2,
          id: `ide-${Date.now()}`,
          timestamp: Date.now(),
          conversationId,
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
          tokensSaved: skillTokensSaved,
          status: result.error ? "error" : (result.matchedSkills.length > 0 ? "specialized" : "general_mode"),
          probabilities: result.probabilities,
          rawProbabilities: result.rawProbabilities || {},
          error: result.error
        });

        if (!result.error) {
          try { createSkillsConfig(workspaceRoot, result.matchedSkills); } catch { /* keep hook alive */ }
        }

        const injectSteps = [];
        if (!effortResult.error) {
          injectSteps.push({
            systemMessage: {
              systemMessage: `[agy-smart] Inferred reasoning effort: ${effortResult.effort} (score: ${effortResult.score.toFixed(2)}). The hook cannot change the IDE effort setting.`,
            },
          });
        }
        if (!result.error) {
          const label = result.matchedSkills.length
            ? `Wrote .agents/skills.json include_only for: ${result.matchedSkills.join(", ")}`
            : "Wrote .agents/skills.json to exclude scanned skills for this turn";
          injectSteps.push({ systemMessage: { systemMessage: `[agy-smart] ${label}` } });
        }

        outputData = injectSteps.length ? { injectSteps } : {};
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
