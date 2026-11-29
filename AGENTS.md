# AGENTS.md — 给 AI 的工作契约

> 每一轮开工前先读这份文件。它是项目的硬约束，不是建议。

## 0. 定位（一句话）

`plan-code-test`：输入一道具体的开发任务，输出代码改动；用测试验收；失败按协议打回重做或重规划；全过程可回放。

它不是补全工具，也不是通用平台。**没有 UI、没有数据库、没有并发调度、没有多租户。**

## 1. 技术栈（锁定，不许更换）

- TypeScript + Node 24（直接 `node src/cli.ts` 跑 `.ts`，不引入构建步骤）
- 包管理：**npm**（本机没有 pnpm）
- 编排：`@langchain/langgraph`（`StateGraph`，条件边、检查点）
- 角色：`@langchain/core` + `@langchain/openai`；coder 用 `create_agent`（需要工具循环），planner / tester 用 `withStructuredOutput`（一次调用出 JSON）
- 结构校验：`zod`（strict）
- 模型：DeepSeek（OpenAI 兼容端点，`DEEPSEEK_API_KEY` 从环境变量来）
- 测试：`node:test` + `ScriptedLlm`（假模型，不需要 API key）

**依赖白名单（只允许这四个运行时依赖，其它一律不装）**

```
@langchain/langgraph
@langchain/core
@langchain/openai
zod
```

devDependencies 只允许：`typescript`、`@types/node`。

## 2. 目录结构（不许自行调整）

```
src/
  protocol/   消息 schema（zod）与类型
  state/      LangGraph 状态定义与三个计数器
  graph/      节点、条件边、终止判断
  roles/      planner.ts  coder.ts  tester.ts
  context/    上下文组装与预算裁剪
  tools/      只读工具、写文件、命令执行（白名单）
  log/        事件追加与回放
  cli.ts      入口
test/         node:test 单测（必须能用假模型跑）
fixtures/     测试用的小仓库（agent 的改造目标）
runs/         每次运行的 jsonl（git 忽略）
docs/         01-criteria.md  02-design.md  03-decisions.md
```

## 3. 验收命令（每轮必跑，贴原文输出）

首次开工先执行一次 `npm install`，**只装**白名单里的四个运行时依赖 + 两个 devDependency。

```
npm test
npx tsc --noEmit
```

不许写「应该能通过」「逻辑上没问题」。只贴命令的真实输出。

## 4. 硬性禁止

- 不加白名单外的依赖
- 不写前端 / Web UI / HTTP 服务 / 任何需要起端口的组件
- 不用数据库（状态在内存，审计在 jsonl）
- 不改 `docs/01-criteria.md` 与 `docs/02-design.md` 的**机制与判据**（要改先提出来，等人确认）；
- `docs/03-decisions.md` 是**可追加的**：实现级的决定自己写进去，不必请示
- 不碰 `evals/` 与 `fixtures/` 里的隐藏断言
- 不跳过失败的测试，不用 mock 掩盖真实失败
- 不写 `runs/` 之外的持久化文件
- **不改 `fixtures/` 里任何测试文件**（含 `*.test.*`、`test/`、`tests/`、`__tests__/`、`spec/`、`package.json`、`tsconfig*.json`、`.github/**`）；跑 run 前后测试文件哈希必须一致
- **git 操作只发生在任务分支（`pct/<runId>`）或工作副本内**；不许在 `plan-code-test` 自己的仓库里做实验性 commit、reset 或 stash
- 开跑前必须检查目标仓库工作区干净（`git status --porcelain` 为空），不干净就拒绝，不许自动 stash
- 失败一律用**枚举错误码**（见 `docs/02-design.md` §7），不许用字符串包含或布尔值判断失败类型

## 5. 工作方式

- **一轮只做一个切片**，做完立刻 commit：`feat: <切片名>`
- **先写测试（红），再写实现（绿）**；测试必须能用 `ScriptedLlm` 注入固定输出
- 缺 `DEEPSEEK_API_KEY` 时，真实模型相关测试必须**显式打印 skip**，不许静默跳过
- 每轮结束汇报三件事：改了什么、`npm test` 结果、下一个切片是什么

## 6. 文档的可信度（重要）

`docs/03-eval.md` 和 `docs/99-failure-case.md` 由你（AI）在真的做出东西之后自己生成，但必须满足：

- `99-failure-case.md` 必须引用具体的 `runs/<id>.jsonl`、具体数字、具体失败原因，**不许编案例**
- `03-eval.md` 每个任务必须有可执行命令和预期结果，跑不通的不许写进去
- 生成后交给 human 审，不许自己宣布完成

## 7. 遇到不确定时的分界

分两类，别搞反：

| 类型 | 例子 | 怎么办 |
| :--- | :--- | :--- |
| **契约与判据** | 改判据、改禁止项、加依赖、改错误码分类、改状态机的边 | **停下来问**，不许自己改 |
| **实现细节** | 函数怎么拆、提示词怎么写、阶段内部怎么实现、inventory 取哪些字段、上限多少 | **自己结合实际决定，不要问**；决定追加到 `docs/03-decisions.md` |

判据：如果一条内容改了，**测试会红** → 属于契约，要问；**测试不会红** → 实现细节，自己定。
