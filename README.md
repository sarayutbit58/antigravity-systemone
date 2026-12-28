# Antigravity System One (`agy-smart`)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.6.0-green.svg)](https://nodejs.org/)
[![Model](https://img.shields.io/badge/Router-TypeSafe%20Jev%20System%201-blue.svg)](https://docs.typesafe.ai)
[![Ecosystem](https://img.shields.io/badge/Target-Google%20Antigravity%20CLI-purple.svg)](https://antigravity.google)

**Antigravity System One (`agy-smart`)** is a high-speed, token-efficient intelligence router for the **Google Antigravity CLI (`agy`)**. Powered by **TypeSafe's Jev System 1 model**, it classifies and filters specialized skills on-the-fly *before* delegating tasks to the primary reasoning LLM (System 2).

---

## ⚡ The Problem vs. The System 1 Solution

### The Problem
By default, Antigravity discovers and mounts all installed skills (often 50+ skills across workspace and global scopes) into the primary model's context window. 
* **Context Bloat:** 50+ skills add **3,000 to 8,000+ tokens** to every prompt turn.
* **Higher Latency:** Large prompt overhead increases Time-To-First-Token (TTFT).
* **Unnecessary Cost:** You pay input token costs for skills that are never used.

### The System 1 Solution
`agy-smart` decouples **routing** from **reasoning**:
1. **Ultra-Fast Classification:** Evaluates candidate skills via TypeSafe Jev in parallel using typed `Noul` (probability) questions in **<800ms**.
2. **Selective Mounting:** Dynamically generates a session-scoped `.agents/skills.json` whose top-level `exclude` list hides unmatched scanned skill folder names.
3. **Zero-Token General Mode:** If the request is general coding or conversation, every scanned skill folder name is listed in the top-level `exclude` array.
4. **Resilient Lifecycle:** Automatically restores or removes temporary configuration upon exit or interrupt (`Ctrl+C`).
5. **Auto `--effort` Allocation:** Evaluates prompt reasoning depth using TypeSafe's typed `Score` primitive in <400ms, automatically injecting `--effort low|medium|high` into Antigravity CLI while strictly preserving explicit user flags.

---

## 🏛️ Architecture Workflow

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant CLI as agy-smart (Wrapper)
    participant Jev as TypeSafe Jev (System 1)
    participant FS as .agents/skills.json
    participant AGY as Antigravity CLI (System 2)

    User->>CLI: agy-smart -p "optimize my postgresql query"
    CLI->>CLI: Scans local & global skills (54 skills found)
    CLI->>Jev: POST /v1/systemone (54 parallel Noul questions)
    
    alt Skill(s) Match (Noul >= Threshold)
        Jev-->>CLI: [postgresql-optimization: 98%, sql-pro: 97%]
        CLI->>FS: Write top-level exclude for unmatched skill folders
    else General Task / No Match
        Jev-->>CLI: Probabilities < 0.5 (No match)
        CLI->>FS: Write top-level exclude of every scanned skill folder
    else Timeout (>2000ms) / Network Issue
        CLI-->>CLI: Graceful Fallback (Launch agy normally)
    end

    CLI->>AGY: Launch agy.exe with arguments
    AGY->>AGY: Model executes with optimal context window
    AGY-->>User: Streaming response
    AGY-->>CLI: Process exit
    CLI->>FS: Cleanup & restore original skills.json
```

---

## ✨ Features

* **Zero-Dependency Core:** Pure Node.js ESM built on native platform primitives (`fetch`, `child_process`, `loadEnvFile`).
* **Intelligent Model Routing (`--auto-model`) + Auto Expiry Guard:** Maps Jev's effort tier (`low`/`medium`/`high`) to a target model while preserving explicit `--model`/`/model` flags. Automatically checks `agy models` into `models-cache.json` (6-hour TTL), detects new/expired models, ranks capabilities dynamically, and switches away from expired IDs automatically.
* **Vibe vs. Production Profiles (`--profile vibe|prod`):** Non-mutating presets balancing fast exploration (`vibe`) against stricter thresholds and verification/TDD/security skill retention (`prod`).
* **Harness Audit (`--doctor`) & Routing Evals (`--eval`):** Audits Node, `TYPESAFE_API_KEY`, `AGENTS.md`, config validity, placeholder skills, live model expiry, hook registration, and dashboard status; scores golden-set prompts (`evalset.example.json`) on Precision, Recall, F1, Effort Accuracy, General FP Rate, and p95 Latency.
* **Opt-In TTL Routing Cache (`cacheTtlMs`, `--no-cache`):** SHA256-keyed local cache (`router-cache.json`) for sub-10ms repeat routing when enabled (`0` = off by default).
* **Context Compressor & Token Pruner (`--compress`):** Strips non-directive HTML comments, collapses repetitive tool logs, Docker layer downloads, and Node/Python internal runtime stack frames while preserving fenced/inline code blocks verbatim.
* **Hybrid Context-Aware Follow-Up Routing:** Follow-up prompts (`"continue"`, `"fix this"`, `"why"`, etc.) automatically inherit topic context from previous conversation turns to prevent dropping specialized skills during multi-turn coding sessions.
* **Skill Sensitivity Multipliers (`skillWeights`) & Unbiased Auto-Calibration:** Fine-tune sensitivity per skill (`0.1x` to `2.0x`) or auto-calibrate via `POST /api/config/calibrate` using unweighted `rawProbabilities` so weights never compound.
* **Flip7 Light Theme Web Dashboard:** Teal-coral-gold retro-playful Bootstrap 5 dashboard with cream inputs, colored glow elevation, live SSE stream (`/api/events`), latency/efficiency/compressor gauges, compact PiP overlay, and audit table.
* **Accurate Telemetry & Data Integrity:** Atomic `.tmp` + rename writes with corrupt-file backup, `schemaVersion: 2` normalization, zero fake seed data, error rows excluded from savings (`errorCount` tracked), and real excluded-skill token estimates.
* **Localhost-Only Dashboard Security:** Binds strictly to `127.0.0.1` and rejects cross-origin `POST`/`OPTIONS` requests with `403`.
* **Native OS Integration:** Includes native wrappers for PowerShell (`.ps1`), CMD (`.cmd`), and Unix/WSL bash.

---

## 🚀 Installation & Setup

### Prerequisites
* **Node.js** >= v20.6.0 (Native `.env` support required)
* **Google Antigravity CLI** (`agy`) installed
* **TypeSafe API Key** ([Sign up at TypeSafe](https://typesafe.ai))

### 1. Clone & Link Globally
```bash
git clone https://github.com/sarayutbit58/antigravity-systemone.git
cd antigravity-systemone
npm install
npm link
```

### Skill filter file
On a successful CLI route, `agy-smart` writes `.agents/skills.json` at the repository root when the workspace is inside a git or jj repository, otherwise in the current directory. Manifests add to the standard skill folders; they do not replace them. Entry-level `include_only` only narrows what that entry adds. The documented way to hide skills in every location is the top-level `exclude` array ([customization discovery](https://antigravity.google/docs/customization-discovery/)). `agy-smart` writes that array with skill folder names. In matched mode it excludes scanned skills that did not match. In general mode it excludes every scanned skill. Antigravity does not support wildcard exclude patterns such as `.*`. An existing user `skills.json` keeps its other fields when the file is valid JSON; the original file is restored when `agy` exits. In the Antigravity CLI, skills in `~/.gemini/antigravity-cli/skills/` and `~/.gemini/skills/` are not hidden by manifest excludes. The IDE hook does not write this file.

### IDE hook Jev cache
The PreInvocation hook cannot rewrite the prompt. After a successful Jev router and effort call, it stores the result in `$AGY_SMART_HOME/hook-jev-cache.json`, keyed by the prompt Jev actually receives (`enrichShortPrompt`), the skill set, threshold, maxSkills, skillWeights, profile, and preserveQualitySkills. Unused previous context is not part of the key. Entries expire after 6 hours. A later turn with the same inputs reuses that result, skips the Jev HTTP calls, still writes telemetry with `cacheHit: true`, and returns `{}`. Same-turn `alreadyLogged` dedup still skips both Jev and a duplicate telemetry row. Failed Jev results and 200 responses with no answers are not cached. A missing, corrupt, expired, malformed, or unwritable cache file is ignored. This cache is separate from the CLI opt-in `cacheTtlMs` path, which stays off by default.

### Hook command path
`agy-smart` writes an absolute hook command into `~/.gemini/config/hooks.json`. If you register the hook by hand from `hooks.example.json`, replace `/absolute/path/to/antigravity-systemone/hook.mjs` with the real path of `hook.mjs` on your machine. A relative `./hook.mjs` command fails when Antigravity starts the hook from another working directory.

### 2. Configure Your API Key
Copy `.env.example` to `.env` and add your TypeSafe API key:
```bash
cp .env.example .env
```
Inside `.env`:
```env
TYPESAFE_API_KEY=your_typesafe_api_key_here
```

---

## 💻 CLI Usage

Use `agy-smart` exactly as you would use `agy`. Bare `agy-smart -i` or `agy-smart --prompt-interactive` on a terminal with an empty raw prompt opens a numbered skill picker. Enter numbers separated by commas, `all` or an empty line to keep every skill, `none` to hide every skill, or `q` to cancel. Selected names go through the same `.agents/skills.json` exclude list used by Jev routing. `all` and empty Enter both launch `agy` with every skill and do not write `skills.json`. `none` excludes every scanned skill folder. `q` or EOF restores the terminal, skips `skills.json`, skips launching `agy`, and exits 0. Ctrl+C does the same and exits 130. A non-interactive stdin skips the picker and launches `agy`. `-i` with a prompt keeps Jev routing and does not open the picker. If no skills are discovered, the picker is skipped.

```bash
# Interactive mode with a prompt: Jev routes skills as usual
agy-smart -i "Build a responsive React landing page"

# Bare interactive mode: numbered skill picker, then launch agy
agy-smart -i

# Single prompt (Print mode)
agy-smart -p "Optimize my postgresql query with joins"

# Dry-run mode: View Jev's selection without launching agy
agy-smart --dry-run -p "Deploy container to Kubernetes cluster"

# Verbose mode: Inspect Noul probability distribution for every skill
agy-smart --dry-run --verbose -p "Review my GitHub Actions CI workflow"

# Dry-run with bare -i does not open the picker or write skills.json
agy-smart --dry-run -i

# Launch the Web Performance Dashboard
agy-smart --dashboard

# Force prompt/context compression regardless of length
agy-smart --compress -p "debug this long stack trace..."

# Auto-route both model and effort (with live expiry fallback)
agy-smart --auto-model -p "fix typo"

# Use Google SDLC mode profiles (non-mutating)
agy-smart --profile vibe -p "prototype a quick UI"
agy-smart --profile prod -p "harden auth middleware"

# Audit harness health & sync live models cache
agy-smart --doctor
agy-smart --sync-models

# Run golden-set routing evaluation rubric
agy-smart --eval evalset.example.json
```

---

## 📊 Metered Performance Web Dashboard

Launch the built-in real-time dashboard to visualize routing efficiency and token savings:

```bash
agy-smart --dashboard
# or
npm run dashboard
```
Open your browser at **`http://127.0.0.1:3737`**:

* **Flip7 Design System UI:** Retro-playful teal-coral-gold light theme with cream inputs, colored glow shadows, and a compact desktop PiP overlay toggle.
* **Live SSE & Speedometer Gauges:** Real-time Server-Sent Events (`/api/events`) driving latency, skill reduction, and context compressor savings gauges (with automatic 2s polling fallback).
* **Token Savings, OpEx & Cost Estimator:** Calculates real excluded-skill token savings, pruned prompt tokens, and model-routing OpEx savings vs. the frontier baseline, excluding errored router calls (`errorCount`).
* **Interactive Test Bench:** Test prompts (with optional prior context and compression toggle) to inspect live Jev `raw -> weighted` probabilities, effort scores, and token deltas.
* **Skills Matrix & Auto-Calibration:** Adjust per-skill sensitivity sliders (`0.1x`–`2.0x`) or auto-calibrate from empirical `rawProbabilities`.
* **Audit Logs, Filtering & Export:** Normalized `schemaVersion: 2` telemetry table with HTML-escaped rendering, search + status filters (`All` / `Specialized` / `General` / `Error`), `GET /api/export?format=json|csv`, archive rotation (>500 rows → `telemetry-archive-YYYY-MM.jsonl`), and inline offline CSS fallback.
* **Live Ranked Models API:** `GET /api/models/live` (`?refresh=1`) serves the live `agy models` cache, capability rankings, and newly added/expired model diff.

---

## ⚙️ Configuration Reference

Settings can be customized via `~/.gemini/antigravity-cli/agy-smart.config.json` or environment variables:

| Option | Env Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `threshold` | `AGY_SMART_THRESHOLD` | `0.5` | Minimum Noul probability required to load a skill (0.05 to 0.95) |
| `timeoutMs` | `AGY_SMART_TIMEOUT_MS` | `2000` | Maximum wait time for Jev API before falling back to default |
| `maxSkills` | `AGY_SMART_MAX_SKILLS` | `5` | Hard cap on the maximum number of skills loaded per prompt |
| `verbose` | `AGY_SMART_VERBOSE` | `false` | Enable detailed probability bar visualization |
| `skillWeights` | — | `{}` | Per-skill sensitivity multipliers (`0.1` to `2.0`, e.g. `{"docker-expert": 1.3}`) |
| `compressThreshold` | `AGY_SMART_COMPRESS_THRESHOLD` | `200` | Minimum prompt length (chars) before auto-pruning triggers |
| `autoCompress` | `AGY_SMART_AUTO_COMPRESS` | `true` | Enable automatic prompt compression in the CLI. The IDE hook does not rewrite prompts. |
| `autoModel` | `AGY_SMART_AUTO_MODEL` | `false` | Opt-in model routing by Jev effort tier with live expiry fallback |
| `modelRouting` | — | `{ low, medium, high }` | Preferred model IDs per tier (auto-replaced if expired in `agy models`) |
| `profile` | `AGY_SMART_PROFILE` | `"default"` | Google SDLC mode preset: `default`, `vibe`, or `prod` |
| `cacheTtlMs` | `AGY_SMART_CACHE_TTL_MS` | `0` | Opt-in TTL routing cache in ms (`0` = always live; override with `--no-cache`) |
| `port` | `AGY_DASHBOARD_PORT` | `3737` | Local HTTP port for the web dashboard (binds to `127.0.0.1`) |
| — | `AGY_SMART_HOME` | `~/.gemini/antigravity-cli` | Override directory for `telemetry.json`, `models-cache.json`, `agy-smart.config.json`, and `hook-jev-cache.json` |

---

## 🧪 Verification & Tests

Run the built-in test suites:

```bash
# Run CLI & Router unit tests (isolated via AGY_SMART_HOME)
npm test

# Run Web Dashboard API tests
node test-dashboard.mjs

# Run the interactive picker and hook cache checks
node test-interactive-cache.mjs

# Run the headless Chrome dashboard rendering test
npm run test:browser

# Run E2E & adversarial verification suites
node test-e2e.mjs
node test-e2e-compress.mjs
node test-adversarial.mjs
node test-adversarial-stress.mjs
node test-challenger2-adversarial.mjs
node test-empirical-stress.mjs
```

---

## 📚 Documentation

* [Architecture & System Design](ARCHITECTURE.md) - Dual-process cognitive design, Noul questions, turn enrichment, and telemetry internals.
* [Changelog](CHANGELOG.md) - Complete release notes and version history.
* [Contributing Guide](CONTRIBUTING.md) - Development setup, code guidelines, and pull request procedures.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
