# Changelog

All notable changes to **Antigravity System One (`agy-smart`)** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.5.1] - 2026-12-21

### Added
- **Auto-Check Expired & New Models w/ Capability Ranking Cache**:
  - Added `parseAgyModelsOutput()`, `scoreModelCapability()`, `rankModelCapabilities()`, `refreshModelCache()`, and `resolveRoutedModelLive()` backed by `~/.gemini/antigravity-cli/models-cache.json` (6-hour TTL, stale-cache fallback when offline).
  - Automatically checks `agy models` during `--auto-model` runs, detects added/removed models, ranks `low` / `medium` / `high` tiers, and auto-replaces expired configured models with a warning.
  - Added `agy-smart --sync-models` CLI flag, live model expiry check in `--doctor`, and `GET /api/models/live` (`?refresh=1`) in `dashboard.mjs`.

---

## [1.5.0] - 2026-12-21

### Added
- **Intelligent Model Routing (`--auto-model`, Google SDLC)**: Added opt-in `autoModel` and `modelRouting: { low, medium, high }` mapping Jev's effort score to target models while preserving explicit `--model`/`/model` flags.
- **Vibe vs. Production Profiles (`--profile vibe|prod`)**: Added non-mutating `resolveProfile()` presets separating fast exploration from strict verification/security routing.
- **Harness Health Audit (`--doctor` / `--status`)**: Audits Node version, `TYPESAFE_API_KEY`, `AGENTS.md`, config validity, placeholder skill descriptions, PreInvocation hook registration, and dashboard reachability.
- **Golden-Set Routing Eval Runner (`--eval`)**: Added zero-dependency rubric evaluator (`scoreEvalCase`, `summarizeEval`, `evalset.example.json`) scoring skill Precision, Recall, F1, Effort Accuracy, General FP Rate, and p95 Latency.
- **Opt-In TTL Routing Cache (`cacheTtlMs`, `--no-cache`)**: SHA256-keyed local cache (`router-cache.json`) for sub-10ms repeat routing when enabled (`0` = off by default).
- **Dashboard OpEx, Audit Filtering, Export & Offline CSS**: Added `modelRoutingCostSavedUsd` vs. frontier baseline, `errorCount` badge, Audit Log search + status filter, `raw -> weighted` probabilities in Live Bench, `GET /api/export?format=json|csv`, archive rotation (>500 rows → `telemetry-archive-YYYY-MM.jsonl`), extended Settings modal (`autoCompress`, `autoModel`, `cacheTtlMs`, `profile`), and inline offline CSS fallback.

---

## [1.4.0] - 2026-12-21

### Added
- **Context Compressor & Token Pruner**: Added `--compress`, `compressThreshold`, `autoCompress`, `prunePromptTokens()`, `compressContext()`, and `queryJevCompressor()` with code-block sentinel protection and internal stack/log collapsing.
- **Flip7 Design System Dashboard Theme**: Restyled `dashboard.mjs` with a retro-playful teal-coral-gold light theme, cream inputs, colored glow elevation, 3-layer header logo, and compact 290px PiP overlay.
- **Real-Time SSE & Unbiased Auto-Calibration**: Added `/api/events` SSE stream (with 2s polling fallback) and `/api/config/calibrate` evaluating unweighted `rawProbabilities`.
- **Telemetry Integrity (`schemaVersion: 2`)**: Added `atomicWriteJson()` (temp file + rename with corrupt backup guard), `AGY_SMART_HOME` override for test isolation, `computeSavings()`, and centralized `normalizeEntry()` with `errorCount`.

### Fixed
- **Double-Counting & Fake Savings**: Eliminated `compressionTokensSaved` double-counting across `trendLogs`, totals breakdown, audit table, and live test bench; stopped counting router errors as savings and removed automatic `seed-*` data.
- **Pruner Edge Cases**: Consolidated Python traceback frame+code pairs, fixed HTML comment stripping when later text contains `WARNING` or `non-directive`, and stopped collapsing sequential user step instructions while keeping Docker `Step N/M :` logs collapsible.
- **Model Attribution & CLI Performance**: Preserved real active model names (falling back to `"unknown"` / `Unknown model` with `$0` rate), parallelized effort and router calls via `Promise.all`, included `~/.agents/skills` in `createSkillsConfig()`, skipped telemetry writes on `--dry-run`, and fixed `EADDRINUSE` watcher leaks.

### Security
- Bound the dashboard server strictly to `127.0.0.1`, removed `Access-Control-Allow-Origin: *`, rejected cross-origin `POST`/`OPTIONS` with `403`, and added `escapeHtml()` + `data-*` attribute binding across dashboard views.

---

## [1.3.1] - 2026-10-28

### Added
- **Automatic Lifecycle Hook Registration (`ensureHookRegistered`)**:
  - Automatically verifies and registers `agy-smart-router` in `~/.gemini/config/hooks.json` on startup.

### Fixed
- **Symlinked Entrypoint Auto-Run Guards (`npm link`)**:
  - Fixed auto-run guards in `index.mjs` and `hook.mjs` using `fs.realpathSync`.
- **Model Name Accuracy & Settings Inspection**:
  - Ignored `"auto"` placeholder `data.modelName` and fell back to `detectActiveModelRealtime()`.

---

## [1.3.0] - 2026-10-10

### Added
- **Auto `--effort` Allocation (TypeSafe Score Primitive)**:
  - Implemented `inferEffortLevel()` and `scoreToEffort()` in `index.mjs` using TypeSafe's typed `Score` primitive across 3 levels (low, medium, high).
  - Automatically assesses prompt reasoning complexity in <400ms and injects `--effort <low|medium|high>` into Antigravity CLI invocations.
  - Added `injectEffortArg()` to automatically assign effort while strictly preserving manual user flags when `--effort` is passed explicitly.
- **TDD Test Suite Expansion**:
  - Added unit and contract tests in `test.mjs` verifying threshold boundary mapping, offline fallback, and CLI flag preservation.

### Fixed
- **Hook Deduplication Stalling**:
  - Added direct execution auto-run guard in `hook.mjs` preventing `stdin` listener hang during module imports in test runners.
- **Cross-Conversation Collision Guard**:
  - Hardened `alreadyLogged()` to evaluate `(stepIndex, prompt)` tuples, preventing multi-conversation step collision.

---

## [1.2.0] - 2026-09-28

### Added
- **Hybrid Context-Aware Follow-Up Routing**:
  - Implemented `enrichShortPrompt()` in `index.mjs` and `hook.mjs`.
  - Automatically enriches prompts under 8 words or matching follow-up triggers (`continue`, `fix`, `why`, `next`, `redo`, etc.) with previous conversational turn context.
  - Prevents multi-turn coding sessions from prematurely falling back to `general_mode`.
- **Skill Sensitivity Multipliers (`skillWeights`)**:
  - Added configurable per-skill multipliers (`0.5x` to `1.5x`) in `agy-smart.config.json`.
  - Scaled effective probability formula: $\min(\text{round}(\text{rawP} \times \text{weight} \times 100) / 100, 1.0)$.
- **Interactive Skills Catalog & Matrix in Dashboard**:
  - Added inline sensitivity sliders and real-time multiplier badges to every skill card in `dashboard.mjs`.
  - Added instant persistence via `POST /api/config`.
  - Added an optional *Prior context* input field to the Interactive Live Prompt Bench.
- **`stepIndex` Deduplication in IDE Hook**:
  - Enhanced `hook.mjs` to track `step_index` from transcript JSONL.
  - Eliminates duplicate Jev API calls across multiple tool-execution steps in the same turn while accurately processing subsequent turns.

### Fixed
- **Placeholder Frontmatter Vulnerability**:
  - Hardened `scanSkills()` in `index.mjs` with an automatic fallback to markdown body text when a skill contains template boilerplate descriptions (e.g. `"One sentence - what this skill does"`).
  - Corrected description for `pitch-psychologist`.

---

## [1.1.0] - 2026-09-27

### Added
- **Web Performance Dashboard (`dashboard.mjs`)**:
  - Native zero-dependency HTTP server running at `http://localhost:3737`.
  - Real-time SVG speedometer gauges for response latency, token efficiency, and cumulative savings.
  - Historical telemetry audit log table with one-click log clearing.
  - Interactive live prompt test bench to inspect live Jev probability distributions.
  - Latency & token savings trend timeline chart.
- **Telemetry Streaming**:
  - Structured telemetry recording (`telemetry.json`) capturing prompt, matched skills, latency, and saved tokens.

---

## [1.0.0] - 2026-09-27

### Added
- **Initial Release of Antigravity System One (`agy-smart`)**:
  - High-speed System 1 classification using TypeSafe Jev Noul questions.
  - Automatic discovery of local workspace (`.agents/skills`) and global (`~/.gemini/config/skills`) skills.
  - Dynamic session-scoped `.agents/skills.json` generation (`include_only` / `exclude: [".*"]`).
  - Zero-token General Mode for conversation and general coding.
  - Resilient cleanup hooks restoring original configuration on exit, interrupt (`SIGINT`), or crash.
  - Windows PowerShell (`.ps1`), Command Prompt (`.cmd`), and Unix bash wrappers.
