# agy-smart: Data Accuracy & Integrity

## Goal
Make sure telemetry is never lost or polluted, and that every number on the dashboard (savings, cost, latency, calibration) reflects what actually happened.

## Why (evidence found while planning)
- **Data loss happened today:** `telemetry.json` went from **364 entries to 3**. `saveTelemetry()` reads, changes, and rewrites the file with no protection. When a read fails, `getTelemetry()` returns `[]`, so the next write replaces the whole history. Three things write to this file at the same time: the hook, the CLI, and the dashboard (PID 4556). `test-e2e.mjs` also writes `[]` to the **real** file during its Tier 2.1 test.
- **Tests write into real data:** `test-dashboard.mjs` POSTs `/api/test` against the real telemetry file. The `run-… "continue"` entry now in your history came from a test.
- **Failed runs count as savings:** when Jev times out, `matchedSkills=[]` is logged as `general_mode` with full savings. In reality agy launched with all skills, so nothing was saved.
- **Calibration feeds on itself:** the stored `probabilities` already include the weight multiplier, and `calibrateSkills()` adjusts weights based on those already-weighted values. Each calibration pushes weights further in the same direction.
- **Fixed guesses:** savings assume a flat 60 tokens per skill. The trend chart's y-axis is hard-coded to `maxTok = 3300`. The 3 fake `seed-*` rows are counted in the metrics. Model and cost fall back to `gemini-3-8-flash` when the real model is unknown.
- **Anyone can change the data:** the server listens on all interfaces (`::`) and sends `Access-Control-Allow-Origin: *`. Any web page or LAN host can POST `/api/clear` or `/api/config`.

## Tasks
- [x] **1. Safe writes:** in `dashboard.mjs`, change `saveTelemetry`/`getTelemetry` (and `saveConfig` in `index.mjs`) to write a `.tmp` file and then `fs.renameSync` it into place. If the JSON fails to parse, copy the file to `telemetry.corrupt-<ts>.json` and **skip the write**, so the history is never replaced with `[]`. → Verify: 3 child processes × 50 `saveTelemetry` calls end with exactly 150 entries and no corrupt file.
- [x] **2. Keep tests away from real data:** make `TELEMETRY_PATH` and `CONFIG_PATH` read an `AGY_SMART_HOME` env var. Each `test*.mjs` sets it to a temp dir, and the backup/restore code in `test-e2e*.mjs` is removed. → Verify: the SHA256 of the real `telemetry.json` and `agy-smart.config.json` is the same before and after running all 9 suites.
- [x] **3. Remove fake data:** stop seeding in `getTelemetry()` and drop `seed-*` rows when loading. → Verify: with an empty `AGY_SMART_HOME`, `/api/metrics` returns `totalRequests: 0`.
- [x] **4. Errors are not savings:** add one helper, `computeSavings(skills, result)` in `index.mjs`. It returns `0` when `result.error` is set. Use it in `run()`, `hook.mjs` and `/api/test`. `calculateMetrics` leaves error rows out of the savings, general-mode count and average latency, and reports a new `errorCount`. → Verify: a fixture with 1 error row gives savings 0 and `errorCount: 1`.
- [x] **5. Real token estimates:** inside `computeSavings`, add up `estimateTokens(name + description)` for each skill that was excluded, instead of `× 60`. → Verify: a unit check confirms the savings equal the hand-computed total for a 3-skill fixture.
- [x] **6. Calibrate on raw probabilities:** all 3 writers also store `rawProbabilities`, and `calibrateSkills()` uses those when present. → Verify: a skill with weight 2.0 and raw probability 0.4 gets no further boost.
- [x] **7. Consistent records:** add `schemaVersion: 2` to new entries, and add one `normalizeEntry()` that `calculateMetrics` uses instead of its scattered fallbacks. Compute the average savings % with each log's own `totalSkills`, and set the trend chart's `maxTok` from the data. → Verify: a fixture mixing 54- and 58-skill logs gives the hand-computed %.
- [x] **8. Correct model attribution:** in the CLI and hook, use the `--model` flag or `/model` first, then `detectActiveModelRealtime()`, then `"unknown"`, which is shown as "Unknown model" with no cost estimate. → Verify: `--dry-run` with no model logs the active transcript model, not `gemini-3-8-flash`.
- [x] **9. Lock down the dashboard:** use `server.listen(port, "127.0.0.1")`. Reject POSTs whose `Origin` is not `http://localhost:<port>` or `http://127.0.0.1:<port>` (403), and drop the `*` CORS header. → Verify: `curl -X POST -H "Origin: http://evil.test" :3737/api/clear` returns 403, and `Get-NetTCPConnection -LocalPort 3737` shows only `127.0.0.1`.
- [x] **10. Final check:** run `node --check` on the 3 files, then all 9 test suites, then a live `agy-smart --dry-run -p "optimize postgresql"`, then restart `--dashboard` and check by hand that the gauges match `/api/metrics`. → Verify: all suites pass, the real data hashes are unchanged, and the dashboard numbers match.

## Done When
- [x] Concurrent writers and test runs can never shrink or pollute the real telemetry.
- [x] Savings, cost, latency and calibration on the dashboard can be recomputed by hand from `telemetry.json`.

## Notes
- **Order:** do 1 → 2 first; they stop further damage. Tasks 4–7 share `computeSavings` and `normalizeEntry`, so do them in sequence. Tasks 8 and 9 don't depend on anything else.
- The 361 lost entries can't be recovered: there was no backup. Task 1 prevents this from happening again.
- Existing rows stay readable: `normalizeEntry` handles v1 rows, but their savings can't be corrected after the fact, so they are flagged as `legacy` and not "fixed".
- Kill the old dashboard process (PID 4556) before starting work. It is a 3rd concurrent writer running the old code.
