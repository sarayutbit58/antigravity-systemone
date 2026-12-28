# Architecture & Design Specifications (`agy-smart`)

**Antigravity System One (`agy-smart`)** is a lightweight, zero-dependency intelligence router designed to sit in front of the **Google Antigravity CLI (`agy`)**.

This document details the architectural components, execution lifecycles, routing algorithms, and data structures.

---

## 1. Design Philosophy: System 1 vs. System 2

Modern coding agents usually run on heavy reasoning models (System 2, such as Gemini 1.5 Pro, Claude 3.5 Sonnet, or o1). While these models excel at complex reasoning, using them to inspect and select from 50+ skills on every turn causes significant context bloat and latency.

`agy-smart` applies Daniel Kahneman's Dual-Process cognitive theory to agent tooling:

| Attribute | System 1 (`agy-smart` / TypeSafe Jev) | System 2 (`agy` Primary Agent) |
| :--- | :--- | :--- |
| **Cognitive Role** | Fast, intuitive classification & filtering | Deep code comprehension & execution |
| **Response Latency** | **300ms – 700ms** | 5s – 45s+ |
| **Output Type** | Calibrated typed probabilities (`Noul`) | Natural language, tool calls, code diffs |
| **Context Overhead** | Zero skill content loaded into LLM | Only the specifically matched skills |
| **Cost** | Ultra-low token overhead | High-value generation tokens |

---

## 2. Core System Architecture

```mermaid
graph TD
    User([User Request / Turn]) --> Entry{Execution Surface}
    
    %% CLI Surface
    Entry -->|Terminal CLI| CLI[index.mjs Wrapper]
    CLI --> Scanner[scanSkills]
    Scanner --> PromptOrPicker{Prompt present?}
    PromptOrPicker -->|Yes| Enrich[enrichShortPrompt]
    PromptOrPicker -->|Bare -i on a TTY| Picker[Numbered skill picker]
    Picker --> Inject
    Enrich --> JevAPI[TypeSafe Jev System 1 API]
    
    %% Hook Surface
    Entry -->|Antigravity IDE| Hook[hook.mjs PreInvocation Hook]
    Hook --> TransScan[Transcript JSONL Scanner]
    TransScan --> Dedup{alreadyLogged?}
    Dedup -->|Duplicate step_index| Skip[Skip Jev Call]
    Dedup -->|New Turn| HookCache{hook-jev-cache hit?}
    HookCache -->|Yes| Telemetry
    HookCache -->|No| Enrich
    
    %% Jev Evaluation
    JevAPI --> Mult[Apply Skill Sensitivity Multipliers]
    Mult --> Filter{Effective Prob >= Threshold?}
    
    Filter -->|Matches Found| Inject[Write .agents/skills.json<br/>include_only: matches]
    Filter -->|No Match / General| General[Write .agents/skills.json<br/>exclude: . *]
    
    Inject --> Launch[Spawn agy.exe process]
    General --> Launch
    
    Launch --> Restore[Restore original skills.json on exit]
    
    %% Telemetry & Dashboard
    JevAPI -.-> Telemetry[(telemetry.json)]
    Telemetry -.-> DashServer[dashboard.mjs Server :3737]
    DashServer -.-> WebUI[Bootstrap 5 Web UI]
```

---

## 3. Component Breakdown

### 3.1. CLI Core (`index.mjs`)
- **Flag Parser (`parseFlags`)**: Separates wrapper-level flags (`--verbose`, `--dry-run`, `--dashboard`, `--compress`, `--auto-model`, `--profile`, `--doctor`, `--sync-models`, `--eval`, `--no-cache`) from standard `agy` arguments (`-p`, `-i`, `--effort`, `--model`).
- **Live Model Discovery & Ranking (`refreshModelCache`, `rankModelCapabilities`, `resolveRoutedModelLive`)**: Parses `agy models` TSV into `models-cache.json` (6-hour TTL, stale fallback offline), tracks `added` (new) and `removed` (expired) IDs, scores `low`/`medium`/`high` capability tiers, and auto-replaces expired `modelRouting` entries when `--auto-model` is active.
- **Vibe vs. Production Profiles (`resolveProfile`)**: Applies non-mutating operational presets (`vibe` lowers threshold and caps medium to the fast model; `prod` raises threshold and retains `systematic-debugging`, `tdd`, and `security-audit` skills when mildly relevant).
- **Harness Doctor & Eval Runner (`runDoctor`, `runEval`)**: Audits Node, API key, `AGENTS.md`, config validity, placeholder skills, live model expiry, hook registration, and dashboard status; scores `evalset.example.json` on Precision, Recall, F1, Effort Accuracy, General FP Rate, and p95 Latency.
- **Opt-In TTL Routing Cache (`getCacheKey`)**: SHA256-keyed `router-cache.json` (capped at 200 entries, default `cacheTtlMs: 0`).
- **Prompt Extractor & Rewriter (`extractUserPrompt`, `replaceUserPromptInArgs`)**: Safely parses and replaces user intent across flag styles (`-p`, `--prompt`, key=value, interactive, positional).
- **Context Compressor & Token Pruner (`prunePromptTokens`, `compressContext`, `queryJevCompressor`)**: Protects fenced and inline code blocks via nonce sentinels, strips non-directive HTML comments, collapses repetitive tool logs, Docker layer downloads, and Node/Python internal runtime stack frames, while preserving sequential user instructions.
- **Parallel Execution**: Runs `inferEffortLevel()` and `queryJevRouter()` in parallel via `Promise.all`; skips `saveTelemetry()` during `--dry-run`.
- **Bare interactive picker**: `agy-smart -i` with an empty raw prompt, a TTY, discovered skills, and no `--dry-run` prints a numbered skill list. The chosen `name` values go to `createSkillsConfig()`. `all` and empty Enter both launch `agy` with every skill and do not write `skills.json`. `none` hides every scanned folder. Cancel restores the terminal and does not write `skills.json` or launch `agy`.
- **Skill Discovery Engine (`scanSkills`)**:
  - Hierarchically searches `.agents/skills` (workspace), `~/.agents/skills` (global user), and `~/.gemini/config/skills` (global config).
  - Parses YAML frontmatter (`name`, `description`) with a markdown-body fallback for placeholder descriptions.
- **Dynamic Config Lifecycle (`createSkillsConfig` & `restoreSkillsConfig`)**:
  - Dynamically updates `.agents/skills.json` covering all 3 skill roots (`~/.gemini/config/skills`, `~/.agents/skills`, `.agents/skills`).
  - Registers cleanup handlers on `exit`, `SIGINT`, `SIGTERM`, and `uncaughtException`.
- **Atomic Storage & Real Savings (`atomicWriteJson`, `computeSavings`)**:
  - Resolves data paths through `getAgySmartHome()` (overridable via `AGY_SMART_HOME`).
  - Writes JSON atomically via temp file + rename and backs up corrupt files (`*.corrupt-<ts>.json`) instead of overwriting history.
  - Computes real excluded-skill token savings from metadata (`estimateTokens(name + " " + description)`), returning `0` on router errors.

### 3.2. IDE PreInvocation Hook (`hook.mjs`)
- Integrates directly with Antigravity IDE without altering user CLI habits.
- Reads execution metadata over `stdin` (`transcriptPath`) and detects model switches via `extractTranscriptModel()`.
- **`stepIndex` Deduplication**: Checks `(stepIndex, prompt)` tuples so Jev runs once per user prompt instead of on every tool call cycle.
- **Hook Jev cache**: Successful router and effort results are stored in `hook-jev-cache.json`, keyed by the prompt Jev receives. Entries expire after 6 hours. A later turn with the same inputs skips Jev HTTP, writes telemetry with `cacheHit: true`, and returns `{}`. Errors, empty-answer 200s, and malformed entries are not reused. CLI `cacheTtlMs` stays off unless opted in.
- Writes `schemaVersion: 2` telemetry entries with `rawProbabilities`, `computeSavings()`, and compression metrics.

### 3.3. Web Performance Dashboard (`dashboard.mjs`)
- Single-file native Node.js HTTP server bound strictly to `127.0.0.1` (default port `3737`).
- Flip7 Design System light theme (teal-coral-gold palette, cream inputs, colored glow elevation, 3-layer header logo), compact 290px desktop PiP overlay (`#pipWidget`), and inline offline CSS layout fallback.
- Real-time SSE stream (`/api/events`) with `fs.watch` updates and 2s polling fallback.
- Centralized `normalizeEntry()` for `schemaVersion: 2` and legacy v1 rows; excludes error rows from savings, general-mode counts, and average latency (`errorCount` exposed); tracks `modelRoutingCostSavedUsd` vs. frontier baseline.
- Audit Log search + status filters (`All` / `Specialized` / `General` / `Error`), `GET /api/export?format=json|csv`, `GET /api/models/live` (`?refresh=1`), and monthly archive rotation (`>500` rows → `telemetry-archive-YYYY-MM.jsonl`).
- Interactive **Installed Skills Catalog & Routing Matrix** with HTML-escaped rendering, `data-*` handlers, sensitivity sliders, `raw -> weighted` probabilities in Live Bench, and unbiased auto-calibration (`POST /api/config/calibrate`).

---

## 4. Routing Algorithms & Mathematical Models

### 4.1. Parallel Noul Formulation
Instead of generating text, `agy-smart` compiles all candidate skills into parallel typed `Noul` questions:
```json
{
  "state": "<Enriched User Prompt>",
  "model": "jev-latest",
  "questions": {
    "<skill-name>": {
      "type": "noul",
      "instructions": "Is this skill relevant to the user's request?",
      "criteria": {
        "true": "<Skill Description>",
        "false": "Not relevant to the user's request"
      }
    }
  }
}
```

### 4.2. Hybrid Context-Aware Turn Enrichment
Short conversational follow-ups (e.g. `"continue"`, `"fix this"`, `"next"`) naturally lack domain keywords. Without context, routers mistakenly drop into `general_mode`.

`enrichShortPrompt(prompt, prevContext)` evaluates:
1. Is prompt word count $< 8$, OR
2. Does prompt match conversational triggers: `^(continue|next|more|fix|why|redo|go on|proceed|ok|yes|what else)`?

If true, state is enriched:
$$\text{State} = \text{"[Previous Topic: \""} + \text{prevContext} + \text{"\"] Current Request: \"" } + \text{prompt} + \text{"\""}$$

### 4.3. Skill Sensitivity Multipliers (`skillWeights`) & Auto-Calibration
Users can configure per-skill multipliers ($0.1\times$ to $2.0\times$) in `agy-smart.config.json` or run `calibrateSkills()` / `POST /api/config/calibrate`.

The effective probability $P_{\text{eff}}$ is computed as:
$$P_{\text{eff}} = \min\left(\frac{\operatorname{round}(P_{\text{raw}} \times W \times 100)}{100},\; 1.0\right)$$
where $W \in [0.1, 2.0]$ is clamped from `config.skillWeights[skillName] ?? 1.0`.

Both weighted `probabilities` and unweighted `rawProbabilities` are stored in `schemaVersion: 2` telemetry. `calibrateSkills()` evaluates `rawProbabilities` when available so repeated calibration does not compound prior weight multipliers.

---

## 5. Security & Isolation Invariants

1. **API Key Isolation**: `TYPESAFE_API_KEY` is loaded strictly into local memory via Node's native `process.loadEnvFile`. It is never written to telemetry, logs, or git-tracked files.
2. **Localhost-Only Dashboard**: `dashboard.mjs` binds to `127.0.0.1`, drops `Access-Control-Allow-Origin: *`, and rejects cross-origin `POST`/`OPTIONS` requests with HTTP `403`.
3. **XSS Protection**: All dynamic values rendered in the dashboard HTML are escaped via `escapeHtml()`, and interactive buttons pass payloads through `data-*` attributes.
4. **Data Integrity & Test Isolation**: `atomicWriteJson()` prevents partial/truncated JSON under concurrent writes, corrupt files are backed up rather than overwritten, no fake `seed-*` rows are generated, and tests isolate writes via `AGY_SMART_HOME`. `test-dashboard-browser.mjs` loads the real dashboard in headless Chrome and checks seeded telemetry plus HTML skill-name escaping.
5. **Process Sandboxing & Graceful Degradation**: The child process (`agy.exe`) inherits `stdio: "inherit"`, and network timeouts or missing API keys fall back cleanly with `0` reported skill token savings.
