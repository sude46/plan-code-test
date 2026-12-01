# pct — plan-code-test

> A task-scoped coding agent: give it a repository and a verifiable task; it plans, edits code, runs tests, retries, and leaves a replayable run log.

[中文说明](README.zh-CN.md)

[![CI](https://github.com/sude46/plan-code-test/actions/workflows/ci.yml/badge.svg)](https://github.com/sude46/plan-code-test/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Status:** reference implementation. The results below are on tasks maintained in this repository; this is not a general SWE benchmark. See [Results](#results) and [Limitations](#limitations).

## What it is

`pct` takes:

- a real repository,
- a task description (defect, feature, data task, …),
- a verification command that is green on the baseline,

and runs a bounded agent loop:

```
plan → code → test → done / retry / replan / failed
```

Every step is written to `runs/<runId>/run.jsonl`; the work copy is kept under `runs/<runId>/work`. Nothing is merged back automatically.

## What it is not

- Not a completion tool or a chat UI.
- Not an HTTP service, database, or multi-tenant platform.
- Not a proven general-purpose SWE agent. It is evaluated on a small, self-maintained set of held-out tasks.

## Features

- **Planner / coder / tester** built on LangGraph (`StateGraph`).
- **Tool-using coder** with guardrails: authorized files, test-file protection, exact-match edits.
- **Bootstrap red-green**: the agent writes a test, proves it fails on the baseline, then implements.
- **Failure codes**: bounded retries and replans; no string matching for failure classification.
- **Checkpoint / resume**: long runs can continue from the last completed step.
- **Debugger**: on failure, localizes suspect files and auto-authorizes them.
- **Contract ledger**: steps declare `provides` / `consumes`; conflicts and ordering are validated.
- **Test review**: catches over-specified bootstrap tests and missing requirement coverage.
- **Re-bootstrap**: one controlled rewrite when only the agent's own new tests are failing.
- **No-progress guard**: stops after repeated identical failures.
- **Replay / patch / PR**: `run.jsonl` replay, unified diff export, Markdown PR text.
- **Multi-language**: TypeScript, Java, Python, Go.

## Requirements

- Node.js **24+** (the repo runs `.ts` directly; there is no build step).
- Git.
- npm.
- A DeepSeek-compatible API key for real runs. Unit tests need no key.

## Quick start

```bash
npm install
npm test
npx tsc --noEmit
```

Set a key (either an environment variable or a key file outside the repo, mode `600`):

```bash
export DEEPSEEK_API_KEY=sk-...

# or:
export PCT_API_KEY_FILE_PLANNER="$HOME/.config/pct/deepseek.key"
export PCT_API_KEY_FILE_CODER="$HOME/.config/pct/deepseek.key"
```

Run the agent on a bundled failing fixture. The script copies the fixture into a temporary git repo, so `--repo` points at a real repository:

```bash
bash scripts/demo-off-by-one.sh
```

Or point it at your own repo:

```bash
node src/cli.ts run \
  --repo /path/to/your/repo \
  --task-file ./task.md \
  --mode isolated
```

Inspect the run:

```bash
node src/cli.ts report <runId>
node src/cli.ts replay <runId>
node src/cli.ts patch <runId>    # unified diff
node src/cli.ts pr <runId>       # Markdown PR text (secrets redacted)
```

Optional: `npm link` installs the `pct` command, so you can use `pct run ...`.

## Commands

| Command | Purpose |
| :--- | :--- |
| `run --repo <path> --task <text>` | Plan, code, test, retry |
| `run ... --task-file <path>` | Read the task from a file |
| `resume <runId>` | Continue a failed/interrupted run from its checkpoint |
| `replay <runId>` | Render the event log |
| `report <runId>` | Markdown report with verdict, cost, tests |
| `patch <runId>` | Unified diff from baseline to HEAD |
| `pr <runId>` | PR description (cost, diff stat, commands, redacted secrets) |
| `init --repo <path>` | Write `.pct.json` (verify / self-check) |
| `list` | List runs with verdict, cost, failure reason |
| `doctor [--repo <path>]` | Preflight: Node, git/worktree, `.pct.json`, verify, API key, runs dir |
| `eval --tasks <file>` | Run a task set; `--resume <runId>` continues one task |

## Demo

A real transcript from a local run (`runs/` is gitignored):

```text
$ pct report 20261201-153019-17951c
- verdict: pass
- attempts: 1 / replans: 0
- cost: 13.5670 元, calls: 167, tokens: 1304835
- duration: 34.0 分钟

$ pct patch 20261201-153019-17951c | head -5
diff --git a/backend/alembic/versions/0002_transfer.py ...
+"""create transfers table
...
```

For a live demo without spending a model call, use `pct replay <runId>` / `pct report <runId>` on an existing run. For a real run, use the fixture command in Quick start.

## Per-repo config

Put a `.pct.json` at the target repo root:

```json
{
  "verify": "npm test",
  "selfCheck": "npx tsc --noEmit",
  "limits": { "maxSteps": 10, "maxModelCalls": 150 }
}
```

- Allowed: `verify`, `selfCheck`, `limits`.
- **Not allowed:** models, base URLs, API keys. A target repo must not be able to change the model endpoint or inject credentials.
- Precedence: defaults < project config < repo config < local config < environment < CLI.
- `run` reads it automatically. `eval` uses the task definition's `verify` so a task set cannot be silently changed by a repo.

`pct init --repo <path>` writes one for you.

## How it works

```mermaid
flowchart TD
  START([START]) --> plan[plan]
  plan -->|plan ok| code[code / generate]
  code --> test[test]
  test -->|pass| done([done])
  test -->|test/compile fail| code
  code -->|structural fail| plan
  test -->|structural fail| plan
  code -->|budget / attempts| failed([failed])
  test -->|budget / attempts| failed
```

```
START → plan → code ──→ test ──→ done
          │       │        │
          │       └─ retry ┘
          └──────── replan ──────┘
```

- **Planner** returns strict JSON: steps, files, `provides` / `consumes`, budgets.
- **Coder** edits files through a tool loop; every edit goes through the guard.
- **Tester** runs only the configured verification command.
- **Guardrails**: test-file hashes are frozen after bootstrap (`H0` / `H1`); changing them fails with `TEST_TAMPERED`.
- **Isolation**: `--mode isolated` clones the repo into `runs/<runId>/work`; the original repo is untouched. `--mode branch` uses `pct/<runId>` for your own repos.
- **Auxiliary roles**: a debugger localizes failures, a reviewer checks bootstrap tests. Both are budget-gated.
- **Checkpoint**: `runs/<runId>/checkpoint.json` is written after every graph node.

## Results

Tasks in `evals/` (self-maintained held-out tests):

| Task | Type | Result | Cost |
| :--- | :--- | :--- | ---: |
| coinwise account balance | defect | pass | 0.38 CNY |
| coinwise monthly report | medium | pass | 0.24 CNY |
| coinwise CSV import | cross-layer | pass | 0.93 CNY |
| coinwise transfer | cross-module | pass (fresh + resume) | 13.57 CNY |
| humanize naturalsize | foreign repo (Python) | pass | 0.35 CNY |
| pflag dash value | foreign repo (Go) | pass | 0.93 CNY |

Latest fast suite (4 tasks, same commit/config): **4/4**, 2.14 CNY.

**Caveats:** transfer was completed on an earlier harness revision; a strict same-commit 5/5 was not rerun. These are single runs, not a variance benchmark. Held-out tests are included in `evals/`; if you use this repo as a benchmark, move them out first.

## Safety model

- The agent works on an isolated clone by default.
- It can only edit files authorized for the current step.
- Existing test files cannot be modified; the agent's own tests are frozen after bootstrap.
- Repository config cannot set models or credentials.
- API keys live outside the repo; `runs/` is gitignored.

## Limitations

What is intentionally **not** implemented, and the condition for starting it, is tracked in [docs/10-roadmap.md](docs/10-roadmap.md).

- Single-run results; variance is not measured.
- Large repositories (>500 files) are not validated; the context index is still heuristic.
- Vague requirements are only partially handled (test review, not a full requirements ledger).
- The cross-module task is expensive and may need resume.
- No external benchmark; no frontend/browser tasks.

## Project layout

```
src/protocol   zod schemas and types
src/state      LangGraph state and counters
src/graph      planner/coder/tester nodes, guards, checkpoint, eval
src/roles      planner, coder, debugger, reviewer adapters
src/context    inventory, ranking, schema/artifact indexes, repo config
src/tools      file tools, command execution, guards
src/log        jsonl events, redaction
test/          node:test unit tests (scripted LLM, no API key)
fixtures/      small repos used by tests and the quick start
evals/         held-out task definitions
docs/          criteria, design, decisions, results, final report
runs/          gitignored run artifacts
```

## Docs

- [docs/01-criteria.md](docs/01-criteria.md) — what counts as success
- [docs/02-design.md](docs/02-design.md) — mechanism and state machine
- [docs/03-decisions.md](docs/03-decisions.md) — implementation decisions
- [docs/03-eval.md](docs/03-eval.md) — evaluation log
- [docs/05-scorecard.md](docs/05-scorecard.md) — scorecard
- [docs/06-scorecard-5.md](docs/06-scorecard-5.md) — 5-task suite definition
- [docs/07-final-report.md](docs/07-final-report.md) — final report
- [docs/08-scope.md](docs/08-scope.md) — supported scope and non-goals
- [docs/09-case-study.md](docs/09-case-study.md) — real success/failure postmortems
- [docs/10-roadmap.md](docs/10-roadmap.md) — not implemented, non-goals, start criteria
- [CHANGELOG.md](CHANGELOG.md) — release notes
- [docs/99-failure-case.md](docs/99-failure-case.md) — real failure cases

## Contributing

- Node 24, npm; keep the runtime dependency whitelist at four packages.
- Add a scripted test for every behavior change; no API key in tests.
- Run `npm test` and `npx tsc --noEmit` before opening a PR.
- Keep changes generic; avoid task-specific rules.

## License

MIT © sude46. See [LICENSE](LICENSE).
