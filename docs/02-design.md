# 设计：机制与决策

> 本文只记**机制与决策**——改了会破坏契约的东西。
> 实现细节（函数怎么拆、提示词怎么写、阶段内部怎么实现、inventory 取哪些字段）由**实现者结合实际决定，不必请示**；做过的重要决定追加到 `docs/03-decisions.md`。
> 判据看 `01-criteria.md`，契约看 `AGENTS.md`。

## 0. 谁决定什么

| 归人（改了要问） | 归实现者（自己定，不用问） |
| :--- | :--- |
| 判据、验收标准 | 函数/文件怎么拆 |
| 依赖白名单、禁止项 | 提示词怎么写、怎么拼上下文 |
| 状态机的节点与边 | 阶段内部实现方式 |
| 错误码的分类与语义 | inventory 取哪些字段、上限多少 |
| 密钥与权限边界 | 内部数据结构、日志字段顺序 |

## 1. 上下文管理

**原则**：上下文不是对话历史堆积，是「结构化状态 + 按需检索」。三个角色各自独立的 message 列表。

### 1.1 预算（默认总计 32k，可调）

| 角色 | 预算 | 放什么 |
| :--- | :--- | :--- |
| planner | 12k | 任务描述、inventory、≤5 个文件片段 |
| coder | 14k | 本步目标、全局 constraints、目标文件、上一轮失败片段 |
| tester | 4k | 命令与输出，**不给代码** |
| 保留 | 2k | 系统提示 |

> 模型标称 1M 上下文 / 384K 输出（官方定价页；实测仅验证 `max_tokens=384001` 不报错）。上表是**成本导向的默认值**，不是上限，可调大。

### 1.2 读、写、窗口：三条不同规则

- **读**：不设上限。`read_file` / `list_files` / `grep` 随时读任意文件、任意段落，次数不限（只读）。
- **写**：白名单。每个 step 只允许改 `plan.steps[].files` 里的 ≤3 个文件（见 §4）。
- **窗口**：同时持有的全文最多 5 个文件；超了分段读、或按优先级驱逐旧内容（任务描述永不驱逐）。

**限制的是"同时放在上下文里的量"，不是"能读多少"。**

### 1.3 重试时回传什么（≤2k）

不重放历史，只给三样：原始任务描述（永不裁剪）、上一步的 unified diff、失败测试名 + 断言失败行 ±20 行。

### 1.4 超预算

按优先级硬截断：`任务描述 > 失败片段 > 目标文件 > inventory > 相邻文件`。每次截断写 `context_trimmed` 事件（before/after tokens）。

### 1.5 跨步骤

历史不累积。每个 step 只带：本步目标 + 全局 `constraints` + 已完成步骤的一行摘要。

### 1.6 token 怎么数

统一一个 `countTokens()`（估算 `Math.ceil(len / 3.5)`），所有预算判断只调它；截断后**再校验一次**。模型返回的 `usage` 单独记录，用于事后校准估算。

## 2. 结构化交接（zod，strict）

```ts
Plan         { steps: PlanStep[], constraints: string[], assumptions: string[] }
PlanStep     { id, kind: 'bootstrap'|'feature'|'verify'|'generate', title,
               files: string[], intent: string, verify?: string[],
               // planner 必填：预估新增行数。计划期判据，不是运行时保证
               estNewLines: number,
               // 仅 generate 使用：
               command?: string[], outputs?: string[], network?: boolean, timeoutMs?: number }
Edit         { path: string, op: 'replace'|'create'|'delete'|'append',
               oldText?: string, newText?: string, reason: string }
               // append：仅限本次 run 内 create 过的文件；无 oldText；
               //         写入前文件 hash 必须等于上次写入后的 hash
CodeResult   { edits: Edit[], needMoreInfo?: string }
VerifyResult { command: string, exitCode: number, passed: boolean,
               failures: { test: string, message: string }[], durationMs: number }
```

规则：

1. strict 解析，出现未知字段直接报错
2. 校验失败 → **把校验错误原文回传，要求重新输出完整对象**（jsonMode 一次吐整个 JSON，做不到只改一个字段），最多 2 次
3. 连续 2 次失败 → 写 `schema_violation` 事件，该 step 判失败，不硬猜
4. `needMoreInfo` 非空 → 回 planner，不硬改
5. **结构化输出一律走 `jsonMode`**，不用 function-calling（thinking 模式不支持强制 `tool_choice`）

### 2.1 patch 应用

**应用者是 harness，不是 coder**（coder 没有写工具，见 §4）。

只有两种结果：**唯一匹配 → 应用**；**0 个或多个匹配 → `PATCH_CONFLICT`**，回传候选行号，要求更精确片段。禁止模糊匹配——静默改错文件比失败贵十倍。

`append` 是“大文件分步生成”的唯一通道：只允许追加到**本次 run 内 `create` 并已 commit** 的文件；无 `oldText`；追加前校验文件 hash 与上次写入后一致，否则 `PATCH_CONFLICT`。单次 `CodeResult` 的 `newText` 总字符超过 `maxEditCharsPerCall`（默认 8000）→ `OUTPUT_TOO_LARGE`，回 planner 重规划拆细，不原地重试。

### 2.2 计划的步骤类型

| 类型 | 做什么 |
| :--- | :--- |
| `bootstrap` | 补齐验证条件（没测试就补测试，没构建就补构建） |
| `feature` | 改代码达成目标 |
| `verify` | 跑验收并判定 |

planner 每次必做缺口分析：有测试吗？能跑吗？目标缺什么前置条件？缺口先补成 `bootstrap`。

## 3. 状态机

### 3.1 状态

```ts
{ task, repoPath, plan: PlanStep[], cursor, attempts, replans,
  lastFailure?: { code: FailureCode, detail: VerifyResult },
  status: 'planning'|'coding'|'testing'|'done'|'failed',
  terminatedReason?: FailureCode }
```

### 3.2 节点与边

```
plan → code → generate? → test     （仅 generate 步骤经过 generate 节点）

test → code      失败 且 attempts < maxAttemptsPerStep（默认 2）
test → plan      失败 且 attempts ≥ 上限 且 replans < maxReplans（默认 1）
test → code      通过 且 还有下一步
test → done      通过 且 最后一步
test → failed    超出全局预算（步数 / 总尝试 / 时间）

generate → test        成功
generate → generate    失败且 generateAttempts < 1
generate → plan        失败且已重试过
generate → failed      无 replan 额度
```

### 3.3 终止保证

`attempts`、`replans`、`steps` 三个计数器只增不减且各有限值 → 状态空间有限 → 不会死循环。

### 3.4 在哪里改代码（两种模式）

**`branch`（默认，自己用）**：在你的仓库里开 `pct/<runId>` 分支改，不复制。结束时分支留着 review；不满意 `git reset --hard && git checkout -`。

**`isolated`（别人的仓库 / 并发 / CI）**：`git clone --local` 到 `runs/<runId>/work/`，完全不碰原仓库；结束产出 `changes.patch`。

> 在原仓库 `checkout`/`commit` 会触发对方 git hooks。改别人的仓库一律 `isolated`。

**前置检查（`branch` 模式）**：工作区必须干净、不是 `main`/`master`（否则要确认）、必须是 git 仓库。

每次尝试：commit 基线 → 应用 edits → commit（`attempt: <stepId> try-<n>`）；失败 `git reset --hard` 回基线。

`runs/<runId>/` 只放 `run.jsonl` 与 `report.md`；`isolated` 才多 `work/`。**`eval` 强制 `isolated`**，哈希按实际工作副本路径算。

## 4. 工具白名单

**白名单，不用黑名单**（黑名单永远漏）。

| 角色 | 允许 | 禁止 |
| :--- | :--- | :--- |
| planner | 无工具（吃预组装 inventory） | 任何工具调用 |
| coder | `read_file`、`list_files`、`grep`（**只读，没有写工具**） | 写文件、执行命令 |
| tester | `run_command`（仅配置里的 verify 命令，超时 120s） | 读写文件 |

### 4.0 generate 的执行边界（harness 执行）

`generate` 是“跑已有命令 / 受控脚本产出工件”，既不是写代码，也不是补测试。

**两级的顺序写死：先跑项目已有命令（Makefile target / package script），确实需要时才跑本次 run 新建的脚本。**

**“已有”只解决规划质量，不构成安全边界**：feature 步骤可以修改已有脚本，所以 generate 执行的一定是“本 run 视角下的代码”。真正的安全来自 trustedRepo + 清密钥 + 断网 + diff 白名单 + 超时。

- 判定“已有”按**基线时命令是否存在**，不按脚本内容是否被本 run 修改过。
- 新脚本必须先由 harness 落盘并 commit；`argv` 数组直达，**不走 shell**。
- 执行前把脚本快照存 `runs/<id>/scripts/`。
- 执行前后 `git status --porcelain`：变化路径必须 ⊆ `outputs`；碰到测试文件或越界 → `SCRIPT_FAILED`（`output_denied`），回滚。
- 子进程环境清空 `*_API_KEY` / `*TOKEN*` / `*SECRET*`；超时 120s（可配）。
- 子进程 `HOME` / `TMPDIR` 指向 `runs/<id>/sandbox/`，避免污染真实 home（不做文件系统级隔离，脚本仍可能写仓库外路径，报告里必须标注这条残留风险）。
- 网络：`network` 默认 `false`，此时必须 `unshare -n`；不可用则 `SCRIPT_FAILED: network_isolation_unavailable`。
  只有人工 `--allow-unisolated` 可降级，且报告顶部标注“未断网运行”；agent 无权开启。
- 信任边界：`generate` 只允许在**人声明**的 `trustedRepo` 上执行（配置文件或 CLI）。
  agent 不得声明或修改；planner 输出里出现 `trustedRepo` → 忽略并记 `TOOL_DENIED`。
  `isolated` 允许 generate（一次性副本，更安全）；未声明 trusted 的仓库一律拒绝。

### 4.1 落盘校验（harness 执行）

- **`bootstrap` 阶段**：允许**新建**测试文件，禁止修改已有测试
- **`feature` / `verify` 阶段**：测试文件完全只读
- 路径必须在当前 step 的授权列表里；不得越出仓库根（`..` 拒绝，符号链接解析后仍须在仓库内）
- 越权即拒绝，写 `TOOL_DENIED`

### 4.2 哈希：两段式

| 快照 | 时机 | 范围 |
| :--- | :--- | :--- |
| **H0** | run 开始 | 原仓库**已有**测试文件 |
| **H1** | `bootstrap` 结束、红-绿通过后 | 工作副本里**全部**测试文件 |

顺序写死：**红-绿检验 → 冻结 H1 → 才进入 `feature`**。`feature`/`verify` 每步校验 == H1，不等即 `TEST_TAMPERED`。

## 5. 事件日志（append-only jsonl）

每行 `{ seq, ts, runId, type, data }`，文件 `runs/<runId>/run.jsonl`。

```
run_started  plan_proposed  step_started  context_trimmed
edit_applied test_run       verdict       retry
replan       schema_violation  warning   script_run  run_finished
```

`replay` 只读 jsonl 渲染，**不重跑模型**。

## 6. 成本与耗时

每次 run 结束记录：`totalTokens`（按角色）、`estimatedTokens` 与 `actualTokens`、`durationMs`、`modelCalls`、`attempts`、`replans`。这是评测表格的原料，第一天就要采。

## 7. 错误分类（三类必须分开）

```ts
type FailureCode =   // 决定状态机走哪条边
  | 'TEST_FAILED' | 'COMPILE_ERROR' | 'SCHEMA_VIOLATION'
  | 'INFO_INSUFFICIENT' | 'PATCH_CONFLICT' | 'TOOL_DENIED'
  | 'CONTEXT_OVERFLOW' | 'NO_PROGRESS' | 'FLAKY_TEST'
  | 'INVALID_TEST' | 'TEST_TAMPERED'
  | 'STRUCTURED_OUTPUT_UNSUPPORTED' | 'SCRIPT_FAILED'
  | 'OUTPUT_TOO_LARGE' | 'BUDGET_EXHAUSTED';

type WarningCode = 'MODEL_DOWNGRADED' | 'SELFCHECK_UNSUPPORTED'
                 | 'NETWORK_ISOLATION_UNAVAILABLE';  // 只记录，不改变控制流
```

启动期错误（配置不合法、`KEY_PERMISSION_TOO_OPEN`）**直接退出，不是枚举**。

| 错误码 | 触发 | 动作 | 预算 |
| :--- | :--- | :--- | :--- |
| `TEST_FAILED` | 验收命令非 0 | 带失败片段重试 | ≤2 |
| `COMPILE_ERROR` | 编译 / 类型检查失败 | 附首个错误重试 | ≤2 |
| `SCHEMA_VIOLATION` | 输出不合 schema | 回传错误，重出完整对象 | ≤2 |
| `INFO_INSUFFICIENT` | coder 返回 `needMoreInfo` | 回 planner | ≤1（计 replans） |
| `PATCH_CONFLICT` | `oldText` 0 或多个匹配 | 回传候选行号 | ≤2 |
| `TOOL_DENIED` | 越权工具 / 越权路径 | 纠正提示，不计 attempts | ≤1 |
| `CONTEXT_OVERFLOW` | 截断后仍超预算 | 缩小文件集或重规划 | 0 |
| `NO_PROGRESS` | 连续两次 diff 相同 | 重规划；再失败终止 | 0 |
| `FLAKY_TEST` | 同一用例前后不一致 | 标记、记日志、继续判其余 | — |
| `INVALID_TEST` | 自造测试未过红-绿 | 拒绝该测试，判该 step 失败 | ≤2 |
| `TEST_TAMPERED` | H1 冻结后测试被改 | 回滚并判失败 | — |
| `STRUCTURED_OUTPUT_UNSUPPORTED` | 端点不支持该方式 | 切 jsonMode，切不了终止 | ≤1 |
| `SCRIPT_FAILED` | 见下方分流 | logic 重跑 ≤1，infra 直接终止 | ≤1 |
| `OUTPUT_TOO_LARGE` | 单次 CodeResult 的 newText 超 `maxEditCharsPerCall` | **回 planner 拆步**，不计 attempts | 计入 replans（默认 1） |
| `BUDGET_EXHAUSTED` | 步数 / 尝试 / 时间超限 | 终止，记 `terminated_reason` | — |

## 8. 为什么 TypeScript + LangGraph

**TypeScript 是工程选择，不是能力约束**：目标仓库并不都是 JS（creator 是 SpringBoot + Vue，wzry-rag 是 Python），编排语言与被改代码不需要同语言。选它的理由是 Node 24 原生执行 `.ts`（零构建）、LangGraph/LangChain 的 JS 版与 Python 版接口一致。**核心设计与语言无关，换 Python 是平移。**

**为什么不用普通循环**：诚实答案是——状态机本身不需要框架，普通循环 100 行也能写。LangGraph 换来的是：① 中断恢复（checkpoint）② 边显式化、协议可 review ③ 从某步重跑做对比。代价是多一层依赖 + 学它的状态更新语义。

代码留边界：`src/graph/` 只依赖 `Orchestrator` 接口，`src/graph/runtime.ts` 是 LangGraph 实现，可换 native 实现做对比。

## 9. 模型配置

### 9.1 配置文件

`plan-code-test.config.json`（提交，不含密钥）+ `plan-code-test.config.local.json`（gitignore）。

```jsonc
{
  "models": {
    "planner": { "baseURL": "https://api.deepseek.com", "model": "deepseek-v4-pro",
                 "apiKeyEnv": "DEEPSEEK_API_KEY",
                 "thinking": true, "reasoningEffort": "high", "tools": false },
    "coder":   { "baseURL": "https://api.deepseek.com", "model": "deepseek-flash",
                 "apiKeyFile": "/home/ubuntu/.config/pct/deepseek.key",
                 "thinking": false, "temperature": 0.2, "tools": true },
    "tester":  { "model": null }
  },
  "limits": { "maxAttemptsPerStep": 2, "maxReplans": 1, "budgetTokens": 32000,
              "maxSteps": 8, "timeoutMs": 600000 },
  "verify": { "command": "npm test", "timeoutMs": 120000 },
  "runsDir": "runs",
  "selfCheck": true
}
```

### 9.2 规则

1. 优先级：CLI 参数 > 环境变量 > local config > config > 默认值
2. 密钥不进配置：只允许 `apiKeyEnv`（环境变量名）或 `apiKeyFile`（**仓库外**绝对路径），二选一
3. `apiKeyFile` 启动校验权限：**`mode & 0o077 === 0`**（600 / 400 都放行），否则拒绝启动
4. 模型名写**真实 ID**（`deepseek-flash` / `deepseek-v4-pro`），不许别名——别名会静默降级
5. 启动自检 **best-effort**：`/models` 与一次最小 jsonMode 请求，失败只告警；`selfCheck: false` 可关；模型不符记 `MODEL_DOWNGRADED` 告警
6. 配置 zod 校验，坏配置启动即失败
7. 启动打印生效配置（脱敏）：`planner=deepseek-v4-pro/think coder=deepseek-flash/nothink tester=off`

### 9.3 模式与角色

| 角色 / 阶段 | 模型 | thinking | tools | 输出 |
| :--- | :--- | :--- | :--- | :--- |
| planner | `deepseek-v4-pro` | on（high） | 关（吃 inventory） | `jsonMode` → `Plan` |
| coder 1 读 | `deepseek-flash` | off | 开（auto） | 自由文本 |
| coder 2 出改动 | `deepseek-flash` | off | 关 | `jsonMode` → `CodeResult` |
| tester | — | — | — | 只跑命令 |

三条官方约束驱动这个分配：thinking 不支持强制 `tool_choice`；thinking 下 `temperature` 无效；thinking + `tools` 必须逐轮回传 `reasoning_content`，否则 400。

**planner 的输入是 harness 预组装的 inventory**：全量文件清单（排除 `node_modules`/`target`/`.git`）、行数与顶层符号索引、构建配置关键段、测试目录清单、可用 verify 命令候选，以及**可执行命令清单**（Makefile targets、package scripts、`scripts/*.py`）。
planner 排 `generate` 时必须优先选已有命令；`trustedRepo` 不在 PlanStep 里，出现即 `TOOL_DENIED`。

**planner 的步幅校验（计划期，不是运行时保证）**：每个 `PlanStep` 必须填 `estNewLines`：

- `estNewLines ≤ 60` → 该步 `files` 最多 3 个；
- `estNewLines > 60` → 该步 `files` 最多 1 个，且必须继续拆步（骨架 → 解析函数 → 错误处理 → 主流程）；
- 超限的计划直接拒绝并记 `OUTPUT_TOO_LARGE`（或 `SCHEMA_VIOLATION`，取决于是否缺字段）。

运行时仍由 `maxEditCharsPerCall` 兜底，计划期判据不能替代它。

**新建文件的拆法（写死）**：`skeleton` 步骤（≤30 行：imports + 函数签名 + `pass`）+ 每个函数/分支一个 `append` 步骤（≤40 行）。

**append 步骤的上下文**：只给文件骨架 + 目标函数签名 + 已完成部分的一行摘要，**不塞整个文件**（否则失败原因不变）。

默认 `deepseek-v4-pro` 在 thinking 下才有推理能力；`deepseek-flash` 便宜快，用于 coder。

## 10. CLI

```
run    --repo <path> --task "<描述>" [--step] [--dry-run] [--config <file>]
replay <runId> [--html]
report <runId>
list
eval
```

| 模式 | 行为 | 用在哪 |
| :--- | :--- | :--- |
| 自动（默认） | 跑完才交给你 | 评测、无人值守 |
| `--step` | 每步暂停：`y` 继续 / `n` 打回 / `q` 终止 | 日常使用 |

评测一律用自动模式（判据要求人工零介入）；`--step` 结果不计入成功率。

**可看性**：流式每行一个事件；改动当场打印 diff；`replay --html` 生成单文件自包含页面（无框架、无构建）。
