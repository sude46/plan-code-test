# plan-code-test

给一句话任务，agent 在仓库里读代码、写代码、跑测试、失败重试；全过程写入 `runs/<runId>/run.jsonl`，可回放。

## 命令

```bash
npm test                 # 单测（不需要 API key）
npx tsc --noEmit         # 类型检查
node src/cli.ts run --repo <path> --task "<描述>" [--mode isolated|branch] [--allow-unisolated]
node src/cli.ts resume <runId>           # 从 checkpoint 续跑失败的 run
node src/cli.ts replay <runId>
node src/cli.ts report <runId>
node src/cli.ts list
node src/cli.ts eval [--task <id>] [--resume <runId>]
node src/cli.ts eval --tasks evals/scorecard-5.json   # 5 任务评分卡
```

## 设计文档

- `docs/01-criteria.md` 判定标准
- `docs/02-design.md` 机制与决策
- `docs/03-decisions.md` 实现决策
- `docs/03-eval.md` 评测与结果
- `docs/05-scorecard.md` 当前成绩单与下一步
- `docs/06-scorecard-5.md` 5 任务评分卡（执行定义）
- `docs/99-failure-case.md` 真实失败案例

## 环境

Node 24（本机在 `~/.local/node/24`），密钥走 `DEEPSEEK_API_KEY` 或 `apiKeyFile`（仓库外，权限 `600/400`）。

## 当前状态

已通过：T2、creator-dm、coinwise summary、T3（contract/stranger/B0）、coinwise defect/medium/cross-layer、coinwise transfer、humanize 陌生仓库、T4/T5。
transfer run `20261201-083510-9b1ab6`：8/8 步、隐藏断言 55 passed；按结构认定跨模块（D97），不凑 9 文件。
陌生仓库：humanize run `20261201-091155-f1eae9` pass，709 passed（小型纯 Python 库，不外推大仓库/模糊需求）。
fast 评分卡：**4/4**（正式 suite，1.67 元）；5 任务：**transfer 已通过**（8/8，fresh+resume，13.57 元）；strict 同 commit 5/5 待 fast suite 复跑。
第二个陌生仓库 pflag（Go）已通过：run `20261201-134448-c358df`，73 calls、0.93 元。

代码：`269 tests pass`，`tsc exit 0`。
新增 debugger（失败定位）、契约账本（provides/consumes）、re-bootstrap（错测试受控重写）、测试审查、no-progress 早停；均已单测。
