# 最终报告（2026-12-01）

> 只记录真实 run。`pass` 以隐藏断言/验收命令为准；成本为实际 `costCNY`。

## 1. 5 任务结果

| # | 任务 | 类型 | 最近 run | 结果 | 成本 |
| ---: | :--- | :--- | :--- | :--- | ---: |
| 1 | coinwise 账户余额差额 | defect | `20261130-181912-e2f169` | pass | 0.3777 |
| 2 | coinwise 月报刷新 | medium | `20261130-190512-c3c6c9` | pass | 0.2359 |
| 3 | coinwise CSV 导入一致性 | 跨层 | `20261201-191451-db8f60` | pass | 0.9334 |
| 4 | coinwise transfer | 跨模块 | `20261201-153019-17951c` | pass（fresh + resume） | 13.5670 |
| 5 | humanize naturalsize | 陌生仓库 | `20261201-192745-574789` | pass | 0.3468 |

**5/5。**

补充：transfer 跑在更早的 harness 版本（输出头尾、需求覆盖检查之前）；严格“同一 commit 的 5/5”没有重跑 transfer，但 fast 4 项在当前代码上 4/4。

## 2. 当前 fast suite（同 commit、同配置）

```
node src/cli.ts eval --tasks evals/scorecard-5-fast.json
```

| 任务 | run | 结果 | calls | 成本 |
| :--- | :--- | :--- | ---: | ---: |
| defect | `20261201-190147-c5590e` | pass | 28 | 0.4086 |
| medium | `20261201-190746-3f57a0` | pass | 30 | 0.4505 |
| 跨层 | `20261201-191451-db8f60` | pass | 83 | 0.9334 |
| 陌生仓库 | `20261201-192745-574789` | pass | 20 | 0.3468 |
| **合计** | | **4/4** | | **2.1393 元** |

空闲价。跨层因为补“重复导入不重复记账”的测试多用了 calls。

## 3. 额外陌生仓库

| 仓库 | 语言 | run | 结果 | 成本 |
| :--- | :--- | :--- | :--- | ---: |
| pflag | Go | `20261201-134448-c358df` | pass | 0.9303 |

加上 humanize（Python），陌生仓库覆盖 2 种语言。

## 4. 这一轮补的通用机制

- **debugger**：失败后定位可疑文件并自动授权
- **契约账本**：计划期声明 `provides/consumes`，校验同名冲突与消费顺序
- **re-bootstrap**：错 bootstrap 测试允许一次受控重写，重写后重新红-绿
- **no-progress**：同一组测试连续失败 5 次就停
- **测试审查**：检查过度约束 + 任务明确要求是否有测试覆盖
- **输出头尾保留**：pytest warnings 不再挤掉 import/collection 错误
- **checkpoint/resume**：transfer 的 step-8 靠它完成
- **多语言**：Go 测试文件识别、根目录 bootstrap、go self-check

## 5. 已知局限

- 单次 pass；没有做 3 次方差评测
- transfer 成本高（13.57 元），且需要 resume
- 大仓库（>500 文件）未验证
- 模糊需求只做到“测试审查”，没有完整需求账本/提问协议
- 隐藏断言由本仓库维护，不是外部 benchmark
- transfer 的严格同 commit 5/5 未重跑

## 6. 复现

```bash
npm test
npx tsc --noEmit

# 5 任务 fast suite（4 道；transfer 单独跑）
node src/cli.ts eval --tasks evals/scorecard-5-fast.json

# transfer（pro，建议空闲时段 + cap >= 10）
PCT_MODEL_CODER=deepseek-v4-pro \
PCT_MAX_MODEL_CALLS=180 \
PCT_TIMEOUT_MS=1800000 \
PCT_MAX_COST_PER_RUN=10 \
node src/cli.ts eval \
  --tasks evals/heldout-coinwise-transfer.json \
  --task coinwise-transfer-integrity

# 查看 run
node src/cli.ts report <runId>
node src/cli.ts replay <runId>
node src/cli.ts patch <runId>
```

## 7. 当前代码

```
271 tests pass
tsc exit 0
commit 8421a06（tag v0.5-5of5）
```
