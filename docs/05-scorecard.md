# 成绩单（2026-12-01）

> 只记录真实 run。`pass` 以隐藏测试/验收命令为准；失败与无效实验分开写。
> 5 任务评分卡的可执行定义见 `docs/06-scorecard-5.md`（`evals/scorecard-5.json`）。

## 1. 已通过

| 任务 | 类型 | run | attempts | replans | costCNY | 备注 |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| T2 creator-follow-throttle | Java 新行为 | `20261130-101038-98547f` | 1 | 0 | 2.2713 | |
| creator-dm | Java 新功能/新表 | `20261130-125536-59f325` | 1 | 0 | 1.6387 | 12.9 分钟 |
| coinwise transaction summary | Python 新 API | `20261130-140117-735ad7` | 1 | 1 | 1.8841 | 6.7 分钟 |
| T3 contract | 数据任务 | `20261130-155243-fd14f0` | 1 | 0 | 1.7676 | 65 技能 / 1280 docs |
| T3 stranger（不给 selector） | 数据/陌生人视角 | `20261130-161137-aea497` | 1 | 1 | 7.9424 | 靠工件画像 |
| T3 contract + B0 bootstrap | 新行为自证 | `20261130-162959-4c5840` | 1 | 0 | 2.6525 | redGreen=1 |
| coinwise defect（账户余额差额） | defect/遗漏 | `20261130-181912-e2f169` | 1 | 0 | 0.3777 | 50 passed |
| coinwise medium（月报刷新） | medium | `20261130-190512-c3c6c9` | 1 | 0 | 0.2359 | 51 passed |
| coinwise cross-layer（导入一致性） | 跨层 API→service→账户/月报 | `20261130-205128-5ed335` | 1 | 0 | 0.9183 | 2 生产文件 + 1 测试 |
| humanize naturalsize rollover | 陌生仓库/缺陷（Python） | `20261201-091155-f1eae9` | 1 | 0 | 0.5819 | pro planner + flash coder；redGreen=1；709 passed
| pflag dash value | 陌生仓库/缺陷（Go） | `20261201-134448-c358df` | 1 | 0 | 0.9303 | flash coder；redGreen=1；go test 绿 |
| T4 off-by-one | 玩具 | `20251129-120354-96dde5` | - | - | - | 早期未记成本 |
| T5 async-config | 玩具 | `20251129-120459-2e15ab` | - | - | - | 早期未记成本 |

## 2. 跨模块 transfer：2026-12-01 已通过（保留历史失败）

任务：`evals/heldout-coinwise-transfer.json`。  
契约：转账 API、两条流水、余额、幂等键、审计日志、transfers 迁移。

| run | 模型 | 结果 | cost | 说明 |
| :--- | :--- | :--- | ---: | :--- |
| `20261201-083510-9b1ab6` | pro | **pass** | 4.5165 | 8/8 步、113 calls、15.8 分钟；隐藏断言 55 passed |
| `20261130-211857-3001c0` | flash | COMPILE_ERROR | 1.2870 | 5 文件；API 整合失败 |
| `20261130-213842-9c986b` | pro | BUDGET_EXHAUSTED | 3.7931 | 4/6 步；20 分钟时间 |
| `20261130-221045-09cb2a` | pro | SCHEMA_VIOLATION | 3.6900 | 5/8 步；step-6 空 oldText |
| `20261130-223642-b8364a` | pro | BUDGET_EXHAUSTED | 4.3550 | 6/8 步；120/120 模型调用 |
| `20261130-225828-69d87b` | pro | SCHEMA_VIOLATION | 2.1258 | 402 余额不足 |
| `20261130-234520-4aa86f` | pro | COMPILE_ERROR | 5.9853 | 6/8 步；step-7 append 冲突 |

历史失败合计约 **21.24 元**，加本次通过 4.5165，transfer 累计约 **25.76 元**。

当前结论：

- agent 能自己建 model/schema/migration/repository/service/router，并完成路由注册与 bootstrap 红-绿
- 隐藏断言 55 passed，无回归
- 改动面 8 文件（7 生产 + 1 测试）；按人确认的口径（D97）以结构认定跨模块，不再凑 9 文件
- **边界**：CoinWise 内部跨模块已证明；陌生仓库由 humanize naturalsize 单独验证（小型纯 Python 库），仍不能外推大仓库/模糊需求

本次通过前的离线修复（已在 2026-12-01 run 中生效）：

- append 到已有文件时返回 replace 建议（D91）
- plan guard：新 `api/v1/*.py` 必须包含 `main.py` 注册（D91）
- `maxSteps` 不再把 retry 算一步（D89）
- checkpoint/resume（D93）——transfer 未触发；跨层已真实验证
- Alembic model→迁移 guard、契约写进 intent（D94）
- 402 归为 BUDGET_EXHAUSTED（D95）

## 3. 无效实验（不计能力）

跨层导入早期 4 次 run 使用了不存在的 `/api/v1/import...`；实际路由是 `/api/v1/import-export/import`。这些 run 不计入失败分布：

- `20261130-191828-49b57f`
- `20261130-194003-d9e8e8`
- `20261130-195842-2ac1e9`
- `20261130-202217-b94db9`

修正 hidden 路由 + self-check 断言段后，有效 run `20261130-205128-5ed335` pass。

## 4. 已修 harness 缺口

| 决策 | 内容 |
| :--- | :--- |
| D56 | `gitStatus` 不再把 `" M path"` 变成 `"M path"` |
| D68 | bootstrap 测试必须被 verify 实际收集；pytest exit 4 不算红 |
| D70 | bootstrap 测试使用唯一账号，setup 冲突判 INVALID_TEST |
| D71 | bootstrap 阶段只能新建测试/CI，不能改生产代码 |
| D73/D79 | self-check observation 先列失败用例/抽取 FAILURES 段 |
| D74 | PATCH_CONFLICT 回传当前文件内容 |
| D78 | hidden 路由必须从 `include_router` 推导 |
| D86 | 新建文件必须 `create`；replace 必须有非空 oldText |
| D89 | `maxSteps` 只计计划步数，不计重试 |
| D91 | append 冲突给 replace 建议；新 router 必须注册 main.py |

## 5. 已知局限

- **fast 评分卡 4/4（正式 suite）**：defect / medium / 跨层 / 陌生仓库全部 pass，合计 1.6709 元（§4.5）
- **5 任务 4/5**：transfer 当前 commit fail（6/8，async ORM 误用）；历史 pass 保留在 3.22
- 跨层关键修复是加密字段不能用重新加密的值做等值比较；resume 机制已验证
- 陌生仓库只验证了 1 个小型纯 Python 库（humanize）；未覆盖大仓库、复杂依赖、Go/Rust/前端
- 长任务：resume 机制已验证（复用前 4 步、累计成本正确），但还没有一次“中断后续跑最终通过”的 run
- 401/403 等认证错误仍无独立失败码
- 模糊需求（不给显式契约）未验证
- T1 前端不可自动化
- 测试集仍以自建 held-out 为主，不是外部 benchmark

## 6. 离线改进（2026-12-01，未花 API）

| 决策 | 内容 |
| :--- | :--- |
| D93 | checkpoint/resume：每节点写 `runs/<id>/checkpoint.json`；`resume <runId>` / `eval --resume <runId>` 复用工作副本，不重跑已完成步骤；续跑预算按新尝试重置，累计成本仍记账 |
| D94 | plan guard：Alembic 仓库新建 `models/*.py` 必须有迁移；planner 要求把路由/字段/签名等跨文件契约写进 intent |
| D95 | HTTP 402 归为 `BUDGET_EXHAUSTED`，不再伪装 `SCHEMA_VIOLATION`；充值后可直接 resume |

这些都不含 coinwise 专用规则；效果仍需下一次真实 run 验证。

## 7. 下一次 run（只跑一次，失败可续）

前置：

- 充值后余额 ≥ 10 元
- 避开北京时间 9–12 / 14–18 高峰
- `~/coinwise-ai` 工作区干净

```bash
PCT_MODEL_CODER=deepseek-v4-pro \
PCT_MAX_MODEL_CALLS=180 \
PCT_TIMEOUT_MS=1800000 \
PCT_MAX_COST_PER_RUN=8 \
node src/cli.ts eval \
  --tasks evals/heldout-coinwise-transfer.json \
  --task coinwise-transfer-integrity
```

如果停在预算（`BUDGET_EXHAUSTED`），不要再从头跑，直接续：

```bash
PCT_MODEL_CODER=deepseek-v4-pro \
PCT_MAX_MODEL_CALLS=180 \
PCT_TIMEOUT_MS=1800000 \
PCT_MAX_COST_PER_RUN=8 \
node src/cli.ts eval \
  --tasks evals/heldout-coinwise-transfer.json \
  --task coinwise-transfer-integrity \
  --resume <runId>
```

判定：

- pass → 9 文件跨模块证据；进入 5 任务评分卡
- 连续两次续跑仍 fail → 停止 transfer，记录边界，不再重跑

## 8. 当前代码

```
267 tests pass
tsc exit 0
commit 90c885e + 正式 fast suite 4/4
```
