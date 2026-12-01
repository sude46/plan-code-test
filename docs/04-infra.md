# 基础设施验收单

> 只记「可验证」的状态。每项都有测试或可执行命令；状态只有 done / gap。

## 1. 已完成

| 模块 | 验证 |
| :--- | :--- |
| 协议 schema / 15 个 FailureCode / 3 个 WarningCode | `test/protocol.test.ts` |
| 零配置、自动探测 verify、key（env / `--api-key-file` / `--api-key-env`）、key 权限 | `test/config.test.ts`、`test/verify-detect.test.ts` |
| 工作区 isolated/branch、脏工作区拒绝、commit/reset | `test/workspace.test.ts` |
| 读写工具：白名单、append 跟踪、按行改、py/js lint、命令白名单+超时+杀进程组 | `test/fs.test.ts`、`test/exec.test.ts` |
| 上下文：token 估算、预算裁剪、inventory、repo map | `test/context.test.ts`、`test/inventory.test.ts` |
| 事件日志：jsonl/seq、warning/script_run、replay/report/list | `test/log.test.ts`、CLI |
| 状态机：错误码单一路由、增量修复、重规划从最后成功步、H1 保留 | `test/state.test.ts`、`test/orchestrator.test.ts` |
| 红-绿 bootstrap | `test/orchestrator.test.ts` |
| generate：两级命令、沙箱、diff⊆outputs、断网 fail-closed、脚本快照 | `test/script.test.ts` |
| 成本：按模型 token、官方单价、`costCNY`、`maxModelCalls`/`maxCostPerRun` | `test/pricing.test.ts` |
| 评测：任务清单、隐藏断言、基线检查、难度分层 | `evals/`、`src/graph/eval.ts` |
| `needMoreInfo` 正文进 retry/replan | `test/orchestrator.test.ts` |

验收命令：

```bash
npm test           # 160 pass
npx tsc --noEmit
```

## 2. 未完成（按优先级）

### G1. coder 自检闭环（进行中：接口、`self_check`/`authorize` 事件已加，循环未接）

现状：coder 一次交 `edits`，harness 落盘后跑整步验收；失败只能整步重试。

目标：改 → 跑目标检查 → 看错误 → 再改，最多 2 轮，然后才进入正式验收。

实现要点：

- `CoderSession`：`next(observation?) → { edits, done, needMoreInfo }`；
- harness 每轮：应用 edits（沿用 guard/tracking）→ 跑检查命令 → 把 stdout 摘要作为下一轮 observation；
- 检查命令收窄：Java `mvn -q -o -pl backend -Dtest=<新测试类> test` 或 `compile`；TS `tsc --noEmit`；Python `pytest -k <用例>`；
- 新增事件 `self_check { stepId, command, exitCode, outputSummary }`；
- 预算：每步最多 2 次自检，计入 `maxModelCalls` / `maxCostPerRun`；
- 失败信息必须回给 coder，不能只写日志。

### G2. Java 写入时 lint

现状：`.py` / `.js` 有语法守卫，`.java` 没有；编译错要等 90 秒的 `mvn test`。

目标：写入 `.java` 后做一次快速检查（`javac` 单文件不可行，至少用 `mvn -o -q compile` 或 `-Dtest` 目标测试）。

### G3. checkpointer

现状：LangGraph 没挂 checkpointer，不能宣称“中途恢复”。

目标：接入后才有“从第 N 步恢复”的能力；未接入前文档不写“可恢复”。

### G4. 任务结果

| 任务 | 状态 |
| :--- | :--- |
| T2 | pass（真实 run `20261130-101038-98547f`，attempts=1、replans=0、cost=2.2713） |
| creator-dm | pass（真实 run `20261130-125536-59f325`，attempts=1、replans=0、cost=1.6387） |
| coinwise held-out | pass（真实 run `20261130-140117-735ad7`，attempts=1、replans=1、cost=1.8841；`evals/heldout-coinwise.json`） |
| T4/T5 | pass（真实 run） |
| T3 held-out | pass（真实 run `20261130-155243-fd14f0`，attempts=1、replans=0、cost=1.7676；65 条技能、1280 docs、隐藏测试 24 项全过） |
| T3 stranger（不给 selector） | pass（真实 run `20261130-161137-aea497`，attempts=1、replans=1、cost=7.9424；靠工件画像发现 `.skill-name/.skill-desc`） |
| T3 contract + B0 bootstrap | pass（真实 run `20261130-162959-4c5840`，hasBootstrap=true、redGreen=1、cost=2.6525；bootstrap 覆盖 16 页技能/doc_id/幂等契约） |
| coinwise defect（账户余额差额） | pass（真实 run `20261130-181912-e2f169`，bootstrap 在 tests/integration、redGreen=1、cost=0.3777；50 passed） |
| coinwise medium（月报刷新） | pass（真实 run `20261130-190512-c3c6c9`，attempts=1、replans=0、cost=0.2359；51 passed） |
| coinwise cross-layer（导入一致性） | pass（有效 run `20261130-205128-5ed335`，cost 0.9183、50 passed；实际 2 生产文件 + 1 测试，不是 ≥9 文件） |
| coinwise 跨模块 transfer | **通过**（pro run `20261201-083510-9b1ab6`：8/8 步、113 calls/15.8 分钟/4.5165；隐藏断言 55 passed；改动面 8 文件） |
| 陌生仓库 humanize naturalsize | **通过**（pro planner + flash coder，run `20261201-091155-f1eae9`：16 calls/1.57 分钟/0.5819；bootstrap redGreen=1；709 passed） |
| T1 | 未通过：不可自动化 |

## 陌生仓库工具链

- humanize（Python）：`/home/ubuntu/humanize-foreign/.venv`（pytest/freezegun/babel）。
- pflag（Go）：`/home/ubuntu/.local/go/bin/go`（1.23.5；go.mod 1.12，无外部依赖）。
  跑 pflag eval 时需要 `PCT_SELF_CHECK_COMMAND="/home/ubuntu/.local/go/bin/go test -run '^$' ./..."`，因为 `go` 不在默认 PATH。
