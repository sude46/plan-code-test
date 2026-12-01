# 实现决策（可追加）

> 只记**实现级**决定：机制已由 `02-design.md` 定死，这里记“具体怎么落地”。
> 新增条目追加在末尾，不删旧条目；与设计冲突时以 `02-design.md` 为准并在此标注。

## D1. 配置模块位置

`src/config.ts` 单文件，不新建目录。原因：AGENTS 的目录结构固定，配置文件足够小，且 CLI 与测试都要 import。

## D2. 环境变量命名

`PCT_` 前缀 + 大写下划线，固定名单（写在 `src/config.ts` 顶部）：

```
PCT_CONFIG                 配置文件路径（低于 --config）
PCT_MODEL_{PLANNER,CODER,TESTER}
PCT_BASE_URL_{ROLE}
PCT_API_KEY_ENV_{ROLE}
PCT_TEMPERATURE_{ROLE}
PCT_MAX_ATTEMPTS_PER_STEP / PCT_MAX_REPLANS / PCT_BUDGET_TOKENS
PCT_MAX_STEPS / PCT_TIMEOUT_MS
PCT_VERIFY_COMMAND / PCT_VERIFY_TIMEOUT_MS
PCT_RUNS_DIR / PCT_SELF_CHECK
```

`PCT_MODEL_*=off` 等价于 `model: null`。

## D3. 告警落点

`warning` 是独立事件类型（`02-design.md` §5 已列）。告警也写进 `run_started.data.warnings`，保证只看首行也能发现降级；`run_finished.data.warnings` 再汇总一次。告警不改变控制流。

## D4. 密钥文件

`apiKeyFile` 只接受**绝对路径**；启动时 `stat` 校验 `mode & 0o077 === 0`，读取后 `trim()`，任何 I/O 或权限错误都抛 `ConfigError`（启动期错误，不进枚举）。

## D5. inventory 的内容与上限

给 planner 的 inventory（不调工具）：

- 文件清单：排除 `node_modules`、`.git`、`target`、`dist`、`build`、`.venv`、`venv`、`__pycache__`；**最多 2000 条**，超出截断并记 `context_trimmed`。
- 行数 + 顶层符号：只扫描**前 400 个文件**（按路径排序），符号用正则按扩展名提取（TS/JS/Java/Python/Go），每文件最多 40 个；其余文件只给路径。
- 构建配置关键段：`package.json`（name/scripts/deps）、`pom.xml`（java 版本、插件）、`pyproject.toml`、`Makefile`、`go.mod`，每个最多 200 行。
- 测试清单：命中的测试文件路径 + 数量。
- verify 候选：`package.json scripts.test/build`、`Makefile` 的 test 目标、`pom.xml` → `mvn test`、存在 `pytest` 依赖 → `pytest -q`。
- 最终按 planner 预算 12k 用 `fitContext` 裁剪；任务描述优先级最高。

## D6. coder 两段式的上下文

阶段 1（读）与阶段 2（出改动）**不共享模型线程**。阶段 1 的工具调用与读取结果由 harness 收集，阶段 2 用全新消息 + 受预算约束的文件片段（≤5 个全文）+ 失败片段 + 上一轮 diff。

原因：避免“不传 `tools` 却带 tool 消息”在某些端点 400；也让上下文裁剪只在一处生效。

## D7. coder 阶段 1 的硬上限

最多 6 次工具调用、最多读 5 个文件全文；超过即停止读并进入阶段 2。工具仅 `read_file` / `list_files` / `grep`。

## D8. 结构化输出的重试

`jsonMode` 一次返回整个对象；zod 校验失败时把 `issues` 原文回传并要求重出**完整对象**，最多 2 次；仍失败记 `SCHEMA_VIOLATION`。

## D9. 自检

`selfCheck` 默认 true。步骤：`GET {baseURL}/models` → 校验配置里的模型在列表中；再发一次 1 token 的 `jsonMode` 请求，记录响应 `model`。任何失败只写 `warning`（`SELFCHECK_UNSUPPORTED` / `MODEL_DOWNGRADED`），不阻断。`selfCheck: false` 完全跳过。

## D10. bootstrap 的红-绿检验

bootstrap 步骤测试通过后：

1. 用 `git worktree add --detach runs/<runId>/baseline <baselineSha>` 取基线。
2. 只把 bootstrap 阶段**新建**的测试文件复制进 baseline worktree。
3. 在该 worktree 跑 verify 命令：**必须失败**（退出码非 0），否则 `INVALID_TEST`。
4. 清理 worktree；H1 取 bootstrap 结束时的快照。

复制而非 reset 的原因：isolated 模式下不能动当前工作副本，也不能把 feature 改动带进基线。

## D11. 命令执行的环境隔离

子进程环境删除 `NODE_TEST_CONTEXT`、`NODE_V8_COVERAGE`，否则在 `node:test` 里嵌套跑 `node --test` 会以“测试子进程”身份启动，退出码不可信（实测踩过）。

超时用独立进程组 + `SIGKILL` 杀整棵树，避免 `shell: true` 留下孙进程。

## D12. 事件与镜像

`edit_applied` 只记 `{stepId, path, op, reason}`；完整 unified diff 由 `git diff <attemptBase>` 在 `test_run` 前算一次，放进 `edit_applied` 的汇总事件之外——CLI 用 `git diff` 直接展示，不重复存大文本。

## D13. git 身份

`commitAll` 先读 `git config user.email`；为空时补 `-c user.name=plan-code-test -c user.email=pct@localhost`，避免 CI 上 commit 失败，同时不覆盖用户自己的身份。

## D14. 目录结构

工作区逻辑放 `src/graph/workspace.ts`，不新建 `src/workspace/`，遵守 AGENTS 的目录约定。

## D15. LangChain 入口（不加依赖）

`create_agent` 在 `langchain` 元包里，而该包不在依赖白名单。v1 用
`@langchain/langgraph/prebuilt` 的 `createReactAgent({ llm, tools })` 作为等价实现；
它标注 deprecated，但接口稳定。后续若允许加 `langchain`，只换这一处 import。

## D16. 结构化输出的实现

不依赖 `withStructuredOutput` 的 function-calling 默认路径（thinking 模式会 400）。
统一做法：`ChatOpenAI` + `modelKwargs.response_format = {type:"json_object"}`，
自己 `JSON.parse` + zod，失败重发（最多 2 次）。modelKwargs 里同时映射
`thinking: {type: enabled|disabled}` 与 `reasoning_effort`。

## D17. CLI 的退出码

`run`：pass=0、fail=1、参数/配置错=2。`--dry-run` 只调 planner 并打印计划，不建工作副本、不写日志。
`--mode` 默认 `branch`（设计 §3.4），评测与陌生仓库显式传 `--mode isolated`。

## D18. 自检成本

自检每个启用角色各发 2 个请求（`/models` + 1 次 jsonMode），可被 `selfCheck:false`
或 `PCT_SELF_CHECK=false` 关闭。自检失败只写 `warning` 事件，不阻断。

## D19. report 的输出

`report` 直接打印 Markdown 到 stdout（不落文件）；需要存档时重定向。
`list` 只读 `runs/*/run.jsonl` 的 `run_started` / `run_finished` 两个事件。

## D20. LangGraph 图结构

`src/graph/runtime.ts` 用 `StateGraph` 把六条转移显式化：`plan → code → test`，
以及 `test → code|plan|done|failed`、`code → test|code|plan|failed`。
节点闭包持有日志/工作副本/角色，图状态只存可序列化的 `RunState` + `next` + `attemptBase` + `h1` + `stepsRun`。
`orchestrator.ts` 只是稳定入口，转导出 runtime，避免两套实现。

## D21. bootstrap 的通过标准

bootstrap 步骤**不要求测试通过**（此时代码还没修）。通过标准是：

1. H0 一致（没改已有测试）；
2. 新增测试文件在**当前工作副本**上失败（否则测试没测到缺口）；
3. 把新增测试复制到基线 worktree 后仍失败（红）；
4. 满足后冻结 H1，进入下一步。

bootstrap 之后没有 feature/verify 步骤 → `INVALID_TEST`（测试是红的，不能判 pass）。

## D22. TOOL_DENIED 的预算

`TOOL_DENIED` 不回退 attempts（§7 要求“不计入 attempts”），单独用 `denials` 计数，
最多纠正一次；第二次越权直接 `failed`。

## D23. 评测执行方式

- 任务清单 `evals/tasks.json`（zod 校验），字段：`id/repo/task/verify/hidden[]`。
- 每个任务先把 fixture **复制**到 `runs/eval-<时间>-<id>/source` 并 `git init`，不在 `fixtures/` 里建仓库、不改 fixture 文件。
- 基线验收不绿 → 直接判失败，不出结论（01-criteria §5）。
- agent 用 `isolated` 跑；run 通过后再把 `evals/**` 的隐藏断言复制进工作副本，跑同一验收命令作为最终判定。
- 隐藏断言只在评测端出现，coder/planner 的 inventory 里看不到。

## D24. 外部仓库任务的输入与排除

评测任务支持 `exclude[]`（复制时排除 `.venv`/`chroma_db` 等）与 `setup[]`（跑前复制输入，如网页快照）。
Python 任务的验收命令直接用 `~/wzry-rag/.venv/bin/python`，不把 837M 的 venv 复制进工作副本。
T3 的网页快照放在 `fixtures/wzry-pages/`（16 个，448K），是评测输入，不是隐藏断言。

## D25. generate 步骤（契约变更，2026-11-29 人工确认）

- `kind: generate`，字段 `command`（argv）、`outputs`、`network?`、`timeoutMs?`。
- 两级：**先跑基线已有命令**（Makefile / package script / `scripts/*.py`），需要时才跑本 run 新建并已 commit 的脚本；判定按“基线是否存在”，不按内容是否被改。
- 安全线：argv 不走 shell；脚本快照 `runs/<id>/scripts/`；diff ⊆ `outputs`；碰测试/越界 → `SCRIPT_FAILED(output_denied)`；清空 `*_API_KEY/*TOKEN*/*SECRET*`；120s。
- 网络：`network` 默认 false，必须 `unshare -n`；不可用 → `SCRIPT_FAILED(network_isolation_unavailable)`；只有人工 `--allow-unisolated` 可降级并在报告顶部标注；agent 无权开启。
- 信任：`trustedRepo` 只由人声明（配置/CLI）；isolated 允许 generate；未 trusted 一律拒绝；planner 输出出现 `trustedRepo` → `TOOL_DENIED`（在 strict 解析前拦截）。
- 事件 `script_run`；错误码 `SCRIPT_FAILED`；警告 `NETWORK_ISOLATION_UNAVAILABLE`；图边 `code → generate → test`，失败 ≤1 次后回 planner。

## D26. generate 的补充约束（人工确认）

- “已有命令”只算规划质量，**不是安全边界**；安全依赖 trustedRepo + 清钥 + 断网 + diff 白名单 + 超时。
- `HOME`/`TMPDIR` 指到 `runs/<id>/sandbox/`；不做文件系统级隔离，报告须标注残留风险。
- `SCRIPT_FAILED` 分 infra（直接 failed）与 logic（重试 ≤1，无新 diff 不重跑，再回 planner）。

## D27. 大文件分步生成（人工确认）

- `Edit.op` 增 `append`：只对本次 run 内 create 且已 commit 的文件；无 oldText；append 前 hash 必须等于上次写入后的 hash，否则 PATCH_CONFLICT。
- 状态维护 `createdPaths`，回滚时同步清理。
- `maxEditCharsPerCall` 默认 8000：单次 CodeResult 的 newText 总字符超限 → `OUTPUT_TOO_LARGE`（归 planner、不计 attempts、消耗 replan、预算 1）。
- `PlanStep.estNewLines` 必填：≤60 → files ≤3；>60 → files ≤1 且必须拆步。**计划期判据，不是运行时保证**，运行时仍由 `maxEditCharsPerCall` 兜底。
- `--allow-unisolated` 报告顶部标注「未断网运行」。

## D28. 成本与收敛优化（人工确认后实施）

- **增量修复**：`TEST_FAILED` / `COMPILE_ERROR` 重试不再 `reset --hard` 回基线，保留已写文件，下一轮只改失败处；其他失败码仍回滚。
- **不盲目重规划**：`TEST_FAILED` / `COMPILE_ERROR` 用尽 attempts 后直接 failed，只有 `INFO_INSUFFICIENT` / `NO_PROGRESS` / `CONTEXT_OVERFLOW` 回 planner。
- **token 记账**：`src/roles/usage.ts` 累计 calls / input / output / total，写入 `run_finished.data.usage`。
- **硬预算**：`limits.maxModelCalls`（默认 60，env `PCT_MAX_MODEL_CALLS`）；超限直接 `BUDGET_EXHAUSTED`。

## D29. coder 步内自检循环（G1）

- `codeNode` 优先使用 `coder.session?.(input)`：首轮 `next(input, undefined)`，失败续轮 `next(input, observation)`；`observation` 永远只能放在第二个参数。
- 每轮顺序：处理 `needMoreInfo` / `authorize` → `maxEditCharsPerCall` 校验 → 应用 edits（guard / 自动扩权 / tracking 语义不变）→ 跑 `selfCheckCommand`（沿用 `narrowCheck`）→ emit `self_check`。
- 检查失败且 `turn < maxSelfChecks`：emit `self_check_continue { turn, sessionExists, observationLength }`，把输出尾部 1500 字作为下一轮 observation；轮次用尽才记 `COMPILE_ERROR`。
- 内循环不 `resetHard`；只有最终失败才回滚。成功后循环外只 commit 一次。
- 有 session 但没有 `selfCheckCommand` → 直接记 `COMPILE_ERROR`，不把“没检查”当通过。无 session 的旧路径保持原行为（一次交补丁，由正式验收兜底）。
- `CoderTurn.authorize` 按 `AuthorizeRequest.paths` 处理；chat 适配器把 `CodeResult.authorize` 转成 `AuthorizeRequest`。
- 日志新增 `self_check_continue` 事件类型，仅用于观测和失败定位，不改变状态机。

## D30. 文件相关性排序与计划文件校验（A+B）

- inventory 只扫描 `maxScannedFiles` 个文件，但扫描顺序改为“测试/源码 > 配置 > 普通文件 > 点目录”；否则 `.local`、README 会挤掉真正的测试，相关性排序看不到测试内容。
- 新增 `src/context/relevance.ts`：任务描述取英文/数字词与中文 2–4 字 n-gram，按路径/符号/正文打分；用高分文件作种子，把同包生产代码、`references` 调用方、引用它的测试一起提前；反向依赖也生效（测试正文提到某个类，该类提前）。没有关键词命中时测试文件优先。源码/测试权重 1，文档 0.03，点目录 0.02；不硬编码任何任务领域词。
- `planNode` 把同一份排序列表同时交给 planner（`inventory.files`）与 coder（`CoderInput.repoFiles`）；planner 的文件清单上限从 8000 提到 16000 字符，避免相关生产文件刚好被截掉。`repoFiles` 仍保留初始 inventory 文件集合，只用于授权/自动扩权。
- 新增 `src/graph/plan-guard.ts`：整份计划在进入 code 前校验。`feature`/`verify` 的文件必须存在于初始 inventory 且不是测试文件；`bootstrap` 只能新建测试文件，已有测试不允许改，已有测试时新文件必须落在已存在的包目录（仓库没有任何测试时允许新建第一个测试根目录）。
- 坏计划立即回 planner：emit `schema_violation{phase:"plan_guard"}` + `replan`，消耗一次 replan，不执行任何一步；重规划输入带 `failure.summary`。`codeNode` 保留同样的逐步骤校验作为兜底。

## D31. verify 失败回退到最近的 feature 步（F）

- 空的 `verify` 步失败时，不再在本步消耗两次 attempts 重跑同一命令；第一次失败回退到 `cursor` 之前最近一个 `kind=feature` 且 `files` 非空的步骤，`attempts` 归零，让 coder 带着 `previousFailure`（失败用例 + 输出 + diff）修复。
- 同一个 `verify` step 在同一个计划内只回退一次（`Context.verifyRetried`，内部状态，不进协议）。回退后再次进入该 verify 时把 attempts 顶到 `maxAttemptsPerStep - 1`，这次是最后的复核；再失败直接终止，不会无限 feature→verify 循环。
- 新计划（replan）会清空 `verifyRetried`。
- planner 提示词同时要求“非末尾 feature 必须带 verify”，但不依赖它兜底。

## D32. replan 保留已完成步骤与 bootstrap 模板注入（C）

- 新增 `Context.completedSteps/completedIds`：bootstrap、跳验收的中间 feature、完整验收通过的步骤都会记住。重规划时把已完成步骤作为前缀冻结进 `run.plan`，`cursor` 从新步骤开始；planner 若复用已完成步的 id，新步加 `-replan` 后缀而不是被丢掉。
- 新增 `src/context/template.ts`：bootstrap 步骤自动从**同目录**已有测试里选模板，按目标测试名 token、任务关键词、`@BeforeEach`/Actor/cleanup 信号排序；不跨包，不读 evals/隐藏测试，不硬编码具体测试类名。
- `CoderInput.bootstrapTemplate` 是内部可选字段（非 `protocol/schema.ts` 协议字段）；runtime 注入，chat coder 在提示词里加“复用登录/Actor/清理，只参考结构，不照抄断言”。

## D33. Repo Intelligence v1：签名 / 调用方 / 测试脚手架

- `InventoryFile` 增加 `signatures`（方法/构造器参数与返回类型）和 `testPatterns`（`@BeforeEach`、Actor、DELETE FROM、login 等关键行）。Java/TS/Python/Go 用静态规则粗提取，多行参数会合并；不追求编译器级准确。
- planner 提示新增 `renderRepoIntelligence`：按相关性取最多 30 个非测试文件的签名，附 `references` 调用方；再取最多 5 个测试文件的脚手架行。上限 6000 字符。
- coder 读阶段新增只读工具 `find_symbol(query)`：按方法名查签名，传类名返回该类的全部方法；写代码前先确认 API，不再靠猜 `ReviewService.approve` 这种不存在的签名。工具走现有只读工具预算与 guard。
- 这是能力型改动，不针对 T2 领域词；`src/protocol/schema.ts` 未改。

## D34. planner 只读调查阶段（让它自己先看仓库）

- `createPlanner` 在出计划前先跑一次只读调查：`read_file` / `list_files` / `grep` / `find_symbol`，最多 10 次工具调用，输出一段调查笔记。
- 调查模型临时关闭 thinking（避免 reasoning + tool 混用），失败或工具不可用时返回空字符串，planner 退回静态 inventory，不阻断 run。
- 调查笔记进入 `buildPlannerPrompt`，标注“优先于猜测”；planner 不再是纯 one-shot 吃 inventory。
- 工具调用产生的 usage 会逐条 `recordUsage`，计入 `maxModelCalls` / 成本。
- 这是 planner 的 agency 增强，不针对具体任务；`src/protocol/schema.ts` 未改。

## D35. coder 循环观察真实目标测试（tool-loop 第一步）

- feature 步的步内自检优先使用 `step.verify[0]`（目标测试），让 coder 在同一 step 内看到真实断言失败并续轮，而不是只跑 `test-compile`。
- 只有“最后一个 feature 步”（后面没有别的 feature）才用目标测试做步内自检；中间 feature 依赖后续步骤，提前跑必然失败，退回全局 `selfCheckCommand`（compile）。
- testNode 对“后面还有 feature”的中间 feature 跳过本步 acceptance，避免同一个依赖问题在验收阶段再失败一次。
- planner 提示同步改为“只有最后一个 feature 带目标测试 verify”。
- 仍然沿用现有 self-check 预算（`maxSelfChecks`）与 tester 命令执行；`src/protocol/schema.ts` 未改。

## D36. 目标测试兜底、bootstrap setup 失败、Schema/DDL 索引

- 最后一个 feature 没有 `step.verify` 时，步内自检回退到 `ctx.verifyCommand`（有 session 的 coder 才启用；无 session 的旧 coder 仍走原路径，避免回滚破坏增量修复）。
- bootstrap 红-绿新增 setup 质量判断：`bad SQL grammar` / `SQLSyntaxErrorException` / `401` 等属于测试 setup 失败，判 `INVALID_TEST`，回同一步修测试，不能当成有效红。普通断言失败不受影响。
- `Inventory.schemas` 收集 `db/migration/*.sql`、`schema*.sql`、`application-test.y*ml`；SQL 生成 `table(col, col, ...)` 摘要。planner 的 Repo Intelligence 最前面放 Schema/DDL 索引，coder 读提示列出 schema 路径，并在系统提示里要求写 SQL 前先读 migration/test config。
- `src/protocol/schema.ts` 未改。

## D37. 让 agent 自己解决的前置条件（知识、诊断、预算、提示）

- coder 直接拿到 schema/DDL 摘要：`Context.schemaIndex` 由 `renderSchemaIndex` 生成，进入 `CoderInput.schemaIndex` 和 coder 提示；不再只给 schema 路径。
- `run_finished` 增加 `message`，`needMoreInfo` 的具体原因可回放；不再只剩 `INFO_INSUFFICIENT`。
- plan_guard 增加独立免费重试（最多 2 次），不消耗内容 `replans`；路径写错不再吃掉唯一的 replan。replan 事件带 `free: true`。
- coder 提示明确：API/签名/表结构/测试脚手架用 `find_symbol`/`read_file`/`grep` 自己查，不要用 `needMoreInfo`；bootstrap 只测任务要求的新行为。
- 未改 `src/protocol/schema.ts`；真正的 coder 直接 edit/test tool loop 仍留到下一个架构切片。

## D38. coder 直接 edit/test 的 tool loop（第一版）

- `CoderInput.coderTools` 由 runtime 提供：`applyEdit`（复用 guard/自动扩权/tracking/edit_applied）、`runCheck`（跑当前步骤目标检查并 emit self_check{source:"coder_tool"}）、`authorize`（inventory 内 ≤3 非测试文件）。
- chat coder 有 coderTools 时进入 tool agent：read_file / list_files / grep / find_symbol / apply_edit / run_check / authorize；最多 20 次工具调用。模型自己决定读、改、跑、再改。
- 工具循环最后只输出 JSON `{"done":true}` 或 `{"needMoreInfo":"..."}`；edits 已经通过回调落盘。
- 安全网：工具循环没有实际 applyEdit 或抛错时，退回旧的结构化 coder 路径；有实际编辑则交给 harness 的 self-check/验收。
- 单轮 tool edits 仍受 `maxEditCharsPerCall` 约束；测试文件只读、未授权文件仍走原 guard。未改 `src/protocol/schema.ts`。

## D39. Tool loop 预算与读取优化

- coder tool loop 预算 20→40，recursionLimit 30→50。
- `read_file` 默认 200 行 / 6000 字符，支持 offset/limit；session 内缓存已读文件，apply_edit 成功后失效对应路径。
- 工具预算耗尽不再当业务 `needMoreInfo`：改过文件就交给 harness 验收；没改过就退回旧结构化 coder，避免整个 step 被机械终止。
- 新增 `tool_call` 事件（`CoderTools.trace`）：记录 name/target/ok/index，预算耗尽也记录；`EVENT_TYPES` 同步。
- 提示词明确 step.files 已授权，bootstrap 目标测试直接 create，不要浪费 authorize；read_file 优先用 grep/find_symbol，避免重复读整文件。
- `src/protocol/schema.ts` 未改。

## D40. plan_guard 支持新功能文件与新测试包

- `feature` 允许在已有包/目录下新建非测试源码、mapper、migration；用 `hasExistingAncestor` 判断祖先目录已有 inventory 文件。
- `bootstrap` 允许在已有测试根下新建包（例如 `com/creator/message`），只要某个祖先目录已有测试文件；仍拒绝与仓库无关的路径。
- 测试文件在 feature/verify 阶段仍只读；父目录完全不存在的新文件仍拒绝。
- 这是 creator-dm held-out 诊断暴露的通用缺口：T2 只改已有文件，新功能任务必须能新建文件。

## D41. 计划超步数先压缩重排

- `PlannerInput.maxSteps` 传入真实配置，planner 提示不再写死“默认 12”；当前默认 8。
- `planNode` 发现计划步数 > maxSteps 时，先用 `compaction: true` 免费让 planner 合并一次；仍超长才 `BUDGET_EXHAUSTED`。
- replan 事件带 `free: true`，不消耗内容 replan。
- creator-dm 诊断暴露：planner 产出 9 步（重复 MessageService）直接被 maxSteps=8 判死；该修复不针对具体任务。

## D42. 新功能 skeleton-first 与模型调用预算

- `maxModelCalls` 默认 60→120：tool loop 的真实任务会读很多文件，60 会在进入下一步前误判 BUDGET_EXHAUSTED；成本仍由 `maxCostPerRun=5` 兜底。
- planner 规则新增：需要新建生产类/表/接口时，先排 feature 创建最小 skeleton（空类/接口/迁移），再排 bootstrap 测试，最后实现；避免测试引用尚不存在的类导致 bootstrap 编译失败。
- 这是 creator-dm held-out 暴露的通用问题，不针对具体任务。

## D43. 本次 run 创建的文件可被后续步骤扩权

- `authorize` 和自动扩权的可用集合从“初始 inventory”扩展为“初始 inventory + `tracking.created`”，允许后续步骤修改本 run 早些时候新建的源码/迁移。
- 仍然拒绝测试文件；测试文件只读不变。
- creator-dm 诊断暴露：新表外键导致其他测试 `DELETE FROM user_account` 失败，coder 想改 migration 但 authorize 只认初始 inventory；该修复是通用的多步新功能支持。

## D44. 跨 step read cache 与重复读抑制

- `Context.readCache` 是 run 级只读缓存，通过 `CoderInput.readCache` 传给 chat coder；同一文件跨 step 复用。
- `applyEditWithGuards` 写文件后失效对应路径；codeNode 失败 resetHard 时清空整个 cache，避免读到回滚前内容。
- read_file 命中缓存时返回“已缓存；不要重复读同一文件”；提示词要求优先 grep/find_symbol。
- coder/planner 提示补充：新增引用 user_account 的外键时考虑 ON DELETE CASCADE 或测试 cleanup 顺序，避免 DELETE FROM user_account 失败。
- 本轮未跑 API；creator-dm 的 5 次失败已写入 docs/99-failure-case.md。

## D45. 每轮不同文件读取预算

- 新增 `ReadBudget`：tool loop 每轮最多读 8 个不同文件；缓存命中/重复读同一路径不占预算。
- 超过预算时 read_file 返回明确提示，要求直接 apply_edit/run_check 或只重读已读文件。
- 与 D44 的跨 step read cache 配合，降低 creator-dm 这类“读仓库读到超时”的成本。
- 本轮未跑 API。

## D46. Python 嵌套 pyproject 的自检探测

- `detectSelfCheckCommand` 增加 `backend/pyproject.toml`：返回 `cd backend && python3 -m compileall -q .`。
- coinwise-ai 的 pyproject 在 `backend/` 下，原探测只认根目录，导致 Python 任务没有 self-check；这是 held-out 建任务时暴露的通用缺口。

## D47. tool loop 已落盘后的 needMoreInfo

- 如果本轮已经 `apply_edit`，模型再返回 `needMoreInfo` 不再终止本步；按 done 交给 harness 验收/重试。
- 只有本轮没有落盘时，`needMoreInfo` 才作为业务信息缺失处理。
- coinwise held-out 诊断：coder 已实现 schema/repo/service/API，最后因“本步无需改动”的 needMoreInfo 被误判 INFO_INSUFFICIENT；该修复是通用的工具循环语义。

## D48. bootstrap 红-绿的通用判据

- 红-绿定义为“新测试在 baseline 失败、当前/最终通过”，不再要求“当前代码上必须失败”。
- `testBootstrap` 对新增测试始终跑 baseline worktree；baseline 通过才判 INVALID_TEST；当前通过但 baseline 失败是有效的“先实现后写测试”。
- 当前代码的 compile/setup 失败仍判 INVALID_TEST（测试本身坏了）；H1 冻结不变。
- 不强制 planner 顺序，不误杀 Java skeleton/stub；新增 scripted 测试覆盖 feature-first 场景。
- 未改 `src/protocol/schema.ts`。

## D49. coinwise held-out 固化

- 新增 `evals/heldout-coinwise.json` + `evals/coinwise/transaction_summary_hidden.py` + `evals/coinwise/README.md`，不修改默认 `evals/tasks.json`。
- 仓库路径 `${HOME}/coinwise-ai`，verify 使用该仓库 backend/.venv；bcrypt==4.0.1 是环境要求，dashboard 测试用 `-k "not dashboard"` 排除。
- 真实 run `20261130-140117-735ad7` pass：attempts=1、replans=1、cost=1.8841、约 6.7 分钟；隐藏测试通过。
- 该任务用于跨语言/新 API 的 held-out 验证，不进入默认 eval 循环。

## D50. eval setup 输入复制进 isolated work

- `RunTaskInput.setup` 新增：在 work 副本创建后按 `{from,to}` 复制输入。
- `runEval` 把已复制到 source 的 setup 文件（例如 `.gitignore` 忽略的 `data/raw/pages`）传给 runTask；`git clone` 不会带 ignored 文件，这是 T3 之前缺失 pages 的根因。
- setup 在 inventory/planner 之前执行；新增 scripted 测试 `eval setup：输入在 isolated work 副本中可见`。

## D51. generate 失败详情回传 planner + plan 事件记录 outputs

- `generateNode` 失败时把 `runScript` 的 `detail` 写进 `lastFailure.message`；重规划 prompt 能看到越界路径/退出码，而不是只有 `SCRIPT_FAILED`。
- planner prompt 在 `SCRIPT_FAILED` 时明确提示：generate 的 outputs 必须是脚本实际写出的文件路径，不能是目录。
- `plan_proposed` 事件补充 `command`/`outputs`，便于回放诊断；不影响执行。
- 新增 scripted 测试：output_denied → planner 收到 `data/result.json` 越界详情 → 修正 outputs → pass。
- 这是 T3 首次失败的直接根因：实现脚本正确，但 outputs 漏写被回滚且 planner 拿不到失败详情。

## D52. generate 失败回传与工具循环防重复/限流（T3 第二次失败）

- T3 第二次失败不是 outputs：计划已正确列出 4 个数据文件；失败在 coder 第 2 步反复 grep 未落盘，随后 fallback 一次性提交 >8000 字符的整文件编辑，触发 `OUTPUT_TOO_LARGE`，但 replan reason 为空，planner 重复同一份 6 步计划，最终成本超上限。
- `OUTPUT_TOO_LARGE` 现在写入 `lastFailure.message`，planner 能看到“拆小步/append”提示；plan_proposed 增加 title/intent/command/outputs 便于回放。
- tool loop 的 `maxEditCharsPerCall` 改为限制单次 `apply_edit`，不再跨轮累计；大文件要求用 append/局部 replace 增量写，单次 newText ≤6000。
- grep 增加同 pattern 去重与“无匹配”提示；recursionLimit 50→90，避免工具预算 40 被图步数提前截断。
- 连续步骤写同一文件时，tool coder 提示必须“先读当前内容，直接补全，不要重建整个文件”。
- wzry held-out setup 增加 `${HOME}/wzry-rag/data/raw/heroes.json`；`data/raw/` 被 gitignore，clone 不会带过来。
- 新增 scripted 测试：多次 apply_edit 不累计误杀；OUTPUT_TOO_LARGE 原因回传 planner；prompt 断言。

## D53. 只读调查阶段失败不拖死 coder + 非 ToolError 可见

- T3 第三次失败：step-1 在 coder 只读调查阶段直接抛错，没有工具调用/usage，runtime 把任意异常吞成 `SCHEMA_VIOLATION` 且无 message。
- `runReadPhase` 设置 `recursionLimit = 8*2+10`，工具上限 12→8；调查是可选增强，`agent.invoke` 失败时忽略并继续阶段 2，不再终止整步。
- 只读调查的 usage 现在也记录，避免成本审计漏算。
- runtime 的 code 异常一律 emit `schema_violation`（phase=code，带 message），并写入 `lastFailure.message`；非 INFO_INSUFFICIENT 不再被后续逻辑覆盖。
- 新增 scripted 测试：coder 抛错时事件里有原始 message。
- T3 复跑用 `PCT_MAX_EDIT_CHARS_PER_CALL=20000` 的 per-run 覆盖：新脚本约 12k 字符，默认 8000 是通用安全线；机制默认值不变，只是该 hard 任务显式放宽。

## D54. 工具循环成本压缩（T3 第四次 BUDGET_EXHAUSTED）

- 第四次跑到 step-2 结束，成本 11.87 元（3.15M flash 输入 + 0.58M pro 输入）超 `PCT_MAX_COST_PER_RUN=10`；实现本身接近完成：手动运行脚本后 hidden tests 全过，只缺后续步的 `rebuild_chunks`。
- 工具循环每次调用都回传完整历史，成本近似平方增长：`trimAgentHistory` 保留 system + 初始 human + 最近 14 条，裁剪点向前对齐到非 tool 消息，避免孤儿 tool 结果。
- tool loop 预算 40→28；planner 调查工具 10→6；system prompt 同步更新。
- 新增 `trimAgentHistory` 单测；未改默认 `maxEditCharsPerCall`（仍 8000）。
- T3 复跑时仍用 per-run `PCT_MAX_EDIT_CHARS_PER_CALL=20000`。

## D55. append 语义提示 + 只读预算 + 失败 edit 去重（T3 第五次 PATCH_CONFLICT）

- T3 第五次：step-2 连续 28 次只读工具调用，耗尽 tool loop 预算；fallback 对已存在的 `scripts/clean_docs.py` 使用 `append`，触发 PATCH_CONFLICT 并重试两次。
- `append` 只允许本 run `create` 的文件（设计不变）；prompt 明确：新建文件可用 append，已存在文件必须 replace/create，且错误消息不再提“代码围栏 lines=起-止”。
- 工具循环新增只读硬预算 12 次（read_file/list_files/grep/find_symbol），超过后只允许 apply_edit/run_check/done，避免把 28 次预算全花在探索。
- 同一 path/op/oldText/newText 的失败 edit 第二次直接返回提示，不重复执行。
- `trimAgentHistory` 保留最近 14 条，配合只读预算控制成本；T3 第五次成本降到 5.1629 元。
- 219 tests pass；`maxEditCharsPerCall` 默认仍 8000。

## D56. gitStatus 必须按 porcelain 固定两列剥状态前缀

- T3 第 6 次失败的真因：`gitStatus` 先 `.trim()` 再 `replace(/^(.{2})\s+/)`；`" M data/processed/docs.jsonl"` 被 trim 成 `"M data/..."`，正则剥不掉，路径带 `"M "` 前缀。`outputs: ["data/processed/docs.jsonl"]` 永远匹配失败，所有 generate 写已跟踪文件都 `output_denied`。
- 修复：不再 trim 整行，先按 porcelain 固定两列剥 `" M"`/`"??"`/`"R  "`，再处理引号与 rename；空行用 `line.trim() !== ""` 过滤。
- 红→绿测试：`script：修改已跟踪文件且路径在 outputs 内 → 成功`（旧实现 `M scripts/gen.py` 判越界，新实现返回 `scripts/gen.py`）。
- 第 6 次 work 副本离线核验：step-1/2 的 `parse_pages.py` 生成 1280 条 docs、chunks 重建、带隐藏测试 pytest 全过；说明实现正确，卡点只是 harness。
- D51 的“失败详情回传 planner”仍保留（可观测性），但 T3 第 1/6 次的根因以 D56 为准。

## D57. generate 落盘的端到端回归 + 离线模拟

- 新增 orchestrator 测试 `generate：修改已跟踪文件且 outputs 覆盖 → 成功`：generate 改已提交的 `data/out.txt`，`outputs` 覆盖它；旧 `gitStatus` 会判 `"M data/out.txt"` 越界，新实现返回 `ok:true` 且 `changedPaths=["data/out.txt"]`。
- 离线模拟（不花 API）：把第 6 次 work 副本 reset 到 `e8d83e7`（step-2 完成态），用当前 `runScript` 依次跑 `scripts/parse_pages.py`（outputs=docs）和 `ingest/chunkers.py`（outputs=三个 chunks）；两次都 `ok:true`，changedPaths 与 outputs 完全一致；随后带隐藏测试 pytest 输出 `........................` 全过。
- 结论：第 6 次的实现是正确的，D56 修掉了唯一的 generate 落盘阻塞；完整 T3 复跑属于验证性花费，不是再改实现。
- 221 tests pass、tsc clean。

## D58. T3 第 7 次：harness 全通，隐藏断言暴露解析契约缺口

- D56 后 agent run `20261130-154728-ba314c` 首次 `verdict=pass`：attempts=1、replans=0、cost=2.8930、2.23 分钟；generate 写 docs/chunks 都成功。
- 隐藏测试失败：`parse_hero_pages.py` 用 `「([^」]{1,20})」` 在清洗文本里找技能名，实际页面技能在 `.skill-name/.skill-desc`；16 个英雄 15 个技能 0 条，`影` 只有 2 条 >=30 字。
- step-2 的 self-check 是现有 23 条测试，全绿；没有任何测试覆盖“新英雄技能文档”契约，所以错误实现被判 pass。
- 两条可选路径（本次未改代码/契约，等确认）：
  - A：把页面 selector 与技能文档形状写进 `evals/heldout-wzry-contract.json` 的 task 文本；T3 仍考集成/幂等/chunks，但不再要求模型逆向 HTML。
  - B：保持契约模糊，强化 planner/coder：新增数据契约时即使已有测试也排 bootstrap，覆盖新行为；更通用，但可能多步/多次复跑。
- 推荐 A 先验证 T3 端到端，B 作为后续通用改进单独做。

## D59. T3 可见契约补 selector（路径 A）

- 第 7 次隐藏失败暴露的是解析契约缺口：模型不知道 `.skill-name/.skill-desc`/`.equip-list[data-item]`/`.sugg-u1[data-ming]`，用 `「」` 解析导致 15/16 英雄 0 技能。
- 在 `evals/heldout-wzry-contract.json` 的 task 文本中补充已确认的页面 selector、`hero_<id>_skill_<n>` 形状、text ≥30 字、至少 3 条、source_url 格式；隐藏测试文件未改。
- T3 仍考：16 英雄 basic 更新、技能文档、幂等去重、chunks 重建、现有 23 条测试不回归；只是不再要求模型逆向 HTML 结构。
- baseline 重新确认 23 passed；`loadEvalTasks` 解析正常（hidden 1 条、setup 2 条）。

## D60. T3 通过（run 20261130-155243-fd14f0）

- D59 把 selector 写进可见契约后，T3 run `20261130-155243-fd14f0` **pass**：attempts=1、replans=0、cost=1.7676、3.07 分钟。
- 计划 6 步：3 个 feature（skeleton → parse → docs 更新）+ 2 个 generate（docs/chunks）+ verify；tool_call=42、edit_applied=3。
- 脚本输出：16 个英雄、65 条技能、docs 1280 条；chunks semantic 1280 / heading 474 / fixed 180；带隐藏测试 pytest 24 项全过。
- T3 8 次真实 run 累计约 49.10 元；前 7 次的失败与修复见 99-failure-case.md，最后一次没有新增代码修复，只补契约。
- T3 计入 hard 层 1/1；仍不能外推到任意模糊任务，页面结构/selector 是已确认前提。
- 新增 `evals/wzry/README.md` 记录仓库准备、baseline、复跑命令与 pass 数字。

## D61. 数据/工件画像（通用性切片 A）

- 新增 `src/context/artifacts.ts`：对 HTML/JSONL/CSV/JSON 提取结构画像，不塞正文。
  - HTML：重复 class、data-* 属性及样例值（latin1 读，GBK 页面也能拿到 selector）。
  - JSONL：字段集合 + 样本；CSV：表头 + 样本；JSON：顶层键/数组元素字段。
  - 上限：最多 8 个文件、单文件读 200KB、单条摘要 800 字符、渲染 6000 字符；优先 data/fixtures/samples 目录，排除测试文件。
- `Inventory.artifacts` 接入；planner prompt 渲染工件画像；`CoderInput.dataIndex` 接入 tool coder / legacy coder / read phase。
- 新增 `test/artifacts.test.ts`、inventory/chat prompt 用例；227 tests pass、tsc clean。
- 新增 `evals/heldout-wzry-stranger.json`：陌生人视角 T3（不写 selector），用于验证画像是否足够让 agent 自己发现 `.skill-name/.skill-desc`。
- 实际抽查：wzry 页面画像输出 `skill-name×5, skill-desc×5, data-item×2, data-ming×2`；docs.jsonl 输出字段 `doc_id, subject, type, text, source_url, detail_available`。

## D62. Stranger T3 验证工件画像（run 20261130-161137-aea497）

- `evals/heldout-wzry-stranger.json` 不写 selector，只描述现象与验收；同一隐藏测试。
- run `20261130-161137-aea497` pass：attempts=1、replans=1、cost=7.9424、5.38 分钟；tool_call=22、edit_applied=5。
- planner 从 `inventory.artifacts` 看到 `skill-desc×5 / skill-name×5 / data-item / data-ming`，自己写 parser；脚本生成 129 条新文档、docs 1280、chunks 重建；隐藏测试 24 项全过。
- 首次 generate 的 outputs 漏了脚本间接重建的 chunks，`output_denied` 后 replan 补齐；D51 回传生效，说明这是可恢复的规划缺口而不是硬失败。
- 对比 contract 变体（D60：1.7676 元、0 replan）：stranger 代价更高（7.9424 元、1 replan），但不再依赖 selector 提示。
- 边界：仍是固定 16 页/GBK/docs+chunks 契约，不能外推到任意数据任务。

## D63. B0：新行为自证（prompt + 计划审计）

- planner 系统提示：基线必须绿，所以现有测试只证明“没回归”；新增/修改行为、API、数据契约、未覆盖缺陷都要排 bootstrap，纯重构可不排。
- bootstrap 要求：测试断言任务可见行为、能在 generate 前运行；数据任务测解析/转换函数或样本输入，不测尚未生成的最终产物；intent 写清覆盖哪条要求。
- coder 提示：现有测试全绿不算完成新行为，必须让覆盖新行为的测试变绿；tool coder 与 legacy coder 都加这条。
- 新增 `src/graph/plan-audit.ts`：`auditPlan` 计算 `hasBootstrap/featureFiles/bootstrapFiles/existingTestFiles/verificationGap`；`plan_proposed` 记录这些字段，但不阻塞执行。
- 测试：`plan-audit` 三种计划；planner/coder prompt 断言；orchestrator `plan_proposed` 审计字段。
- 232 tests pass、tsc clean；未改协议/状态机。
- 下一步用一个真实任务验证 planner 是否真的排 bootstrap（先看 T3 contract，成本较低；若无效再升级 B1 acceptance）。

## D64. B0 真实验证：planner 自己排 bootstrap（run 20261130-162959-4c5840）

- D63 后复跑 T3 contract：pass、attempts=1、replans=0、cost=2.6525、约 4 分钟。
- 计划 7 步：skeleton → bootstrap → 3 feature → generate → verify；`plan_proposed.hasBootstrap=true`、`bootstrapFiles=["tests/test_update_hero_docs.py"]`、`verificationGap=false`、`redGreen=1`。
- bootstrap 测试不是代理断言：逐页跑 `parse_hero_html`，断言 16 页每页 ≥3 技能、`hero_<id>_skill_<n>` doc_id/source_url/text≥30 字/subject=cname、basic 无“暂未收录”、`build_docs` 幂等。隐藏测试 24 项全过。
- 对比无 bootstrap 版本：计划 6 步、cost 1.7676；B0 多 1 步/0.8849 元，换来真实行为检查，值得。
- 仍未验证 defect/遗漏类任务；下一步找一个基线绿但未覆盖的真实缺陷，确认 B0 同样触发。

## D65. 预算/超时硬闸 + 429/5xx 重试

- 新增 `src/roles/budget.ts`：`budgetReason` 检查 calls/cost/elapsed，`assertBudget` 超限抛 `BudgetExceededError`（code=BUDGET_EXHAUSTED）。
- 新增 `src/roles/retry.ts`：只按 HTTP 状态码 429/5xx 重试；400/401 不重试；每次尝试前可做预算检查。
- `PlannerInput`/`CoderInput` 增加可选 `budget`；runtime 的 Context 持有 `budget`，在 planner.plan 与 coderInput 注入。
- 检查点：planner 调查、只读阶段、tool loop 每次工具调用、每次模型尝试（含重试）、structured/code 输出重试。
- 超限处理：codeNode/planNode 捕获 `BudgetExceededError` 立即 `failed(BUDGET_EXHAUSTED)`；不会回到 code 再烧一轮；run_finished 带原因。
- 已落盘后超限：tool loop 返回 done 交给 harness 验收，不丢已有改动。
- 新增 budget/retry/单元测试与 orchestrator“预算立即终止”测试；241 tests pass、tsc clean。
- 未改失败码枚举；429/5xx 重试耗尽后仍按现有 catch 归类，后续单独做基础设施错误分类。

## D66. 低预算真实 run：预算硬闸在 step 前停止

- `PCT_MAX_COST_PER_RUN=1` 跑 T3 contract，run `20261130-170624-994b11`：`BUDGET_EXHAUSTED`，message `成本 1.1298/1 元`，attempts=0、replans=0、2.09 分钟。
- 停在 plan_proposed 之后、step-1 之前；没有继续执行 coder/generate。
- 单次在途模型调用可能让成本略超上限（1.1298 > 1），但之后立即终止；这是可接受的硬停语义。
- 计划里已有 bootstrap（B0 生效），只是预算未执行到。


## D67. 预算软闸 + generate/verify 收尾豁免

- `budgetSoftReason` 默认 80%：达到时只 emit `budget_soft`（reason/calls/cost/elapsed），不阻止当前步。
- hard cap 仍由 `budgetReason` 控制；codeNode 在 step 级检查，但 `generate`/`verify` 不调用模型，到硬上限也允许收尾，避免“只差验收被砍”。
- hard stop 的 message 追加 `停在 <stepId>`，便于判断停在哪个阶段。
- `EVENT_TYPES` 新增 `budget_soft`；log 测试同步。
- 新增 budgetSoft 单元测试 + orchestrator“软闸记录、硬闸停止”测试；243 tests pass、tsc clean。
- 默认 cap 仍 5 元，hard 任务显式 10；1 元只用于验证闸门，不作为日常默认。
- 未改状态机、未做 resume。

## D68. bootstrap 测试必须被验收命令真正收集

- Defect held-out `coinwise-account-balance-update` 首次 run `20261130-180959-8841af` 通过（cost 0.4033），但它的 bootstrap 测试写到了 `backend/tests/unit/`，而 verify 只跑 `tests/integration`。
- 结果：baseline-red 的 pytest exit code 4（没收集到测试）被当成“红”，bootstrap 被判 valid；agent 实际上没有跑自己的新测试，只是 hidden test 恰好通过。
- 修复：`testBootstrap` 对 `red.exitCode === 4` 且输出没有出现新增测试路径/文件名的情况判 `INVALID_TEST`；其它 runner 的普通断言失败（只报测试名）不误杀。
- planner prompt 增加：bootstrap 测试必须放在现有 verify 命令会实际收集的目录/命名下。
- 新增 `addedTestObserved` 单测 + orchestrator exit-4 回归；247 tests pass、tsc clean。
- 这说明 B0 的提示还不够，测试收集范围是另一个通用缺口；后续 defect 复跑验证。

## D69. Defect held-out 与 bootstrap 收集范围

- 新增 `evals/heldout-coinwise-defect.json` + `evals/coinwise/test_account_balance_update_hidden.py`：真实缺陷（编辑关联账户交易金额后余额未按差额调整），基线 45 passed，hidden 2 failed。
- 第一次 run `20261130-180959-8841af` pass（cost 0.4033），但 bootstrap 在 `tests/unit`，verify 只跑 `tests/integration`；pytest exit 4 被误当红。D68 修收集判定。
- 第二次 run `20261130-181912-e2f169` pass：bootstrap 在 `tests/integration`，3 条新测试先失败，修复后 48 passed，最终 50 passed；cost 0.3777、attempts=1、replans=0。
- 结论：B0 + D68 在 defect/遗漏类任务上生效；仍需更多缺陷/跨模块任务验证泛化。

## D70. bootstrap 测试必须使用唯一账号数据

- Coinwise medium run `20261130-182842-89d814` 失败 `COMPILE_ERROR`：agent 的 bootstrap 测试用固定 `refresh_user/refresh@example.com`，与现有 `test_auth_api.py` 的邮箱冲突；全量验收时 4 条 setup 错误（KeyError access_token），不是有效红。
- `looksLikeSetupFailure` 增加 `ERROR at setup of`、`KeyError: 'access_token'`、`IntegrityError`、`UNIQUE constraint failed`、`Duplicate entry`。
- planner/coder 提示：bootstrap 测试用户名/邮箱/ID 必须唯一，可带 runId/时间戳，不要复用固定账号。
- 新增 test-quality 断言；247 tests pass、tsc clean。
- 复跑同任务验证。

## D71. bootstrap 阶段禁止修改生产代码

- Coinwise medium run `20261130-184929-5e0100` 虽然 hidden pass，但 step-1（bootstrap）的 commit 同时改了 `backend/services/report.py`：`applyEditWithGuards` 的自动扩权绕过了 stage 提示，bootstrap 可以改生产文件。
- `guardWrite` 增加硬限制：bootstrap 阶段只允许新建测试/CI 文件；生产源码一律拒绝。这是设计里既有的“bootstrap 只补测试”约束，之前只在提示词里。
- 新增 guardWrite 测试；247 tests pass、tsc clean。
- 复跑 medium 验证修复仍能通过，且生产改动只发生在 feature 步。

## D72. Medium held-out：coinwise 月报刷新

- 新增 `evals/heldout-coinwise-medium.json` + hidden：月报生成后新增/修改/删除交易，再查必须反映最新数据。
- 迭代：固定账号冲突（D70）→ bootstrap 改生产代码（D71）→ 隐藏测试字符串比较过严 → 最终 run `20261130-190512-c3c6c9` pass。
- 最终：attempts=1、replans=0、cost=0.2359、51 passed（45 原有 +4 bootstrap +2 hidden）。
- 三次任务验证（defect、medium、stranger data）均无“跑到一半预算耗尽”，resume 继续暂缓。

## D73. step 内自检 observation 必须优先展示失败用例

- 跨模块 run `20261130-191828-49b57f` 失败 `COMPILE_ERROR`（cost 1.1529、124 calls）：pytest 输出里 warning 很长，step 内 observation 只 `slice(-1500)`，真正的 FAILED 行被挤掉；agent 看不到失败原因，反复盲改。
- 新增 `formatCheckObservation`：先列 `failures[].test/message`，再附输出尾部；`self_check` 事件也记录 failures。
- 新增单测：2000 行 warning + 1 条失败，observation 仍包含失败用例且 <2000 字符。
- 248 tests pass、tsc clean。
- 复跑跨模块任务验证。

## D74. PATCH_CONFLICT 返回当前文件内容

- 跨模块 run `20261130-194003-d9e8e8` 失败 `BUDGET_EXHAUSTED`（139/120 调用、16.37 分钟、cost 1.3879）：只读预算耗尽后，多次 `replace` 因 oldText 不匹配 `PATCH_CONFLICT`，agent 看不到当前文件，随后 replan 并继续消耗调用。
- `apply_edit` 在 `PATCH_CONFLICT` 时直接把目标文件当前内容（≤5000 字符）带回给 coder；不占只读预算。
- 未改状态机/预算语义；248 tests pass、tsc clean。
- 复跑跨模块任务验证。

## D75. 跨模块 held-out 失败：能力边界记录

- `evals/heldout-coinwise-cross.json` 三次 run 均失败：1.1529（COMPILE_ERROR）、1.3879（BUDGET_EXHAUSTED 139/120）、1.1489（COMPILE_ERROR 123 调用）。
- 已修 D73（self-check failure 优先）和 D74（PATCH_CONFLICT 回传当前内容），仍未收敛。
- 失败特征：需要跨 import/account/report/idempotency 多层修改；5 步计划 + 2 attempts + 120 模型调用不够；无跨轮笔记，重复探索。
- 结论：不能声称跨模块已支持；resume 仍不优先（run 在预算/重试内结束）。下一步候选：RepoNotes/自适应探索、计划 DAG/attempt 预算、或缩小跨模块任务范围（需重新定义，不算通过）。

## D76. RepoNotes + 重复整文件读取抑制

- 跨模块 run 统计：60–79 次 read_file，`import_export.py` 重复读 9–11 次；这些调用吃掉了 120 次模型预算。
- 新增 run 级 `readCounts`；第二次整文件 read_file 不再回传全文，只回笔记（路径/行数/已读次数），提示用 grep/offset 定位或直接 apply_edit。
- `repoNotes` 进入 tool coder 与 legacy coder prompt（已读文件、行数、次数）。
- 写文件/回滚时清空 readCache 与 readCounts；apply_edit 仍失效对应路径。
- 新增 repeatedReadNotice 单测、prompt 断言；249 tests pass、tsc clean。
- 跨模块复跑用于测量：read_file 是否下降、是否释放出编辑预算。

## D77. RepoNotes 单变量实验：成本略降，未解决跨模块

- D76 后跨模块 run `20261130-202217-b94db9`：125 calls、14.56 分钟、cost 1.2085，仍 COMPILE_ERROR。
- read_file 79→62，grep 14→20；apply_edit 26→24；模型调用 123→125。重复读下降约 22%，但没有把预算转成成功。
- 结论：RepoNotes 是成本优化，不是跨模块失败的解药。下一步应做 hard-task 模型路由/attempt 预算或计划 DAG，而不是继续堆笔记。

## D78. 跨模块 held-out 路由修正：前 4 次 run 无效

- 实际导入路由是 `POST /api/v1/import-export/import`（`main.py` prefix `/api/v1/import-export` + router `/import`）。
- 之前 hidden 与 agent bootstrap 都用了不存在的 `/api/v1/import...`，4 次 run 基本在追 404；这些不能算能力失败，标记为无效实验。
- 修正 hidden 为真实路由；在 `heldout-coinwise-cross.json` 的 task 文本写明现有接口路径（不新建别名）；planner prompt 要求 URL 从 include_router prefix + router path 推导。
- 修正后基线 hidden 因真实行为失败（余额仍 1000、重复导入 4 条）。
- 249 tests pass、tsc clean；接下来做第一次有效跨模块 run。

## D79. self-check observation 抽取 FAILURES 段

- 有效跨模块 run `20261130-204210-88b79c`（路由已修正）仍失败：step-2 的 self-check 只看到 pytest warning 尾部，看不到 `assert 1000 == 1400`；agent 在 noop/restore 之间乱改，2 attempts 用尽。
- `formatCheckObservation` 增加 `selectFailureSection`：优先抽取 pytest `FAILURES`、Node `✖ failing tests`、Maven `[ERROR]` 段，而不是只 `slice(-1500)`。
- 新增断言段单测；249 tests pass、tsc clean。
- 再次复跑跨模块验证。

## D80. 跨模块有效 run pass：根因是 hidden 路由 + self-check 可观测性

- 实际导入路由 `POST /api/v1/import-export/import`；前 4 次 hidden/agent 都用了不存在的 `/api/v1/import...`，属于无效实验。D78 修正。
- D79 抽取 pytest `FAILURES` 段后，agent 能看到 `assert 1000 == 1400`；有效 run `20261130-205128-5ed335` pass（attempts=1、step-2 1 次 retry、cost 0.9183、13.43 分钟、50 passed）。
- 实际改动 2 个生产文件 + 1 个测试；通过的是“跨层导入链路”，不是 ≥9 文件跨模块。
- RepoNotes 的贡献不能单变量归因；有效 run read_file=46，但路由/断言抽取也同时变了。
- 结论：通用性证据补上了“跨层导入”，但 9 文件跨模块仍未验证。

## D81. Held-out 预检流程

- 新增 `evals/README.md`：路由从 include_router 推导、已有接口 baseline 不能 404、hidden 必须行为断言失败、测试必须在 verify 收集范围、唯一账号、≥9 文件才算跨模块。
- 这次跨层导入因 hidden 路由写错跑了 4 次无效实验；预检流程用于防止同类问题。
- 当前真正的 ≥9 文件跨模块仍未验证；下一步先选任务并过预检，再跑 agent。

## D82. 真正的跨模块 held-out：coinwise transfer + 幂等 + 审计

- 新增 `evals/heldout-coinwise-transfer.json` + hidden：POST /api/v1/transfers、GET /api/v1/audit-logs?resource=transfer。
- 契约要求：转账更新两个账户余额、生成两条 source=transfer 流水、idempotency_key 幂等、同一账户 400、未登录 401、审计日志只写一次、transfers 表/迁移。
- 预期改动面：models/transfer、schemas/transfer、repositories/transfer、services/transfer、api/v1/transfers、api/v1/audit_logs、main.py、db_migration.sql、bootstrap test，共 ≥9。
- 预检：baseline 现有 45 passed；hidden 在新接口上 404（新接口允许），不是 500/收集错误。
- 这是第一个真正按 ≥9 文件设计的跨模块任务；下一步跑一次 agent。

## D83. 真正的跨模块 transfer 任务失败

- `evals/heldout-coinwise-transfer.json` 首次有效 run `20261130-211857-3001c0`：COMPILE_ERROR、133 calls、17.5 分钟、cost 1.2870。
- 计划 6 步，实际 5 个生产文件（model/schema/migration/api/service），未达 ≥9 文件；审计端点被塞进 transactions.py。
- step-5 端点整合反复失败：重复路由、AuditLogPage 未定义、401/400 断言不通过；2 attempts 用尽。
- 这是真实能力边界，不是 hidden 错误。9 文件跨模块仍未验证；下一步要么在计划层强制文件拆分，要么接受当前 agent 会合并文件。

## D84. Pro coder transfer：时间预算首例，resume 触发条件成立

- `PCT_MODEL_CODER=deepseek-v4-pro` 跑 transfer：`BUDGET_EXHAUSTED`，耗时 1351s/1200s，停在 step-5；cost 3.7931、97 calls。
- 计划首次真正 9 文件级：model/schema/migration/repo/service/transfer API/audit API/main/test；step-1..4 已提交，step-5 回滚。
- 这是第一个“完成 >50% 步骤、因时间停止、重跑成本明显高”的 run，满足之前约定的 resume 触发条件；resume 不再只是推测需求。
- 下一步选项：实现 checkpoint/resume，或再用 30 分钟超时重跑一次。按成本/时间，resume 更合适。

## D85. Pro 30 分钟 transfer：5/8 步，step-6 structured 输出失败

- run `20261130-221045-09cb2a`：SCHEMA_VIOLATION（replace 缺 oldText 连续 3 次），108 calls、20.8 分钟、cost 3.6900。
- step-1..5 已提交；step-6 API 路由失败；计划 8 步、8 个生产文件 + 测试，首次达到 9 文件级设计。
- 不是时间预算，也不是 hidden；是 structured 输出稳定性。
- 5/8 步 + 20.8 分钟 + 3.69 元，满足 resume 触发条件；下一步应实现 checkpoint/resume，而不是再重跑。

## D86. 明确 create/replace 语义，修复 transfer step-6 structured 输出

- Pro 30m run step-6 失败：legacy structured 输出连续 3 次 `replace` 缺 `oldText`；step-6 是新建 API 文件，应使用 create。
- tool coder / legacy coder prompt 增加：新建文件必须 op=create；replace 只能用于已存在文件且 oldText 非空精确匹配；不确定用 create/append。
- `invokeCodeResult` 重试提示也带这条约束；249 tests pass、tsc clean。
- 复跑 pro transfer 30m 验证。

## D87. Pro transfer 第二轮：6/8 步，绑在 maxModelCalls=120

- run `20261130-223642-b8364a`：BUDGET_EXHAUSTED（120/120 calls），cost 4.3550、20.4 分钟，step-1..6 已提交，step-7 API 逻辑未完成。
- 不是时间/structured 输出；是模型调用预算。下一步 `PCT_MAX_MODEL_CALLS=180` 单变量实验，仍 pro/30m/cap 8。

## D88. API 余额不足中断 transfer 实验

- Pro + `PCT_MAX_MODEL_CALLS=180` run `20261130-225828-69d87b`：`402 Insufficient Balance`，56 calls、13.4 分钟、cost 2.1258。
- step-1..5 已提交；step-6 未执行。不是 agent 能力问题。
- 402 仍被归成 `SCHEMA_VIOLATION`；基础设施错误分类（如 quota/402）应单独处理，但涉及失败码契约，暂缓。
- 需充值 API 后再继续 transfer 验证；当前停止真实模型 run。

## D89. maxSteps 不计重试；API router 必须注册

- Pro 180 run `20261130-231818-c3e205` 已跑完 step-7，step-8 verify 未开始就 BUDGET：`stepsRun` 把 step-5 的 retry 也算一步，`maxSteps=8` 被重试偷走。
- 修复：codeNode 用 `run.cursor >= maxSteps` 判断计划步数，step 重试不再消耗步数预算；新增 2 步 + step1 retry 的回归测试。
- 同一 run 的 hidden 404：计划“注册路由”步骤没有把 `main.py` 放进 files；planner prompt 增加“注册 main.py/`__init__.py` 必须同/紧接步骤”。
- 250 tests pass、tsc clean。
- 复跑 pro transfer 做最后验证。

## D90. Transfer 第三轮：step-7 append 冲突，仍未通过

- run `20261130-234520-4aa86f`：COMPILE_ERROR，132 calls、31.7 分钟、cost 5.9853；step-1..6 pass，step-7 路由注册对已有 `__init__.py` 使用 append，被拒后重试仍失败。
- 已修 stepsRun 重试计数和 router 注册提示，但仍未让 agent 完成最后两步。
- 10 元充值已被 4.0279 + 5.9853 用尽；当前停止模型 run。transfer 仍记为未通过。

## D91. append 冲突给 replace 建议；计划必须注册新 router

- `apply_edit` 对已有文件误用 append 时，除 PATCH_CONFLICT 和当前内容外，额外给出建议：改用 replace，oldText 取末尾一行，newText=该行+追加内容。
- `validatePlanFiles` 增加 router 注册校验：新建 `api/v1/*.py`（非 __init__）时，计划必须包含 `main.py`；否则计划阶段直接拒绝/免费 replan。
- 新增 plan-guard 单测；251 tests pass、tsc clean。
- 这两项针对 transfer 最后的 step-7 失败；当前 API 余额已用尽，暂不跑模型。

## D92. 成绩单与文档去重

- 新增 `docs/05-scorecard.md`：通过任务、transfer 失败 run、无效实验、harness 修复、局限、下一次 run。
- `docs/03-eval.md` 去重：删除重复的 §4/§5 和 3.11–3.14 旧副本；保留修正后的 3.14（跨层 pass）与 3.15–3.21。
- README 增加当前状态与 scorecard 链接。
- 当前代码 251 tests pass、tsc clean；下一步等充值后只跑一次 transfer。

## D93. checkpoint/resume：长任务失败后可续跑

- 背景：transfer 最好只到 6/8 步，失败后只能整轮重跑，单次 5–8 元；重跑浪费已完成步骤。
- 落盘：`runs/<runId>/checkpoint.json`（原子写），只存继续执行所需状态：plan、cursor、attempts、replans、completedSteps、h0/h1、lastGoodSha、constraints、验证/自检命令、累计 usage/cost。
- 写入时机：每个图节点返回后写一次；run 结束再写一次。进程被 kill 时最多丢当前节点。
- 续跑：`node src/cli.ts resume <runId>` 或 `eval --resume <runId>`。复用 `runs/<runId>/work`，不重新 clone、不重跑已完成步骤；入图后跳过 planner。
- 预算语义：续跑视为一次新尝试——模型调用/成本/时间从 0 计；累计 usage/cost 仍写进 `run_finished`，用于记账。成本上限由续跑时的配置重新设定。
- attempts：续跑从 0 开始，否则一旦上轮用满 attempts 会立刻判死。
- 日志：`openRunLog` 读取已有文件最后一条 seq 后继续递增，新增 `run_resumed` 事件；replay 不变。
- 拒绝：已完成的 run（checkpoint.status=done）拒绝续跑；没有计划的 checkpoint 拒绝续跑。
- 新增 `test/checkpoint.test.ts`：失败后 resume 通过、已完成拒绝、找不到 checkpoint 报错、日志 seq 连续。

## D94. plan guard：model 必须有迁移；跨文件契约写进 intent

- Alembic 项目里新建 `models/*.py` 但计划没有 `alembic/versions/*.py` → 计划阶段拒绝（免费 replan）。只在 inventory 里出现 `alembic.ini` 或 `alembic/versions/` 时触发，非 Alembic 仓库不受影响。
- planner prompt 增加两条：跨文件契约（路由路径、字段名、函数签名、表名/列名、事件名）必须在 intent 里写死；新建 model 必须排迁移。
- 目的：减少“每个文件单独看都对、合起来不一致”的漂移，避免跑到 step-8 才发现缺迁移/改名。

## D95. HTTP 402 归为 BUDGET_EXHAUSTED，不再伪装 SCHEMA_VIOLATION

- 事实：run `20261130-225828-69d87b` 的 `402 Insufficient Balance` 被归成 `SCHEMA_VIOLATION`，误导诊断。
- 处理：`withModelRetry` 识别 HTTP 402 后直接抛 `BudgetExceededError`（不重试），最终 terminatedReason 为 `BUDGET_EXHAUSTED`；充值后可直接 resume。
- 没有新增失败码，只是把 402 映射到语义正确的既有码；401/403 等认证错误仍未单独分类。
- 新增 retry 单测：402 只调用一次且抛 BudgetExceededError。

## D96. transfer 首次由 agent 自己通过

- run `20261201-083510-9b1ab6`：pass，8/8 步、113 calls、15.8 分钟、cost 4.5165；bootstrap redGreen=1；隐藏断言 55 passed。
- 本轮没有 retry / replan / schema_violation；之前的 checkpoint（D93）未被使用，但已落盘且 status=done。
- 改动面 8 文件（7 生产 + 1 bootstrap 测试），比判据字面 “≥9” 少 1；不修改判据，记录为待确认口径。
- 结论：6 层链路 + 隐藏断言可由 agent 自己完成；是否算“跨模块层通过”需人确认。

## D97. 跨模块层按结构认定；transfer 只补 CoinWise 内部证据

- 人确认：transfer 按「跨模块」算通过，不为了凑满 9 个文件再跑一次；6 层链路都改到，比文件数更能说明问题。
- 判定口径写进 `docs/01-criteria.md` §5 的注：跨模块看结构，文件数只作参考。
- 该结论的边界：它补的是 **CoinWise 仓库内的跨模块一致性**，不等于「陌生仓库也能做」。近期 4 道题都在 CoinWise，存在拟合仓库约定的风险。
- 剩余泛化缺口：陌生仓库 + 不同技术栈；这也是下一步唯一值得花钱的验证。

## D98. 陌生仓库泛化闸门：humanize naturalsize 单位进位

- 选型：`python-humanize/humanize`（纯 Python 库，无 web/DB/ORM），用真实修复提交 `823ad60` 的父提交作基线；任务取该提交修复的真实 bug：999999 字节显示 `1000.0 kB`，应为 `1.0 MB`。
- 隐藏断言：`evals/humanize/test_naturalsize_hidden.py`，只调公共 API `naturalsize`，不依赖内部函数；已在基线红（3 failed）、参考修复后绿（4 passed）验证。
- 工作副本：`/home/ubuntu/humanize-foreign`（src layout，`.venv` 有 pytest/freezegun/babel；`src/humanize/_version.py` 是构建生成文件，补齐后基线绿）。
- 验收：`PYTHONPATH=src .venv/bin/python -m pytest -q tests --ignore=tests/test_benchmarks.py`；基线 693 passed / 69 skipped。
- 顺带发现并修掉一个 CoinWise/wzry 专用缺口：`detectSelfCheckCommand` 原来硬编码 `agent ingest scripts api`，改为通用的 `python3 -m compileall -q .`（D94 同类问题）。
- 该任务是本仓库第一次真正的“陌生仓库”验证，不计入 5 任务评分卡，单独作为泛化闸门。

## D99. 陌生仓库闸门通过；ignored 生成文件用 setup 补

- `evals/heldout-humanize-naturalsize.json`：pro planner + flash coder，run `20261201-091155-f1eae9` pass；16 calls、1.57 分钟、0.5819 元；bootstrap redGreen=1；709 passed。
- 第一次 run `20261201-090836-8ef054` 暴露：eval 的 `source` 用 `git init + git add -A`，被 `.gitignore` 忽略的 `src/humanize/_version.py` 不会进入 clone；agent 为此给 `__init__.py` 加了 fallback。
- 修复：不改 `git add -f`（会把 `.env`/`.venv` 等带进来），用 eval 已有的 `setup` 把生成文件显式复制进工作副本（`evals/humanize/_version.py` → `src/humanize/_version.py`）。干净复跑后只改 `filesize.py` + 自写 bootstrap 测试。
- 结论：陌生仓库（humanize，纯 Python，src layout，无 web/DB）可自解；仍是“明确契约 + 小改动面”，不外推到大仓库/模糊需求。
- 预检清单补两条：基线必须在干净副本上验证；gitignore 的生成文件必须放进 setup。

## D100. 评分卡首次复跑 1/4；修 verify token 化与 bootstrap 过度约束

- fast 子集（defect/medium/跨层/陌生仓库，flash coder）run 结果 1/4，合计 5.4524 元；只有 humanize 通过（`20261201-095310-3cbfae`）。
- medium 失败是协议歧义：planner 把 `verify` 写成一条命令的 token 数组，runtime 只取 `[0]`（`env`）自检，等于用恒真命令冒充验收。修复：`validateStepVerify` 拒绝纯 `KEY=VALUE`、`-flag`、`env` 条目，计划阶段免费 replan。
- defect/跨层失败是 coder 自写 bootstrap 测试过度约束（新增任务没要求的账户切换场景），24 次编辑仍不收敛，最终 `COMPILE_ERROR`。修复：planner prompt 要求 bootstrap 只断言任务明确行为；`verify` 每项必须是完整命令。
- 258 tests pass、tsc clean。
- 结论：历史 5/5 不能在同一配置下一次复现；评分卡稳定性未达标，修复后需复跑，当前不再连续重跑。

## D101. 评分卡失败根因：错 bootstrap 测试被冻结

- 复盘方法：把历史成功 run 的正确修复回放到失败工作副本，再单独跑 agent 的 bootstrap 测试。
- defect `20261201-091754-d4a96d`：正确修复下 3 passed / 1 failed；只有 agent 自己加的「切换账户」场景失败，隐藏测试不要求它。
- 跨层 `20261201-093655-3212bd`：正确修复下仍 2 failed（600 vs 400）；agent 自创了 `type` 列 + 正数金额的 CSV，真实 `parse_csv` 只认 `date,amount,remark` 的带符号金额。
- medium `20261201-093400-7b025c`：正确修复下 agent 测试 1 passed；唯一阻塞是 token 化 verify（D100）。
- 共同结构问题：bootstrap 测试冻结后不可修改，测试写错 = 任务不可解；历史通过有运气成分。
- 已修：coder prompt 改为「公共入口 + 先读 parser/schema + 复用真实格式」；planner prompt 加「只断言明确行为」；任务文本补齐 CSV 格式与 defect 范围。
- 待人确认的结构性修复：允许「错 bootstrap 测试」触发一次重新 bootstrap（会改动 H1 冻结语义，属于判据变更，暂不实现）。
- 259 tests pass、tsc clean。

## D102. 新 prompt 的 held-out 回归：humanize 仍通过

- run `20261201-103441-1c15af`：pass，17 calls、2.2 分钟、0.6545 元；bootstrap redGreen=1。
- 改动面只有 `filesize.py` + 自写测试，没有无关编辑。
- 说明 D101 的 prompt 改动没有在陌生仓库上产生明显副作用；但 coinwise 的失败是否被修复，尚未验证。
- 259 tests pass、tsc clean。

## D103. 修复后 3/4；resume 首次真实验证；跨层是规划粒度问题

- defect `20261201-103845-7b7cfc` pass：bootstrap 变成 API 级、只测明确行为，生产改动 1 行；证明 D101 的测试约束有效。
- medium `20261201-104454-5df8e0` pass：`verify` 是完整命令，没有 token 化。
- 跨层 `20261201-105108-5c405d`：6 步计划，前 4 步完成；step-5 撞 15 分钟预算（2.0271 元）。
- 首次真实 resume：从 step-5 继续、不重做前 4 步、事件续写、累计成本 3.2409；机制有效，但最终仍 `COMPILE_ERROR`。
- 跨层根因：dedup 逻辑在 step-4 的 repository；step-4 作为非最终 feature 跳过验收，step-5 的 coder 只改 `import_export.py`，27 次编辑没有 authorize 去改 repository。把历史正确修复回放后，agent 的 3 个 bootstrap 测试全部通过 → 测试正确、实现错误。
- 修复：planner 要求同一原子功能的 repository/service/api 尽量同一步；coder 提示失败可能在前一步已提交文件，需要时用 authorize 修改。
- 未重跑跨层；当前 fast 子集状态 3/4（defect/medium/humanize pass，跨层 fail）。
- 259 tests pass、tsc clean。

## D104. 跨层停止重跑：授权提示生效，但实现仍未收敛

- 第二次 resume `20261201-105108-5c405d`：累计 4.6080 元、320 calls（本次 +1.3671、111 calls）。
- D103 的 authorize 提示生效：coder 申请并获准修改 `services/import_export.py`、`repositories/transaction.py`、`services/transaction.py`。
- 但 32 次编辑仍全部落在 `api/v1/import_export.py`；repository 从未被修改，最后 3 个 bootstrap 测试全失败。
- 结论：跨层 dedup 在当前 flash coder + 这个 6 步计划下是能力边界；按约定停止重跑，不再为它单独烧钱。
- 未验证项：D103 的 planner 规则（repository/api 同步）在 fresh run 上是否有效——resume 不经过 planner，所以这次没测到。
- 259 tests pass、tsc clean。

## D105. 跨层 fresh run 通过；加密字段规则是关键

- fresh run `20261201-115651-7b9a98`：pass，47 calls、5.8 分钟、0.5459 元；0 retry。
- 计划 5 步：bootstrap → repository → service → API → verify；planner 仍然拆成 3 个 feature 步，但每步的文件都实现了对应层。
- 关键修复是 D104 之后加的通用规则：加密字段（随机 IV）不能重新加密后做等值比较；正确做法是按稳定字段缩小范围，再解密比较明文。agent 的 `find_by_import_fingerprint` 正是这么做的。
- 跨层不再是能力边界：新 prompt 下 fresh run 可以完成；但只验证了一次，仍有方差。
- fast 子集（defect/medium/跨层/陌生仓库）现在 4/4；transfer 仍是历史证据。
- 259 tests pass、tsc clean。

## D106. transfer 当前 commit 未通过：async ORM 误用，停止重跑

- fresh `20261201-120627-404036`：6/8 步、143 calls、5.8681 元，step-7 返回 needMoreInfo；replan 撞 router guard 误报。
- resume：+99 calls、+4.5242 元，仍 COMPILE_ERROR；累计 10.3923 元。
- 根因：agent 的 `repositories/transfer.py` 用 `session.query`，项目是 async SQLAlchemy → 500 `'AsyncSession' object has no attribute 'query'`。它 authorize 了 repository，但 13 次编辑仍只改 `services/transfer.py`。
- 历史正确修复回放：agent 的 bootstrap 测试因 `201 vs 200` 失败；隐藏测试允许两者，所以测试略严，但不是主要阻塞。
- 修复：plan 校验用当前 inventory（d464f1f）；禁止用 needMoreInfo 表达代码/测试失败；self-check observation 抽取异常行；提示 async SQLAlchemy 用 select/execute。
- 5 任务当前 4/5；transfer 保留历史 pass（3.22），不再重跑。
- 261 tests pass、tsc clean。

## D107. 正式 fast 评分卡 4/4（当前 commit）

- `scorecard-5-fast.json` 一次性 run：defect / medium / 跨层 / 陌生仓库全部 pass，合计 1.6709 元。
- 全部 attempts=1、replans=0、无 retry；说明 D101–D106 的通用修复没有引入回归。
- 5 任务仍是 4/5：transfer 在当前 commit 未通过（6/8，async ORM 误用），历史 pass 保留在 3.22。
- 261 tests pass、tsc clean。

## D108. 第二个陌生仓库闸门：pflag（Go）已预检

- 选型：`spf13/pflag`（Go，纯 stdlib，无 web/DB），与 Python 的 humanize 不同语言/工具链。
- 基线：真实修复提交 `2456e99` 的父提交 `2c82821`；`go test ./...` 绿。
- 真实 bug：必填短选项的后一个 token 以 `-` 开头时（`-n -1`、`-s -pattern`）被误判成新选项，解析报错。
- 隐藏断言：`evals/pflag/test_dash_value_hidden.go`，只调公共 API；同时验证缺少值的必填选项仍报错、带 NoOptDefVal 的布尔选项仍把 `-x` 当新选项。
- 预检：baseline 红（2 个子测试失败），应用参考修复 `2456e99` 后绿，全量 `go test ./...` 绿。
- 工具链：Go 1.23.5 安装在 `~/.local/go`；`go.mod` 是 1.12，无需额外依赖。
- 该任务尚未跑 agent；作为第二个泛化闸门，不计入 5 任务评分卡。

## D109. 第二个陌生仓库（Go）通过；修 3 个 Go 缺口

- `spf13/pflag` run `20261201-134448-c358df`：pass，73 calls、3.6 分钟、0.9303 元；bootstrap redGreen=1，0 retry。
- 前三次失败都是 harness 缺口，不是能力边界：
  1. `isTestFile` 不认 `*_test.go`（plan guard 拒绝 bootstrap）。
  2. bootstrap 包路径校验拒绝仓库根目录测试（Go 扁平布局）。
  3. 最终 feature 自检用 planner 的相对 `verify` 命令（`go test ./...` 不在 PATH）→ 127；改为始终用 harness 的验收命令。
- 三个修复都带单测；263 tests pass、tsc clean。
- 泛化证据：现在有 2 个陌生仓库、2 种语言（Python humanize、Go pflag）通过；仍只覆盖小型库，不外推大仓库。
- pflag 累计约 6.70 元（含失败尝试），最终通过 0.93 元。

## D110. 新增辅助角色 debugger：失败定位 + 自动授权

- 背景：跨层/transfer 的失败模式是“authorize 了前一步文件，却一直改当前文件”。缺的是失败定位。
- 角色：`Debugger.diagnose(input) -> { suspectFiles, reasoning }`；用 planner 模型（pro）做一次结构化输出，只在失败重试前调用，每个 step 最多一次。
- 触发点：`codeNode` 的失败重试、`testNode` 的失败重试；`INFO_INSUFFICIENT`/重规划路径不触发。
- 行为：可疑文件必须是仓库内、本次 run 已创建、且非测试文件；命中的文件自动加入本步授权（emit `authorize`，source=diagnose），并把定位文本注入 coder 的 `diagnosis`。
- 事件：新增 `diagnose`（suspectFiles / accepted / reasoning）。
- 测试：`ScriptedDebugger` + orchestrator 用例（先改错文件 b.ts → 失败 → 诊断 math.ts → 自动授权 → 第二次改对）；debugger prompt 单测。
- 状态机边不变；debugger 是辅助角色，不替代 planner/coder/tester。
- 265 tests pass、tsc clean；尚未用真实模型验证效果。

## D111. 跨文件契约账本：provides/consumes

- 协议：`PlanStep` 新增可选 `provides: [{name, definition}]` 与 `consumes: string[]`；不填不影响旧计划。
- 定义：name 是契约名（函数/路由/表列/事件），definition 是签名/路径/列定义。
- 校验（plan guard）：
  - 同一 name 在整份计划里只能有一个 definition；不同定义直接拒绝并免费 replan。
  - consumer 不能早于 provider；由更晚步骤提供则拒绝。
  - 没有任何 provider 的 consume 允许（可能是标准库/外部 API）。
- 注入：计划通过后，runtime 把契约账本传给 coder；coder prompt 列出 `name [stepId]：definition`，要求保持同名/同签名。
- 审计：`plan_proposed` 事件带 provides/consumes；resume 从 checkpoint 的 plan 重建账本。
- 测试：plan-guard 冲突/顺序、planner prompt、coder prompt 渲染。
- 266 tests pass、tsc clean；尚未用真实模型验证效果。

## D112. transfer：契约账本生效；debugger 补上 in-session 触发

- fresh `20261201-140824-226a9a`：6/8 步、99 calls、26.5 分钟、9.0883 元（cap 8，超 1.09）；step-7 撞成本上限。
- 契约账本生效：planner 填了 provides/consumes，计划合并为 model/schema/migration、repo/service、API/main 三组；前 6 步 0 retry。
- resume：+3.0503 元、累计 12.1387；step-7 改了 5 次 service、2 次自检失败后再次撞预算。
- 发现 debugger 缺口：它只在 step 级失败出口触发；tool loop 里的自检失败不会触发，所以这次根本没诊断。
- 修复：in-session 自检失败后也调用一次 diagnose，并把定位拼进 observation；新增/扩展回归测试（observation 包含“失败定位”，产生 diagnose 事件）。
- 266 tests pass、tsc clean；debugger 仍待真实模型验证。

## D113. re-bootstrap：错 bootstrap 测试允许一次受控重写（判据变更）

- 人确认：允许在「失败全部来自本次 run 新增的测试、已有测试全绿」时重写一次 bootstrap 测试。
- 触发：testNode 失败后，按“失败测试名是否出现在新增测试文件/已有测试文件”归类；只在全部落在新增测试时触发，且每个 run 只一次。
- 放行：只允许 replace/delete 本次 run 创建（createdByRun）的测试文件；已有测试仍只读。
- 冻结：重写期间 H1 只校验已有测试（h0）的哈希；重写通过后重新冻结 H1。
- 红-绿：重写通过后跑 baseline red check；若新测试在 baseline 通过或未被收集，判 `INVALID_TEST`。
- 事件：新增 `rebootstrap`（stepId / tests / reason）。
- 测试：orchestrator 用例（错断言 → 失败 → rebootstrap → 重写 → red check → pass；已有测试未被改）。
- 267 tests pass、tsc clean。
- 这是对 H1 冻结语义的受控例外，已记录在案。

## D114. no-progress：同一组测试连续失败 5 次就停

- 在 in-session 自检循环里，按失败测试名排序生成签名；同一 step 连续 5 次相同签名 → `NO_PROGRESS`。
- 路由沿用既有规则：有 replan 预算回 planner，否则终止；不再继续烧 tool loop。
- 新增 `no_progress` 事件（stepId / count / failures）。
- 测试：反复改错但失败集合不变的 session，5 次后终止为 `NO_PROGRESS`。
- 269 tests pass、tsc clean。

## D115. 测试审查角色：bootstrap 过度约束的二次检查

- 新增辅助角色 `Reviewer.review`：在 bootstrap 红-绿通过后、冻结 H1 前，审查新增测试。
- 输出 `{ issues: string[] }`；只列测试问题（额外场景、未指定的状态码/字段、与任务矛盾），不改生产代码。
- 有问题：记录 `test_review` 事件，把 issues 注入 coder 约束，重试 bootstrap（attempts 归零）；每个 step 只审查一次。
- 无问题：继续冻结 H1。
- 用 planner 模型（pro）做一次结构化输出；成本只在 bootstrap 通过后发生。
- 测试：reviewer 报一次问题 → coder 重写测试 → 第二次不再审查 → 运行通过；`test_review` 事件带 issues。
- 状态机边不变；reviewer 是辅助角色。
- 269 tests pass、tsc clean；尚未用真实模型验证。

## D116. transfer 一次 run：reviewer 生效；辅助调用加预算门

- run `20261201-150912-34062b`：4/6 步、64 calls、14.1 分钟、6.1707 元（cap 5，超 1.17）；只跑一次，未 resume。
- 契约账本被 planner 实际填写（provides/consumes），计划按 6 步组织；前 4 步 pass。
- `test_review` 首次真实生效：指出 bootstrap 断言了未指定的 201、使用固定用户名/邮箱；coder 重试 bootstrap 后修正了用户名，但保留 201。
- `debugger` 在 step-5 被调用，但预算已接近上限，诊断调用直接超支；只产生 error 事件。
- 修复：debugger/reviewer 在预算 80% 后跳过（`auxiliaryBudgetBlocked`），把剩余预算留给真正的实现/验收。
- 269 tests pass、tsc clean；transfer 仍 4/5。

## D117. transfer 最后一次：7/8 步，预算仍是瓶颈

- run `20261201-153019-17951c`：7/8 步、123 calls、19.4 分钟、10.22 元（cap 10）；step-8 audit_logs API 首次 COMPILE_ERROR 后预算耗尽。
- 契约账本完整填写；test_review 无误报；no-progress 未触发；debugger 被 80% 预算门跳过。
- 改动 9 文件、399 行；前 7 步全 pass，只差最后一个 audit API 和最终 verify。
- 当前 commit 的 transfer 仍是 fail；历史 pass（3.22）保留。
- 按“最后一次”约定停止，不再 resume。
- 269 tests pass、tsc clean。

## D118. transfer 通过：8/8 步，resume 收尾

- run `20261201-153019-17951c`：fresh 7/8（10.22 元）→ resume step-8（+3.35）→ 8/8、隐藏断言通过。
- 改动 9 文件、422 行；总 167 calls、34.0 分钟、13.567 元。
- 契约账本完整；test_review 无误报；resume 未触发 debugger/re-bootstrap/no-progress。
- 结论：transfer 在当前代码上可以通过，但需要 resume，且成本高（13.57）。
- fast 4 项上次跑在 `920c8d2`；严格同 commit 的 5/5 还需一次 fast suite。
- 269 tests pass、tsc clean。

## D119. fast suite 3/4；reviewer 误报修复

- 高峰价 fast suite `2026-12-01 16:12–16:42`：defect/cross/humanize pass，medium fail；合计 5.4617 元。
- medium `20261201-161852-88969d`：120/120 calls、2.1967 元；根因是 reviewer 把状态码/字段名/PUT 部分更新判成过度约束，强制重写 bootstrap，feature 步随后连续 COMPILE_ERROR。
- 修复 reviewer prompt：只报行为/场景层面的额外约束；不报状态码、字段名、HTTP 方法、响应格式等实现惯例；不确定不报。
- 269 tests pass、tsc clean。
- 当前 5 任务：transfer 已通过（fresh+resume）；fast 3/4（medium 待复跑）。

## D120. fast suite 3/4：输出只截尾导致编译错误不可见

- 第二次 fast suite `2026-12-01 17:39–18:08`：defect/cross/humanize pass，medium fail `COMPILE_ERROR`；合计 3.5839 元。
- reviewer 误报已修（medium 的 `test_review` 为 issues: []）。
- 真正原因：`runCommandTool` 的 `output` 只 `tail(2000)`；pytest warnings 在尾部，`ImportError/ERROR collecting` 在头部被截掉，coder/debugger 只能看到 warnings。
- 修复：`clipOutput` 保留头 1500 + 尾 1500；`selectFailureSection` 支持 `= ERRORS =` / `ERROR collecting`。
- 271 tests pass、tsc clean。
- 当前 5 任务：transfer pass；fast 3/4（medium 待复跑）。

## D121. fast suite 3/4：medium 修复生效；跨层缺隐藏语义

- 第三次 fast suite `2026-12-01 18:26–19:00`：defect/medium/humanize pass，跨层 hidden fail；合计 2.1309 元。
- medium 通过，验证了 D120 的输出头尾修复：coder 能看到 import/collection 错误。
- 跨层 `20261201-184052-e8e8a0`：agent 自测 pass，隐藏 `test_repeated_import_is_idempotent` 失败（重复导入后 total 4，期望 2）。
- 根因：bootstrap 测试没有覆盖任务明确要求的“重复导入不重复记账”；reviewer 只查过度约束，不查需求覆盖。
- 当前 5 任务：transfer pass；fast 3/4。strict 同 commit 5/5 仍未达成。
- 下一步（离线）：reviewer 增加“任务显式要求 → 测试覆盖”检查。
- 271 tests pass、tsc clean。

## D122. 测试审查增加“需求覆盖”检查

- 背景：跨层 run `20261201-184052-e8e8a0` agent 自测通过，但 hidden 的“重复导入不重复记账”失败；bootstrap 测试漏了这条显式要求。
- reviewer 输出扩展为 `{ issues, missingCoverage }`：
  - issues：过度约束（额外行为/场景）；
  - missingCoverage：任务明确要求、但新增测试没有覆盖的行为。
- 运行时把两者都注入 bootstrap 重试约束；事件 `test_review` 同时记录两个数组。
- prompt 明确要求逐条核对任务显式要求是否有测试断言；不确定不报。
- 测试：reviewer 返回 missingCoverage → bootstrap 重试用例通过，事件字段校验。
- 271 tests pass、tsc clean；尚未用真实模型验证。

## D123. fast suite 4/4；需求覆盖检查生效

- 第四次 fast suite `2026-12-01 19:01–19:27`：defect/medium/跨层/humanize 全部 pass；合计 2.1393 元。
- 跨层上次 hidden fail（重复导入未去重），本次 reviewer 的 `missingCoverage` 触发 bootstrap 补测，隐藏通过。
- 当前能力证据：transfer pass（8/8，13.57 元）+ fast 4/4（2.14 元）。
- 口径说明：transfer 跑在更早的 harness 版本（输出头尾/覆盖检查之前）；严格同 commit 5/5 需要重跑 transfer，本次未做。
- 271 tests pass、tsc clean。

## D124. 产品壳第一刀：pct patch / report / bin / 最终报告

- `pct patch <runId>`：从 checkpoint 的 baseline（或 work 根提交）输出 unified diff，便于把改动应用到真实仓库。
- `pct report` 增加 cost / calls / tokens / duration；resume 的 run 取**最后一个** `run_finished`（之前取第一个，会显示失败那段）。
- `package.json` 增加 `bin: { pct: src/cli.ts }`，`npm link` 后可直接用 `pct ...`。
- 新增 `docs/07-final-report.md`：5/5 证据、成本、机制、局限、复现命令。
- 272 tests pass、tsc clean。

## D125. 仓库内 `.pct.json`：只允许验证/自检/预算

- `src/context/repo-config.ts`：读取仓库根 `.pct.json`，strict 校验。
- 允许字段：`verify`（完整验收命令）、`selfCheck`（自检命令）、`limits`（步数/调用/成本等预算）。
- 禁止字段：模型、baseURL、API key——目标仓库可能不可信，不能让它改模型端点或注入凭证。
- 优先级：默认值 < 项目配置 < 仓库配置 < local config < 环境变量 < CLI（目标仓库的 verify/预算优先于工具自带项目配置）。
- `run` 使用仓库配置；`eval` 仍以任务定义里的 verify 为准（避免任务集被仓库配置悄悄改写）。
- 测试：读取/非法字段/无文件/合并/项目配置覆盖仓库配置。
- 272 tests pass、tsc clean。

## D126. 产品壳：pct pr / task-file / PR 密钥脱敏

- `pct pr <runId>`：输出 Markdown PR 文案：结果、成本、变更统计、验证命令、备注；resume 的 run 取最后一个 run_finished。
- `pct run --task-file <path>`：从文件读任务，和 `--task` 二选一。
- PR 文案中的验证命令做密钥脱敏（`*_SECRET/KEY/TOKEN/PASSWORD=...` → `***`），避免分享时带出凭证。
- 新增 `src/log/redact.ts` + 单测；workspace 增加 diffNameOnly/diffStat。
- 278 tests pass、tsc clean。

## D127. 产品壳：pct init / list 成本展示

- `pct init --repo <path> [--verify "..."] [--self-check "..."] [--force]`：
  - 自动检测验收命令（缺省时用 detectVerifyCommand）；
  - 写入仓库根 `.pct.json`；
  - 已存在时默认拒绝，`--force` 才覆盖。
- `pct list`：
  - 只列含 `run.jsonl` 的真实 run，跳过 eval-* source 目录；
  - 增加 cost / reason 列。
- 测试：init 写入、已存在拒绝、force 覆盖；list 无 run.jsonl 跳过。
- 280 tests pass、tsc clean。

## D128. 开源前 README / 元数据 / 配置优先级

- README 重写为开源结构：英文主 README + `README.zh-CN.md`；包含快速开始、命令、架构、结果、安全模型、局限、贡献。
- `package.json` 增加 repository/homepage/bugs/keywords，description 改为英文；`private: true` 保留（不发布 npm，用源码/npm link）。
- 配置优先级修正：默认值 < 项目配置 < 仓库配置 < local < 环境变量 < CLI。目标仓库的 `.pct.json` 不再被工具自带项目配置覆盖；仓库配置仍不能设置模型/密钥。
- 清理临时文件；280 tests pass、tsc clean。
- 开源还差 LICENSE：未擅自选择，等确认 MIT / Apache-2.0。

## D129. 开源许可与 CI

- 人确认使用 **MIT**；新增 `LICENSE`（Copyright 2026 sude46），`package.json` 增加 `"license": "MIT"`。
- README 英/中的 License 段改为 MIT + LICENSE 链接。
- 新增 `.github/workflows/ci.yml`：Node 24 + `npm ci` + `npm test` + `npx tsc --noEmit`。
- 280 tests pass、tsc clean；tag `v0.1.0`。

## D130. 产品壳：pct doctor 环境预检

- `pct doctor [--repo <path>] [--runs-dir runs]`：只读预检 + 确保 runs 可写。
- 检查：Node >=24、git 仓库、工作区干净、`.pct.json` 合法、verify 命令、API key（env/key 文件）、node_modules、runs 目录。
- 任一 error 退出码 1；只有 warn（如未配置 key）退出码 0。
- 测试：全绿、脏工作区、非法 `.pct.json`、无 verify、无 API key 五种场景。
- 285 tests pass、tsc clean。

## D131. 收尾：范围、案例、变更记录、README 演示

- 新增 `docs/08-scope.md`：支持范围、真实证据、不声称的能力、扩展大仓库前的 probe 规则。
- 新增 `docs/09-case-study.md`：transfer 8/8、reviewer 误报、输出截断三个真实复盘。
- 新增 `CHANGELOG.md`：v0.1.0 特性、结果、局限。
- README 英/中加入 Mermaid 状态图 + 真实 run 的文字演示（不依赖截图/API）。
- 285 tests pass、tsc clean。

## D132. demo 脚本：fixture 不是独立 git 仓库

- 发现 README quick start 的 `--repo fixtures/off-by-one` 会失败：fixture 是父仓库的子目录，不是独立 git 仓库。
- 新增 `scripts/demo-off-by-one.sh`：复制 fixture 到临时目录，`git init` + commit，再跑 `pct run --mode isolated`。
- 脚本检查 Node >= 24；否则给出明确错误（系统 `node` 可能是 v18）。
- README 英/中 quick start 改为 `bash scripts/demo-off-by-one.sh`，并给出手动 `--repo /path/to/your/repo` 示例。
- 285 tests pass、tsc clean。

## D133. 仓库卫生 + 未完成项说明

- 清理本地残留 `docs/.dsh-ops-update-*.lock`（gitignore 内的工具锁，不该留在工作区）。
- 文档中的机器路径 `/home/ubuntu/.config/pct/deepseek.key` 统一改为 `$HOME/.config/pct/deepseek.key`，避免把个人环境写死进开源文档。
- 新增 `docs/10-roadmap.md`：8 个未完成能力的现状/不做原因/启动条件/预估成本，5 项已知工程债，明确 non-goals。
- 新增 `.github/ISSUE_TEMPLATE/feature_request.md`：要求先给真实任务、验收命令和失败证据，不接受“先建能力再找问题”。
- README 英/中的 Known limitations 与文档索引加上 roadmap 链接；`08-scope.md` 指向 roadmap。
- 仓库无 tracked 的日志/临时文件/密钥；`fixtures/wzry-pages/` 仍按设计 gitignore，由抓取脚本生成。
- 285 tests pass、tsc clean。
