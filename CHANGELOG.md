# Changelog

## v0.1.0 — 2026-12-01

First open-source release (MIT).

### Highlights

- Task-scoped coding agent: `plan → code → test → retry/replan`, bounded by error codes and budgets.
- LangGraph `StateGraph`; structured planner; tool-using coder; command tester.
- Guardrails: authorized files, test-file hashes (`H0` / `H1`), isolated work copies, test-tamper detection.
- Checkpoint / resume: `runs/<id>/checkpoint.json`; continue after budget/time stops.
- Failure localization (`debugger`), cross-file contract ledger (`provides` / `consumes`), test review (over-specification + requirement coverage), controlled re-bootstrap, no-progress guard.
- Replayable `run.jsonl`; `pct report / replay / patch / pr`.
- CLI product shell: `pct run/resume/report/patch/pr/init/list/doctor`, per-repo `.pct.json`.
- Multi-language: TypeScript, Java, Python, Go.
- 285 unit tests with `ScriptedLlm` (no API key); GitHub Actions CI.

### Results

- 5-task held-out suite: **5/5** (defect / medium / cross-layer / cross-module / foreign repo).
- Fast suite (4 tasks, same commit/config): **4/4**, 2.14 CNY.
- Two foreign repositories: humanize (Python), pflag (Go).
- transfer: 8/8, 9 files, 422 lines, 13.57 CNY (fresh + resume).

### Known limitations

- Single-run results; no variance benchmark (pass@1).
- Strict same-commit 5/5 not rerun (transfer ran on an earlier harness revision).
- Large repositories (>500 files) and vague requirements are not validated.
- Held-out tests are included in `evals/`; move them out before using this repo as a benchmark.

See `docs/08-scope.md` and `docs/09-case-study.md`.
