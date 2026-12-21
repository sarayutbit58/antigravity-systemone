# agy-smart + --dashboard: Google SDLC Enhancement Plan (v1.5.0)

## Goal
Evolve `agy-smart` from a skill filter into a full **Google SDLC Agentic Engineering Harness** — adding intelligent multi-model routing, rubric-based routing evals, harness health diagnostics, and an SDLC OpEx/Economics dashboard, with zero runtime dependencies.

## Source Alignment (`Google-SDLC.pdf`, May 2026)
- **Harness Effect & Config Failures (p. 31, 43):** Most agent failures are configuration/context failures → `--doctor` harness audit.
- **Set the Bar at the Eval (p. 44):** Demo ≠ reliability → `--eval` golden-set rubric runner.
- **Intelligent Model Routing & OpEx Economics (p. 39–42):** Route deterministic tasks to fast/cheap models and complex tasks to frontier models; track OpEx savings → `--auto-model` + OpEx breakdown in `--dashboard`.
- **Vibe vs. Production Discipline (p. 31, 45):** Explicit exploration vs. production posture → `--profile vibe|prod`.

## Tasks
- [x] **1. Connect local folder to Git (`origin/main`):** Initialize `.git` in `C:\Users\mini_\agent-tools\agy-smart`, link `https://github.com/sarayutbit58/antigravity-systemone.git`, and align cleanly with `origin/main` so local and GitHub never drift. → Verify: `git status -sb` shows `## main...origin/main` clean.
- [x] **2. Intelligent Model Routing (`index.mjs`, `agy-smart.schema.json`):** Add opt-in `autoModel` + `modelRouting: { low, medium, high }` (default `low: "gemini-3-8-flash"`, `medium: "gemini-3-1-pro"`, `high: "claude-opus-4-6"`) and `--auto-model` flag that injects `--model <routed>` from Jev's effort score while strictly preserving explicit user `--model`/`/model` flags. → Verify: `agy-smart --dry-run --auto-model -p "fix typo"` injects `--model gemini-3-8-flash`, while `--model claude-sonnet-4-6` is untouched.
- [x] **3. Vibe vs. Production Profiles (`index.mjs`):** Add `--profile vibe|prod` (and `profile` in config): `vibe` uses fast/low-ceremony defaults (relaxed threshold, flash model cap), while `prod` enforces stricter threshold and preserves verification/security/TDD skills on code-change prompts. → Verify: unit test confirms `resolveProfile("vibe")` vs `resolveProfile("prod")` adjusts effective routing config without mutating saved config.
- [x] **4. Harness Health Audit (`agy-smart --doctor`, `index.mjs`):** Print a structured check of Node version, `TYPESAFE_API_KEY`, `AGENTS.md` presence, config schema validity, placeholder/noisy skill descriptions, hook registration (`~/.gemini/config/hooks.json`), and live `http://127.0.0.1:3737` status. → Verify: `agy-smart --doctor` exits 0, flags any missing/noisy harness item, and never spawns `agy`.
- [x] **5. Golden-Set Routing Eval Runner (`agy-smart --eval`, `index.mjs`, `evalset.example.json`):** Add a zero-dependency `--eval [path]` command that runs labeled prompts against `queryJevRouter` + `inferEffortLevel` and scores a rubric: skill Precision, Recall, F1, Effort Accuracy, False-Positive General Rate, and p95 Latency (exit non-zero if below min thresholds). → Verify: `agy-smart --eval evalset.example.json` prints the rubric table and exits 0 on pass / 1 on threshold breach.
- [x] **6. Opt-In TTL Routing Cache (`index.mjs`):** Add `cacheTtlMs` (default `0` = off) + `--no-cache` keyed by `sha256(prompt + skillsHash + threshold + maxSkills + weightsHash)` to eliminate redundant Jev calls on identical turns. → Verify: two identical `--dry-run` calls with `AGY_SMART_CACHE_TTL_MS=60000` show `<10ms` on the second run.
- [x] **7. SDLC OpEx Economics, Audit Filtering & Export (`dashboard.mjs`):**
  - Show **OpEx Savings Breakdown** (Skill Filtering + Context Pruning + Model Routing delta vs. frontier baseline) and `errorCount` badge.
  - Add Audit Log search + status filter (`All` / `Specialized` / `General` / `Error`), `raw -> weighted` probability pairs in Live Bench, `autoCompress`/`autoModel`/`cacheTtlMs` in the Flip7 Settings modal, `GET /api/export?format=json|csv`, archive rotation (>500 rows → `telemetry-archive-YYYY-MM.jsonl`), and inline offline CSS fallback.
  → Verify: `GET /api/export?format=csv` returns `200` `text/csv`, filtering by `Error` isolates error rows, and 505 writes in temp `AGY_SMART_HOME` archive 5 rows.
- [x] **8. Full Verification, Docs & Release (`v1.5.0`):** Add unit/API checks for Tasks 2–7; run `node --check` + all test suites in isolated `AGY_SMART_HOME`; verify real `telemetry.json` and `agy-smart.config.json` SHA256 hashes are unchanged; update `README.md`, `ARCHITECTURE.md`, `CHANGELOG.md`, `package.json` (`1.5.0`), and push `main` + `v1.5.0` tag. → Verify: all suites pass, real data hashes match, and `v1.5.0` is live on GitHub.

## Done When
- [x] `agy-smart` routes both **skills** and **models** by complexity, supports `vibe|prod` profiles, audits its own harness (`--doctor`), and gates routing quality with rubric-scored evals (`--eval`).
- [x] `--dashboard` reports full SDLC OpEx savings, filters/exports telemetry cleanly, archives old runs, and renders offline.
- [x] Zero new npm dependencies; all tests pass without touching real user telemetry/config.

## Notes
- **Order:** Task 1 first so all work commits directly in `C:\Users\mini_\agent-tools\agy-smart`. Tasks 2–6 (`index.mjs`) and Task 7 (`dashboard.mjs`) can proceed cleanly in sequence or parallel.
- Keep `MODEL_PRICING_CATALOG` at 7 entries and `.pip-overlay` at `290px` `border-box` so all existing E2E and adversarial tests remain 100% green.
- `autoModel` and `cacheTtlMs` default to off (`false` / `0`) so existing CLI behavior and live-only tests stay backward compatible.
