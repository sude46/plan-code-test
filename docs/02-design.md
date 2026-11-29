# 设计：上下文、交接、状态机

> 这份文件定的是机制。写代码时按它来；想改结论，先提出来等人确认。

## 1. 上下文管理

**原则**：上下文不是对话历史的堆积，是「结构化状态 + 按需检索」。三个角色各自维护独立的 message 列表，互相看不见。

### 1.1 预算（总计 32k token）

| 角色 | 预算 | 放什么 |
| :--- | :--- | :--- |
| planner | 12k | 任务描述、文件树、符号索引、≤5 个文件片段 |
| coder | 14k | 本步目标、全局 constraints、目标文件、上一轮失败片段 |
| tester | 4k | 命令与输出，**不给代码** |
| 保留 | 2k | 系统提示 |

### 1.2 读、写、窗口：三条不同的规则

**读：不设上限。** agent 有 `read_file` / `list_files` / `grep` 工具，可以像 opencode 一样随时读任意文件、任意段落，读多少次都行。（只读，不写。）

**写：白名单。** 每个 step 只允许改 `plan.steps[].files` 里的 ≤3 个文件（见 §4）。

**上下文窗口：有限。** 读进来的内容要占 token，所以“同时持有的全文”有上限：最多 5 个文件全文。超了就：

- 大文件**分段读**（`offset` / `limit`，每次 200 行）
- 或按优先级**驱逐旧内容**（任务描述永不驱逐）
- 大文件（>300 行）默认只读签名索引 + grep 命中行 ±20 行，需要时再定向读

**同一文件的读取次数不限**——限制的是“同时放在上下文里的量”，不是“能读多少”。

对 363 个文件的 Java 仓库，实际过程就是：`list` 看结构 → `grep` 定位 → 读 3–5 个相关文件 → 改 → 验证。和 opencode 的行为一致。

### 1.3 重试时回传什么（≤2k token）

不重放历史，只给三样：

1. 原始任务描述（**永不裁剪**）
2. 上一步的 unified diff（不是全文）
3. 失败的测试名 + 断言失败行 ±20 行

### 1.4 超预算怎么办

按优先级**硬截断**：

```
任务描述 > 失败片段 > 目标文件 > 文件树 > 相邻文件
```

每次截断必须写一条 `context_trimmed` 事件，记录 `beforeTokens` / `afterTokens` / `dropped`。

### 1.5 跨步骤

历史**不累积**。每个 step 只带：本步目标 + 全局 `constraints` + 已完成步骤的一行摘要。

### 1.6 token 怎么数

不允许"感觉差不多"。规则：

- 统一用**一个函数** `countTokens(text)`（估算：`Math.ceil(text.length / 3.5)`，中文偏保守）
- 所有预算判断只调这个函数，不许各处手算
- 截断后必须**再校验一次**：`countTokens(result) <= budget`，不满足继续截
- 真实 token 数（模型返回的 usage）单独记录，与估算值一起进日志，用于事后校准

## 2. 结构化交接（zod，strict）

```ts
Plan         { steps: PlanStep[], constraints: string[], assumptions: string[] }
PlanStep     { id: string, title: string, files: string[], intent: string, verify?: string[] }
Edit         { path: string, op: 'replace' | 'create' | 'delete',
               oldText?: string, newText?: string, reason: string }
CodeResult   { edits: Edit[], needMoreInfo?: string }
VerifyResult { command: string, exitCode: number, passed: boolean,
               failures: { test: string, message: string }[], durationMs: number }
```

规则：

1. 全部 schema 用 **strict 解析**，出现未知字段直接报错
2. 校验失败 → 只让模型**重写不合格的字段**，最多 2 次
3. 连续 2 次失败 → 写 `schema_violation` 事件，该 step 判失败（不硬猜）
4. `CodeResult.needMoreInfo` 非空 → **回到 planner**，不硬改

### 2.1 patch 应用规则（`oldText`）

只有两种结果，**没有第三种**：

- **唯一匹配** → 应用
- **0 个匹配 / 多个匹配** → 不猜、不做模糊匹配、不做"最相似"回退。直接 `PATCH_CONFLICT`，把候选位置（行号 + 命中上下文）回传，要求模型给更精确的片段，最多 2 次

理由：模糊匹配会**静默改错文件**，比失败贵十倍。宁可失败并回放，也不许猜。

## 2.2 计划的步骤类型（planner 的职责）

planner 不是“执行人给死的步骤”，而是**先发现条件、再补齐条件、最后达成目标**。

### 三类步骤

| 类型 | 做什么 | 典型场景 |
| :--- | :--- | :--- |
| `bootstrap` | 补齐验证条件 | 目标仓库没有测试 → 先补测试；没有 lint / 构建 → 先补 |
| `feature` | 改代码达成目标 | 加评论入口、加关注接口 |
| `verify` | 跑验收并判定 | `npm run build` / `mvn test` / `pytest -q` |

每个 `PlanStep` 增加 `kind: 'bootstrap' | 'feature' | 'verify'`。

### 缺口分析（planner 每次必做）

1. 读构建配置与测试目录，判断：有测试吗？测试能跑吗？
2. 目标需要的前置条件现在缺什么（测试、依赖、接口、数据）
3. 缺口先补成 `bootstrap` 步骤，再排 `feature`

**目标仓库没有测试，不需要人来指定“先补测试”——这是 planner 的判断，不是人的输入。**

### 自造判据的红-绿检验（防自证）

agent 自己写的测试，必须能证明它真的在测目标：

- 在**基线 commit**（改动前）上跑 → **必须失败**
- 在实现完成后跑 → **必须通过**

不满足 → 拒绝该测试，错误码 `INVALID_TEST`，该 step 判失败。
这堵住了“agent 写一个空测试或永真断言，然后自己判自己通过”的路。

## 3. 状态机

### 3.1 状态

```ts
{
  task: string, repoPath: string,
  plan: PlanStep[], cursor: number,
  attempts: number,          // 当前 step 的尝试次数
  replans: number,           // 全局重规划次数（默认上限 1，可配置）
  lastFailure?: { code: FailureCode, detail: VerifyResult },
  status: 'planning' | 'coding' | 'testing' | 'done' | 'failed',
  terminatedReason?: FailureCode
}
```

### 3.2 节点与边

```
plan → code

code → test

test → code        失败 且 attempts < maxAttemptsPerStep（默认 2）
test → plan        失败 且 attempts ≥ 上限 且 replans < maxReplans（默认 1）
test → code        通过 且 cursor < plan.length - 1
test → done        通过 且 已是最后一步
test → failed      超出全局预算（步数 / 总尝试次数 / 时间）
```

### 3.3 终止保证

`attempts`（每步）、`replans`（全局）、`steps`（全局）三个计数器**只增不减**，各有限值 → 状态空间有限 → 不会死循环。

### 3.4 在哪里改代码（两种模式）

**`branch`（默认，自己用）**：就在你的仓库里开一个 `pct/<runId>` 分支改，**不复制**。像 opencode 一样进目录就能用。结束时分支留着给你 review；不满意 `git reset --hard && git checkout -` 丢弃。

**`isolated`（别人的仓库 / 并发 / CI）**：`git clone --local` 到 `runs/<runId>/work/`，完全不碰原仓库（连 `.git` 都不写）；结束时产出 `changes.patch` 给对方 review。

| 场景 | 用哪个 | 原因 |
| :--- | :--- | :--- |
| 自己的项目，单人跑 | `branch` | 快，`git diff` 直接看 |
| **别人的仓库** | `isolated` | 不碰对方 `.git`；**不执行对方的 git hooks**（对方的 `pre-commit` 可能是任意脚本） |
| 并行跑多个任务 | `isolated` | 各自独立目录 |
| CI / 无人值守 | `isolated` | 可重复、可丢弃 |

> 在原仓库里 `checkout` / `commit` 会触发对方的 hooks。改别人的仓库一律用 `isolated`，不要用 `branch`。

**前置检查（`branch` 模式，任一不满足就拒绝开跑）**：

- 工作区必须干净（`git status --porcelain` 为空），否则分不清 diff 是你改的还是它改的
- 当前分支是 `main` / `master` 时给出警告，要求显式确认
- 必须是 git 仓库

每次尝试：先在分支上 commit 基线 → 应用 edits → commit（`attempt: <stepId> try-<n>`）；失败 → `git reset --hard` 回基线，不带着半成品进下一步。

`runs/<runId>/` 只放 `run.jsonl` 与 `report.md`；`isolated` 模式才多一个 `work/`。

**`eval` 强制 `isolated`**：评测会反复重置、可能多任务并行，也不能在你的工作区里留分支。哈希一律按**实际工作副本路径**计算，不写死 `fixtures/<task>`。

## 4. 工具白名单

**用白名单，不用黑名单。** 黑名单永远漏（`test/`、`tests/`、`__tests__/`、`.github/`、`package.json` 的 scripts）。

| 角色 | 允许 | 禁止 |
| :--- | :--- | :--- |
| planner | `read_file`、`list_files`、`grep`、`git_status`（读不限路径、不限次数） | 写任何文件 |
| coder | `read_file`、`list_files`、`grep`、`write_file`（**写仅限 `plan.steps[].files` 授权的路径；读不限**） | 执行命令 |
| tester | `run_command`（仅限配置里的 verify 命令，超时 120s） | 读写文件 |

### 4.1 coder 写文件的校验（按阶段区分）

**`bootstrap` 阶段**：允许**新建**测试文件（含 `test/`、`*.test.*`、CI 配置），但**禁止修改已有测试文件**。

**`feature` / `verify` 阶段**：测试文件一律**只读**（不新建也不修改）。

校验顺序：

1. 路径必须在**当前 step 的授权文件列表**里（白名单，不是黑名单）
2. 阶段规则：`bootstrap` 可新建、不可改已有；`feature` / `verify` 完全只读
3. 路径不得越出**仓库根目录**（`..` 一律拒绝；解析符号链接后仍须在仓库内）
4. 越权即拒绝，写 `TOOL_DENIED`

### 4.2 哈希：两段式

这一节专门解决“`bootstrap` 要补测试”与“测试文件哈希必须不变”的冲突。

| 快照 | 时机 | 范围 | 用途 |
| :--- | :--- | :--- | :--- |
| **H0** | run 开始 | 原仓库**已有**的测试文件 | 证明 `bootstrap` 没偷改旧测试 |
| **H1** | `bootstrap` 结束、红-绿检验通过后 | 工作副本里**全部**测试文件 | 冻结；`feature` / `verify` 每步校验 == H1 |

顺序写死：**先红-绿检验 → 再冻结 H1 → 才进入 `feature`**。

- `bootstrap` 结束时校验：已有测试文件哈希与 H0 一致（没被改），新建文件登记入清单
- `feature` / `verify` 每步结束时校验：当前测试文件哈希 == H1；不等即 `TEST_TAMPERED`，判失败
- 哈希一律按**实际工作副本路径**计算，不写死 `fixtures/<task>`

## 5. 事件日志（append-only jsonl）

每次 run 一个文件：`runs/<runId>/run.jsonl`，每行：

```json
{ "seq": 1, "ts": "2026-11-29T09:40:00.000Z", "runId": "...", "type": "...", "data": {} }
```

事件类型：

```
run_started   plan_proposed   step_started   context_trimmed
edit_applied  test_run        verdict        retry
replan        schema_violation  run_finished
```

`replay` 只读 jsonl 渲染，**不重跑模型**（重放要保真且零成本）。

## 6. 记录的成本与耗时

每次 run 结束写：`totalTokens`（按角色分解）、`estimatedTokens`（估算）与 `actualTokens`（usage）、`durationMs`、`modelCalls`、`attempts`、`replans`。

这些数字是第 5 层评测表格的原料，从第一天就要采。

## 7. 失败分类（错误码）

失败**不许用字符串或布尔判断**，一律先归类成枚举，再由错误码决定走哪条边。

```ts
type FailureCode =
  | 'TEST_FAILED' | 'COMPILE_ERROR' | 'SCHEMA_VIOLATION'
  | 'INFO_INSUFFICIENT' | 'PATCH_CONFLICT' | 'TOOL_DENIED'
  | 'CONTEXT_OVERFLOW' | 'NO_PROGRESS' | 'FLAKY_TEST'
  | 'INVALID_TEST' | 'TEST_TAMPERED' | 'BUDGET_EXHAUSTED';
```

| 错误码 | 触发条件 | 归因 | 动作 | 预算 |
| :--- | :--- | :--- | :--- | :--- |
| `TEST_FAILED` | 验收命令非 0，且能解析出失败用例 | coder | 带失败片段重试 | ≤2 |
| `COMPILE_ERROR` | 编译 / 类型检查失败 | coder | 附首个错误重试 | ≤2 |
| `SCHEMA_VIOLATION` | 模型输出不合 schema | model | 只重写坏字段 | ≤2 |
| `INFO_INSUFFICIENT` | coder 返回 `needMoreInfo` | planner | 回 planner 重新挑文件 | ≤1（计入 replans） |
| `PATCH_CONFLICT` | `oldText` 0 或多个匹配 | coder | 回传候选行号，要求更精确片段 | ≤2 |
| `TOOL_DENIED` | 越权调用工具 / 越权路径 | harness | 纠正提示，**不计入 attempts** | ≤1 |
| `CONTEXT_OVERFLOW` | 截断后仍超预算 | harness | 缩小文件集，或进重规划 | 0 |
| `NO_PROGRESS` | 连续两次 diff 完全相同 | harness | 直接重规划；再失败则终止 | 0 |
| `FLAKY_TEST` | 同一用例前后两次结果不同 | tester | 标记该用例、写入日志、继续判定其余 | — |
| `INVALID_TEST` | 自造测试未过红-绿检验 | coder / planner | 拒绝该测试，重建或判该 step 失败 | ≤2 |
| `TEST_TAMPERED` | H1 冻结后测试文件又被改动 / 新建 | harness / coder | 回滚并判失败 | — |
| `BUDGET_EXHAUSTED` | 步数 / 尝试 / 时间超限 | harness | 终止，`terminated_reason` 记该码 | — |

**这张表就是状态机边的入参**：边不由模型"感觉"决定，由错误码决定。

## 8. 为什么是 TypeScript + LangGraph

这两条自己必须能一句话说清，否则面试必被问穿。

**为什么 TypeScript**：这是**工程选择，不是能力约束**——目标仓库并不都是 JS（creator 是 SpringBoot + Vue，wzry-rag 是 Python），编排语言与被改代码**不需要同语言**，agent 只通过命令和文件交互。选 TS 的具体理由是：Node 24 原生执行 `.ts`（零构建）、LangGraph / LangChain 的 JS 版与 Python 版接口一致。**核心设计（状态机、错误码、上下文预算、红-绿检验）与语言无关，换 Python 是平移。**

**为什么不用普通循环**：**诚实答案是——状态机本身不需要框架，普通循环 100 行也能写。** LangGraph 换来的是三件具体的东西：

1. **中断恢复**：checkpoint 让"从第 3 步恢复"变成配置，而不是自己实现状态快照
2. **边显式化**：六条转移写成图，协议可 review、可画出来；普通循环里控制流埋在 `while` 里，加功能时容易长出隐式状态
3. **重跑对比**：同一状态从某步重放，方便做"改了机制有没有变好"的对照

代价：多一层依赖 + 学习它的状态更新语义。

**为了这句话能立住，代码里保留边界**：`src/graph/` 只依赖一个 `Orchestrator` 接口，`src/graph/runtime.ts` 是 LangGraph 实现。想验证"框架值不值"，写一个 100 行的 native 实现挂同一个接口即可对比——这是可选增强，不在项目范围内。

## 9. 模型配置

模型必须可配，且**按角色分开配**。支持任何 OpenAI 兼容端点（DeepSeek、通义、Kimi、本地 Ollama）。

### 9.1 配置文件

- `plan-code-test.config.json`：提交进仓库（只有模型名和路径，**没有密钥**）
- `plan-code-test.config.local.json`：本地覆盖，已 gitignore

```jsonc
{
  "models": {
    "planner": { "baseURL": "https://api.deepseek.com", "model": "deepseek-reasoner",
                 "apiKeyEnv": "DEEPSEEK_API_KEY", "temperature": 0.2 },
    "coder":   { "baseURL": "https://api.deepseek.com", "model": "deepseek-chat",
                 "apiKeyEnv": "DEEPSEEK_API_KEY" },
    "tester":  { "model": null }
  },
  "limits": { "maxAttemptsPerStep": 2, "maxReplans": 1, "budgetTokens": 32000,
              "maxSteps": 8, "timeoutMs": 600000 },
  "verify": { "command": "npm test", "timeoutMs": 120000 },
  "runsDir": "runs"
}
```

### 9.2 规则

1. 优先级：**CLI 参数 > 环境变量 > local config > config > 默认值**
2. 密钥**永远不写进配置**，只写环境变量名（`apiKeyEnv`）
3. `model: null` 表示该角色不调模型（tester 通常不需要）
4. 所有角色走同一个 `ChatFactory` 接口；换 provider 只改配置，不改代码
5. 配置用 zod 校验，**启动即失败**（坏配置绝不进入 run）
6. 启动时打印生效配置（密钥脱敏）：`planner=deepseek-reasoner coder=deepseek-chat tester=off`

## 10. CLI 与可看性

不做 SPA、不做 TUI，但**必须能直接看**。

### 10.1 命令

```
run    --repo <path> --task "<描述>" [--step] [--dry-run] [--config <file>] [--model coder=xxx]
replay <runId> [--html]
report <runId>          # 输出 markdown 报告
list                    # 列出历史 run
eval                    # 跑完整评测集，输出对比表
```

### 10.1.1 两种运行模式

| 模式 | 行为 | 用在哪 |
| :--- | :--- | :--- |
| **自动**（默认） | 一路跑完才交给你 | 评测、无人值守 |
| **`--step`** | 每步暂停，展示 diff 与测试结果：`y` 继续 / `n` 打回重做 / `q` 终止 | 日常使用 |

规则：**评测一律用自动模式**（判据要求“人工零介入”）；`--step` 的结果**不计入成功率**，只用于自用验收。

这样同一个内核有两个入口：想看得快就用自动，想看得细就用 `--step`。

### 10.2 流式输出（P0）

每行一个事件，前缀固定，颜色用 ANSI（`NO_COLOR` 可关）：

```
[run]  3f2a1c  task=harden input validation  repo=fixtures/bug-01
[plan] 3 steps  (planner 1.2k tok, 3.1s)
[code] step-1  edit src/math.ts  (+4 -2)
[test] npm test → FAIL 1  (1.8s)
[retry] TEST_FAILED  attempt 2/2
[test] npm test → PASS
[done] pass  attempts=2  tokens=8.4k  $0.002  3.4s
```

- `--quiet`：只输出最终结果
- `--json`：结构化输出，给脚本用（P2）
- `--dry-run`：只跑到 plan 结束，打印计划，**不写任何文件**

### 10.3 改动直接展示（P0）

每次 `edit_applied` 当场打印 unified diff，不需要打开文件。

### 10.4 `replay --html`（P1）

- 输入 `runs/<runId>/run.jsonl`，输出 `runs/<runId>/replay.html`
- **单文件自包含**：内联 CSS，无框架、无构建、无服务，`file://` 双击可开
- 内容：顶部摘要（四条判据 + token/花费/耗时）、时间线（事件按序）、每步 diff、测试输出可折叠
- 用途：截图进简历/PPT。**一张图胜过一段描述**
