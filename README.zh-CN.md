# pct — plan-code-test

> 任务级 coding agent：给一个真实仓库和一个可验收的任务，它自己规划、改代码、跑测试、失败重试，全过程可回放。

[English](README.md)

[![CI](https://github.com/sude46/plan-code-test/actions/workflows/ci.yml/badge.svg)](https://github.com/sude46/plan-code-test/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**状态：** 参考实现。下面的结果来自本仓库维护的任务集，不是通用 SWE benchmark。能力和局限见 [结果](#结果) 与 [已知局限](#已知局限)。

## 它是什么

输入：

- 一个真实仓库
- 一条任务描述（缺陷 / 功能 / 数据任务）
- 一条基线为绿的验收命令

它跑一个有界循环：

```
plan → code → test → done / 重试 / 重规划 / failed
```

每一步写入 `runs/<runId>/run.jsonl`，工作副本在 `runs/<runId>/work`；**不会自动合并回原仓库**。

## 它不是什么

- 不是补全工具、不是聊天 UI
- 不是 HTTP 服务、数据库、多租户平台
- 不是被证明的通用 SWE agent；只在一小套自维护 held-out 任务上验证过

## 特性

- **planner / coder / tester**：基于 LangGraph `StateGraph`
- **工具循环 coder**：文件授权、测试文件保护、精确匹配编辑
- **bootstrap 红-绿**：先写测试并在基线证明失败，再实现
- **枚举失败码**：有界重试/重规划，不用字符串包含判断失败类型
- **checkpoint / resume**：长任务从最后完成的步骤续跑
- **debugger**：失败后定位可疑文件并自动授权
- **契约账本**：步骤声明 `provides` / `consumes`，校验冲突与顺序
- **测试审查**：检查过度约束 + 任务明确要求是否有测试覆盖
- **re-bootstrap**：只涉及自建测试失败时，允许一次受控重写
- **no-progress**：同一组失败重复多次就停
- **replay / patch / PR**：jsonl 回放、unified diff、Markdown PR 文案
- **多语言**：TypeScript、Java、Python、Go

## 环境

- Node.js **24+**（直接跑 `.ts`，没有构建步骤）
- Git、npm
- 真实 run 需要 DeepSeek 兼容 API key；单测不需要

## 快速开始

```bash
npm install
npm test
npx tsc --noEmit
```

配置密钥（环境变量，或仓库外的 key 文件，权限 `600`）：

```bash
export DEEPSEEK_API_KEY=sk-...

# 或：
export PCT_API_KEY_FILE_PLANNER="$HOME/.config/pct/deepseek.key"
export PCT_API_KEY_FILE_CODER="$HOME/.config/pct/deepseek.key"
```

用仓库自带的小 fixture 跑一次。脚本会先把 fixture 复制成一个独立的临时 git 仓库（`--repo` 必须指向真实仓库）：

```bash
bash scripts/demo-off-by-one.sh
```

或者指向你自己的仓库：

```bash
node src/cli.ts run \
  --repo /path/to/your/repo \
  --task-file ./task.md \
  --mode isolated
```

查看结果：

```bash
node src/cli.ts report <runId>
node src/cli.ts replay <runId>
node src/cli.ts patch <runId>    # unified diff
node src/cli.ts pr <runId>       # PR 文案（密钥已脱敏）
```

可选：`npm link` 后可直接用 `pct run ...`。

## 命令

| 命令 | 作用 |
| :--- | :--- |
| `run --repo <path> --task <text>` | 规划、写代码、跑测试、重试 |
| `run ... --task-file <path>` | 从文件读任务 |
| `resume <runId>` | 从 checkpoint 续跑 |
| `replay <runId>` | 回放事件日志 |
| `report <runId>` | Markdown 报告（判定/成本/测试） |
| `patch <runId>` | 基线到当前的 unified diff |
| `pr <runId>` | PR 文案（成本、diff stat、命令、密钥脱敏） |
| `init --repo <path>` | 生成 `.pct.json` |
| `list` | 列出 run（判定/成本/失败原因） |
| `doctor [--repo <path>]` | 预检：Node、git/工作区、`.pct.json`、verify、API key、runs 目录 |
| `eval --tasks <file>` | 跑任务集；`--resume <runId>` 续某一题 |

## 演示

一次真实 run 的文字记录（`runs/` 已 gitignore）：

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

不想花模型调用时，可以用 `pct replay <runId>` / `pct report <runId>` 回放已有 run；真实 run 见上面的 quick start。

## 仓库配置

目标仓库根放 `.pct.json`：

```json
{
  "verify": "npm test",
  "selfCheck": "npx tsc --noEmit",
  "limits": { "maxSteps": 10, "maxModelCalls": 150 }
}
```

- 只允许 `verify` / `selfCheck` / `limits`
- **不允许**模型、baseURL、API key；目标仓库不能改模型端点或注入凭证
- 优先级：默认值 < 项目配置 < 仓库配置 < local config < 环境变量 < CLI
- `run` 自动读取；`eval` 以任务定义里的 `verify` 为准

`pct init --repo <path>` 可以直接生成。

## 工作方式

```mermaid
flowchart TD
  START([START]) --> plan[plan]
  plan -->|计划通过| code[code / generate]
  code --> test[test]
  test -->|通过| done([done])
  test -->|测试/编译失败| code
  code -->|结构性失败| plan
  test -->|结构性失败| plan
  code -->|预算/尝试次数| failed([failed])
  test -->|预算/尝试次数| failed
```

```
START → plan → code ──→ test ──→ done
          │       │        │
          │       └─ 重试 ──┘
          └──────── 重规划 ─────┘
```

- **planner**：严格 JSON，产出步骤、文件、`provides/consumes`、预算
- **coder**：通过工具循环改文件，每次编辑都过 guard
- **tester**：只跑配置里的验收命令
- **guard**：bootstrap 后冻结测试哈希（H0/H1）；修改测试判 `TEST_TAMPERED`
- **隔离**：`--mode isolated` 克隆到 `runs/<runId>/work`，原仓库不动；`--mode branch` 用于自己的仓库
- **辅助角色**：debugger 定位失败，reviewer 审查测试；都受预算门限制
- **checkpoint**：每个图节点后写 `runs/<runId>/checkpoint.json`

## 结果

`evals/` 里的自维护 held-out 任务：

| 任务 | 类型 | 结果 | 成本 |
| :--- | :--- | :--- | ---: |
| coinwise 账户余额 | defect | pass | 0.38 元 |
| coinwise 月报刷新 | medium | pass | 0.24 元 |
| coinwise CSV 导入 | 跨层 | pass | 0.93 元 |
| coinwise transfer | 跨模块 | pass（fresh + resume） | 13.57 元 |
| humanize naturalsize | 陌生仓库（Python） | pass | 0.35 元 |
| pflag dash value | 陌生仓库（Go） | pass | 0.93 元 |

最近 fast suite（4 道，同 commit/配置）：**4/4**，2.14 元。

**口径说明：** transfer 跑在更早的 harness 版本；严格“同一 commit 的 5/5”没有重跑 transfer。都是单次 run，没有做方差评测。`evals/` 里的隐藏断言是公开的；如果要把仓库当 benchmark，请先把 held-out 移出去。

## 安全模型

- 默认在隔离副本里工作
- 只能改当前步骤授权的文件
- 已有测试不可修改；agent 自建测试在 bootstrap 后冻结
- 仓库配置不能设置模型或凭证
- API key 放在仓库外；`runs/` 被 gitignore

## 已知局限

哪些能力**故意没做**、做到什么条件才值得做，统一记在 [docs/10-roadmap.md](docs/10-roadmap.md)。

- 单次结果，没有方差评测
- 大仓库（>500 文件）未验证；上下文索引仍是启发式
- 模糊需求只做到测试审查，没有完整需求账本
- 跨模块任务成本高，可能需要 resume
- 没有外部 benchmark；没有前端/浏览器任务

## 目录结构

```
src/protocol   zod schema 与类型
src/state      LangGraph 状态与计数器
src/graph      planner/coder/tester 节点、guard、checkpoint、eval
src/roles      planner、coder、debugger、reviewer 适配器
src/context    inventory、排序、schema/工件索引、仓库配置
src/tools      文件工具、命令执行、guard
src/log        jsonl 事件、脱敏
test/          node:test 单测（ScriptedLlm，不需要 API key）
fixtures/      测试与 quick start 用的小仓库
evals/         held-out 任务定义
docs/          判据、设计、决策、评测、最终报告
runs/          gitignore 的运行产物
```

## 文档

- [docs/01-criteria.md](docs/01-criteria.md) — 什么算成功
- [docs/02-design.md](docs/02-design.md) — 机制与状态机
- [docs/03-decisions.md](docs/03-decisions.md) — 实现决策
- [docs/03-eval.md](docs/03-eval.md) — 评测日志
- [docs/05-scorecard.md](docs/05-scorecard.md) — 成绩单
- [docs/06-scorecard-5.md](docs/06-scorecard-5.md) — 5 任务评分卡
- [docs/07-final-report.md](docs/07-final-report.md) — 最终报告
- [docs/08-scope.md](docs/08-scope.md) — 范围与非目标
- [docs/09-case-study.md](docs/09-case-study.md) — 真实成功/失败复盘
- [docs/10-roadmap.md](docs/10-roadmap.md) — 未完成项、非目标、启动条件
- [CHANGELOG.md](CHANGELOG.md) — 版本记录
- [docs/99-failure-case.md](docs/99-failure-case.md) — 真实失败案例

## 贡献

- Node 24、npm；运行时依赖保持白名单四个
- 行为改动必须有 ScriptedLlm 单测；测试不需要 API key
- 提交前跑 `npm test` 与 `npx tsc --noEmit`
- 保持通用，不要加任务特判

## License

MIT © sude46，见 [LICENSE](LICENSE)。
