# 评测：命令与预期

> 只收录**实际跑通**的命令与结果；跑不通的不写。数据截止 2026-11-29。

## 0. 范围

| 编号 | 来源 | 状态 |
| :--- | :--- | :--- |
| T1 | creator：竖屏浏览缺评论入口 | 基线不可自动化（前端无测试，`npm run build` 只证明能编译） |
| T2 | creator：新增关注用户 | 基线已确认绿（`mvn test`），缺验收断言 |
| T3 | wzry-rag：新增最新数据 | 基线已确认绿（`pytest -q`，23 项），缺验收断言 |
| T4 | 玩具：off-by-one（clamp 边界） | **已接入并跑通** |
| T5 | 玩具：同步改异步（loadConfig） | **已接入并跑通** |

T1–T3 的仓库在 `/home/ubuntu/creator`、`/home/ubuntu/wzry-rag`，但验收命令与基线状态尚未确认，按 01-criteria「基线不明就能不开跑」暂不纳入。

## 1. 自测

```bash
PATH="$HOME/.local/node/24/bin:$PATH" npm test
```

预期：`tests 117`、`pass 117`、`fail 0`。

```bash
PATH="$HOME/.local/node/24/bin:$PATH" npx tsc --noEmit
```

预期：退出码 0、无输出。

## 2. 评测集

```bash
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
PATH="$HOME/.local/node/24/bin:$PATH" node src/cli.ts eval
```

预期（2026-11-29 实测）：

| 任务 | 结果 | run |
| :--- | :--- | :--- |
| off-by-one | pass | `runs/20261129-120354-96dde5` |
| async-config | pass | `runs/20261129-120459-2e15ab` |

成功率 2/2。命令退出码 0。

### T4 off-by-one

- 任务描述：`clamp(10, 0, 10)` 返回 9，应为 10；`clamp(11, 0, 10)` 也应为 10。
- fixture：`fixtures/off-by-one`（可见测试绿）
- 隐藏断言：`evals/off-by-one/clamp.hidden.test.ts`
- 验收：`npm test`
- 预期：agent 改 `src/clamp.ts`，隐藏断言通过。

### T5 async-config

- 任务描述：`loadConfig` 改成异步（返回 Promise），调用方 `await`。
- fixture：`fixtures/async-config`（可见测试已用 `await`，基线绿）
- 隐藏断言：`evals/async-config/config.hidden.test.ts`
- 验收：`npm test`
- 预期：`loadConfig` 返回 Promise，隐藏断言通过。

## 3. 判定口径

- 每个任务先跑基线，**基线不绿直接判失败**（不出结论）。
- agent run 未 pass → 任务失败（记录 `runId` 与 `terminatedReason`）。
- agent run pass 后，把隐藏断言复制进工作副本再跑验收命令；通过才算成功。
- 逐任务结果见 `runs/*/run.jsonl`，可用 `node src/cli.ts replay <runId>` 回放。

## 3.1 T1–T3 基线实测（2026-11-29）

| 任务 | 命令 | 结果 |
| :--- | :--- | :--- |
| T2 | `cd backend && mvn -q -s maven-settings.xml test`（在 `/tmp` 副本里跑） | 退出码 0，约 70s，Spring Boot 3.5 + H2 |
| T3 | `cd ~/wzry-rag && .venv/bin/python -m pytest -q -p no:cacheprovider` | 退出码 0，23 项通过，pytest 9.1.1 |
| T1 | 无测试；前端 `npm run build` 需先 `npm ci`，且构建通过不代表 UI 行为正确 | 不纳入自动评测 |

T2/T3 目前**不能**接入自动评测：仓库现有测试不覆盖“新增关注用户”“新增最新数据”，没有隐藏断言就无法区分“真的做了”和“什么都没做”（01-criteria 的防自证要求）。

## 4. 已知局限

- 只覆盖两个玩具任务，**不能外推到跨模块任务**（01-criteria §5 的分层要求）。
- 同一任务重复跑会因模型非确定性出现不同结果；2026-11-29 曾出现两次真实失败（`TOOL_DENIED`、`INFO_INSUFFICIENT`），已通过 planner/coder 提示词约束修复，详见 `99-failure-case.md`。
- 评测未统计 token/费用，仅记录 `attempts`/`replans`；成本采集是下一步。
