# plan-code-test

给一句话任务，agent 在仓库里读代码、写代码、跑测试、失败重试；全过程写入 `runs/<runId>/run.jsonl`，可回放。

## 命令

```bash
npm test                 # 单测（不需要 API key）
npx tsc --noEmit         # 类型检查
node src/cli.ts run --repo <path> --task "<描述>" [--task-file <path>] [--mode isolated|branch] [--allow-unisolated]
node src/cli.ts resume <runId>           # 从 checkpoint 续跑失败的 run
node src/cli.ts replay <runId>
node src/cli.ts report <runId>
node src/cli.ts patch <runId>            # 输出基线到当前的 unified diff
node src/cli.ts pr <runId>               # 输出 PR 文案（含密钥脱敏）
node src/cli.ts init --repo <path> [--verify "<命令>"] [--self-check "<命令>"]
node src/cli.ts list
node src/cli.ts eval [--task <id>] [--resume <runId>]
node src/cli.ts eval --tasks evals/scorecard-5.json   # 5 任务评分卡
```

安装为命令（可选）：`npm link` 后可直接用 `pct run/report/patch/...`。

## 设计文档

- `docs/01-criteria.md` 判定标准
- `docs/02-design.md` 机制与决策
- `docs/03-decisions.md` 实现决策
- `docs/03-eval.md` 评测与结果
- `docs/05-scorecard.md` 当前成绩单与下一步
- `docs/06-scorecard-5.md` 5 任务评分卡（执行定义）
- `docs/07-final-report.md` 最终报告（5/5 证据、成本、局限）
- `docs/99-failure-case.md` 真实失败案例

## 仓库配置（可选）

目标仓库根放 `.pct.json`：

```json
{
  "verify": "npm test",
  "selfCheck": "npx tsc --noEmit",
  "limits": { "maxSteps": 10, "maxModelCalls": 150 }
}
```

只允许 `verify` / `selfCheck` / `limits`；**不能放模型、baseURL、API key**。  
优先级：默认值 < 仓库配置 < 项目配置 < local config < 环境变量 < CLI。`run` 会自动读取；`eval` 仍以任务定义里的 verify 为准。

## 环境

Node 24（本机在 `~/.local/node/24`），密钥走 `DEEPSEEK_API_KEY` 或 `apiKeyFile`（仓库外，权限 `600/400`）。

## 当前状态

5 任务 **5/5**：defect / medium / 跨层 / transfer / 陌生仓库全部通过。
transfer run `20261201-153019-17951c`：8/8 步、隐藏断言通过、13.567 元（fresh + resume）。
fast 评分卡（当前代码）：**4/4**，2.1393 元。
陌生仓库：humanize（Python）、pflag（Go）均通过。
严格“同一 commit 的 5/5”未重跑 transfer；详见 `docs/07-final-report.md`。

代码：`280 tests pass`，`tsc exit 0`。
新增 debugger（失败定位）、契约账本（provides/consumes）、re-bootstrap（错测试受控重写）、测试审查（含需求覆盖）、no-progress 早停；均已单测。
