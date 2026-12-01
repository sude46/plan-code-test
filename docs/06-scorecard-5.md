# 5 任务评分卡（执行定义）

> 目的：固定 5 类任务，任何 agent 改动后能用同一套题复跑，回答一个问题——
> **这版 agent 还能在无人介入下自己做对、且不破坏现有测试吗？**

## 1. 任务集

可执行定义：`evals/scorecard-5.json`（5 个 task 合并，一次 eval 可跑完）。

| # | id | 类型 | 仓库 | 主要难点 | 隐藏断言 |
| ---: | :--- | :--- | :--- | :--- | :--- |
| 1 | `coinwise-account-balance-update` | 缺陷/遗漏 | coinwise | 编辑金额时按差额调整关联账户余额 | `evals/coinwise/test_account_balance_update_hidden.py` |
| 2 | `coinwise-report-freshness` | 中等 | coinwise | 月报不能读旧缓存，删除交易不统计 | `evals/coinwise/test_report_freshness_hidden.py` |
| 3 | `coinwise-import-consistency` | 跨层 | coinwise | CSV 导入 → 余额/月报；重复导入不重复记账 | `evals/coinwise/test_import_consistency_hidden.py` |
| 4 | `coinwise-transfer-integrity` | 跨模块 | coinwise | 6 层链路 + 幂等键 + 审计 + 迁移 | `evals/coinwise/test_transfer_hidden.py` |
| 5 | `humanize-naturalsize-rollover` | 陌生仓库/缺陷 | humanize | 单位边界四舍五入进位（无 web/DB） | `evals/humanize/test_naturalsize_hidden.py` |

选型满足 `docs/01-criteria.md` §5：全部有可执行验收命令、基线为绿、至少 3 道来自真实项目、至少 1 道缺陷类。

## 2. 判定口径

每个任务独立判定，全部满足才算该任务通过：

1. agent run 自身 `verdict=pass`（验收命令退出码 0、失败用例 0）
2. eval 复制隐藏断言后再跑验收，仍通过
3. 已有测试文件哈希全程不变（H0 / H1；由 harness 强制）
4. 全程无人工编辑
5. 记录 attempts / replans / costCNY / elapsed；`attempts>1` 允许，但报告必须标注

评分：**通过任务数 / 5**。任何一项失败，写清失败码（枚举）与阶段。

## 3. 怎么跑

### 全量（推荐；transfer 必须 pro）

```bash
PCT_MODEL_CODER=deepseek-v4-pro \
PCT_MAX_MODEL_CALLS=180 \
PCT_TIMEOUT_MS=1800000 \
PCT_MAX_COST_PER_RUN=8 \
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
node src/cli.ts eval --tasks evals/scorecard-5.json
```

- 历史成本约 **6.6 元**，时间主要花在 transfer（15–30 分钟）
- 全量 run 必须同 commit、同配置，才叫“一次 5/5”

### 省钱分档（4 个便宜任务）

```bash
PCT_MODEL_CODER=deepseek-flash PCT_MAX_MODEL_CALLS=120 PCT_TIMEOUT_MS=900000 PCT_MAX_COST_PER_RUN=3 \
node src/cli.ts eval --tasks evals/scorecard-5.json --task coinwise-account-balance-update
```

`--task <id>` 逐个跑；或把 4 个便宜任务单独组成一个临时 tasks 文件。

> 混用模型/预算时，结果不是“同一配置的 5/5”，报告里必须写明每档配置。

## 4. 最新证据

历史最好结果（**不是同 commit、同配置的一次性 suite run**）：

| # | 任务 | 最近 run | 结果 | costCNY | 备注 |
| ---: | :--- | :--- | :--- | ---: | :--- |
| 1 | defect | `20261130-181912-e2f169` | pass | 0.3777 | 50 passed |
| 2 | medium | `20261130-190512-c3c6c9` | pass | 0.2359 | 51 passed |
| 3 | 跨层 | `20261130-205128-5ed335` | pass | 0.9183 | 2 生产文件 + 1 测试 |
| 4 | 跨模块 | `20261201-083510-9b1ab6` | pass | 4.5165 | 8/8 步、隐藏 55 passed |
| 5 | 陌生仓库 | `20261201-091155-f1eae9` | pass | 0.5819 | 16 calls、bootstrap 红-绿、709 passed |

历史合计约 **6.63 元**。

注意：这些 run 跨越了不同 agent commit（D93–D99 之前/之后），只能说明“每一类都各自通过过”，**不能冒充一次正式评分卡 run**。

### 4.1 首次 suite run：1/4（2026-12-01，fast 子集）

命令 `evals/scorecard-5-fast.json`（defect / medium / 跨层 / 陌生仓库），flash coder。

| 任务 | run | 结果 | cost |
| :--- | :--- | :--- | ---: |
| defect | `20261201-091754-d4a96d` | fail `COMPILE_ERROR` | 1.9301 |
| medium | `20261201-093400-7b025c` | fail `COMPILE_ERROR` | 0.7463 |
| 跨层 | `20261201-093655-3212bd` | fail `COMPILE_ERROR` | 2.0695 |
| 陌生仓库 | `20261201-095310-3cbfae` | pass | 0.7065 |

合计 **5.4524 元**。根因复盘（用历史正确修复回放到失败副本）：

- medium：`verify` 被 planner 拆成 token 数组，自检只跑了 `env`（已修，D100）；agent 测试本身没问题。
- defect：agent 自己写的 bootstrap 测试多加了「切换账户」场景，正确修复后仍 1 failed（3 passed）；隐藏测试不要求它。
- 跨层：agent 自创 CSV 格式（`type` 列 + 正数金额），正确修复后仍 2 failed（余额 600 vs 400）；真实 `parse_csv` 只认 `date,amount,remark` 的带符号金额。

共同结构问题：**bootstrap 测试冻结后不可修改，测试写错 = 任务不可解**。已改 coder prompt（公共入口、先读 parser/schema、复用真实格式）、planner prompt（只断言明确行为），并补齐任务文本契约（D101）。

结论：**历史 5/5 不能在同一配置下一次复现**；评分卡稳定性未达标，修复后需要复跑。transfer 仍是历史证据（3.22），未参与这次 fast run。

## 5. 覆盖与缺口

- 5 类覆盖：缺陷、中等、跨层、跨模块、陌生仓库
- 仓库多样性不足：4/5 在 coinwise；陌生仓库只有 1 个小型纯 Python 库
- 未覆盖：大仓库（>50 文件）、模糊需求（无显式契约）、长任务/真实续跑、Go/Rust/前端
- 隐藏断言由本仓库维护，不是公开 benchmark；存在“按我们的口味写题”的风险
- T1 前端任务仍不可自动化

## 6. 何时重跑

- 改 harness / prompt / 状态机后：至少跑 4 个便宜任务
- 改上下文、规划、跨文件能力后：跑全量（含 transfer）
- 单个任务失败：先判断是题错、harness 错、还是能力边界；不要连续重跑同一道题
- 正式发布前：必须有一次同 commit、同配置的全量 5/5

### 4.2 修复后复跑：3/4（2026-12-01）

| 任务 | run | 结果 | cost |
| :--- | :--- | :--- | ---: |
| defect | `20261201-103845-7b7cfc` | pass | 0.6728 |
| medium | `20261201-104454-5df8e0` | pass | 0.5281 |
| 跨层 | `20261201-105108-5c405d` | fail（15 分钟预算 4/6；resume 后仍失败） | 3.2409 |
| 陌生仓库 | `20261201-103441-1c15af` | pass | 0.6545 |

- defect/medium 的修复生效；测试设计问题没有再次出现。
- 跨层不是测试错：历史正确修复能过 agent 的 3 个 bootstrap 测试；是实现错，且错误在 step-4 的 repository，step-5 的 coder 没有 authorize 去改。
- **resume 首次真实验证成功**：同一 runId、从 step-5 继续、不重做前 4 步、累计成本正确。
- 已加规划/授权提示（D103）。第二次 resume 中 authorize 生效（获准改 repository/services），但 32 次编辑仍只改 `import_export.py`，3 个 bootstrap 测试全失败；跨层记为当前能力边界，停止重跑。
- 跨层已在 fresh run（`20261201-115651-7b9a98`，0.5459）中通过，原因是加密字段规则生效；**fast 子集现在 4/4**。
- transfer 仍是历史证据，未参与这轮 fast 复跑。

### 4.3 fast 子集 4/4（2026-12-01，修复后）

| 任务 | run | 结果 | cost |
| :--- | :--- | :--- | ---: |
| defect | `20261201-103845-7b7cfc` | pass | 0.6728 |
| medium | `20261201-104454-5df8e0` | pass | 0.5281 |
| 跨层 | `20261201-115651-7b9a98` | pass | 0.5459 |
| 陌生仓库 | `20261201-103441-1c15af` | pass | 0.6545 |

四道通过合计约 **2.4013 元**（不含之前的失败尝试）。跨层含失败/resume 的累计成本约 5.1539 元。

这是当前同 commit、同配置（flash coder / 120–150 calls）下的最好结果。它只证明这 4 道题能通过，不等于任意跨层任务都稳。transfer 仍是历史证据（3.22），未参与这轮 fast 复跑。


### 4.4 含 transfer 的 5 任务：4/5（2026-12-01，当前 commit）

| 任务 | run | 结果 | cost |
| :--- | :--- | :--- | ---: |
| defect | `20261201-103845-7b7cfc` | pass | 0.6728 |
| medium | `20261201-104454-5df8e0` | pass | 0.5281 |
| 跨层 | `20261201-115651-7b9a98` | pass | 0.5459 |
| 陌生仓库 | `20261201-103441-1c15af` | pass | 0.6545 |
| transfer | `20261201-120627-404036` | fail（6/8；fresh+resume 累计 10.3923） | 10.3923 |

transfer 历史 pass `20261201-083510-9b1ab6`（4.5165）在更早的 commit 上；当前 commit 未复现。真实阻塞是 repository 使用 `session.query`（async session 无此方法）→ 500，coder 只改 service。停止重跑。

### 4.5 正式 fast suite：4/4（2026-12-01，当前 commit）

| 任务 | run | 结果 | cost |
| :--- | :--- | :--- | ---: |
| defect | `20261201-125831-b6f1c5` | pass | 0.3158 |
| medium | `20261201-130351-a11f61` | pass | 0.5512 |
| 跨层 | `20261201-131028-5df00c` | pass | 0.4552 |
| 陌生仓库 | `20261201-131451-5ee22b` | pass | 0.3487 |

- 合计 **1.6709 元**；全部 attempts=1、replans=0、无 retry
- 这是同 commit、同配置的正式 4/4；4.3 的单次结果已被这次取代
- 5 任务仍为 4/5：transfer 当前 commit fail（6/8，async ORM 误用）；历史 pass 见 3.22

### 4.6 transfer 最新一轮：契约账本生效，debugger 待验证

- fresh `20261201-140824-226a9a`：6/8 步、99 calls、9.0883 元；step-7 撞成本上限；resume +3.0503（累计 12.1387）。
- 契约账本：planner 填写了 provides/consumes，计划按 model/schema/migration、repo/service、API/main 分组；前 6 步 0 retry。
- debugger 未触发：预算在 tool loop 内耗尽，不走 step 级失败出口。已修：in-session 自检失败也诊断，并注入 observation。
- 当前 5 任务仍 4/5；transfer 需下一次 fresh 才能验证 debugger。

### 4.7 transfer 一次 run：reviewer 生效，debugger 预算受阻

- run `20261201-150912-34062b`：4/6 步、64 calls、6.1707 元（cap 5）；只跑一次。
- 契约账本：planner 实际填写 provides/consumes；test_review 指出 bootstrap 的 201/固定用户名问题。
- debugger 触发但诊断调用超支；已加辅助调用 80% 预算门。
- 5 任务仍 4/5。

### 4.8 transfer 最后一次：7/8 步，预算耗尽

- run `20261201-153019-17951c`：7/8 步、9 文件、399 行、10.22 元（cap 10）。
- 契约账本完整；test_review 无误报；debugger 被 80% 预算门跳过。
- 5 任务仍 4/5；这是当前 commit 的最好 transfer 结果。

### 4.9 transfer 通过：8/8 步（fresh + resume）

- run `20261201-153019-17951c`：fresh 7/8（10.22 元）→ resume step-8（+3.35）→ 8/8、隐藏断言通过。
- 9 文件、422 行；总 13.567 元、167 calls、34 分钟。
- fast 4 项上次跑在 `920c8d2`；严格同 commit 的 5/5 仍需一次 fast suite 复跑。

### 4.10 fast suite 复跑：3/4（reviewer 误报）

- 2026-12-01 16:12–16:42（高峰）：defect/cross/humanize pass，medium fail；合计 5.4617 元。
- medium `20261201-161852-88969d`：120/120 calls；reviewer 误报状态码/字段名/PUT，强制重写 bootstrap。
- 已修 reviewer 策略；medium 待复跑。transfer 已通过。

### 4.11 fast suite 第二次：3/4（输出截断）

- 2026-12-01 17:39–18:08：defect/cross/humanize pass，medium fail COMPILE_ERROR；合计 3.5839 元。
- reviewer 误报已修；真正原因是 `runCommandTool` 只保留输出尾部，pytest warnings 挤掉了 import/collection 错误。
- 已修：头尾各 1500 + ERRORS 段解析；medium 待复跑。

### 4.12 fast suite 第三次：3/4（跨层 hidden fail）

- 2026-12-01 18:26–19:00：defect/medium/humanize pass，跨层 agent pass 但 hidden fail；合计 2.1309 元。
- medium 通过，验证输出头尾修复；跨层缺“重复导入去重”的隐藏语义，bootstrap 测试未覆盖。
- transfer 已通过；strict 同 commit 5/5 仍未达成。

### 4.13 fast suite 4/4（当前代码）

- run `2026-12-01 19:01–19:27`：defect/medium/跨层/humanize 全部 pass；合计 2.1393 元。
- 跨层的隐藏去重断言通过（reviewer `missingCoverage` 补齐测试）。
- transfer 已在 `20261201-153019` 通过（8/8，13.57 元）；严格同 commit 5/5 未重跑 transfer。
