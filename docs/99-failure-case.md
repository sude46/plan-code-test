# 失败案例（真实 run）

> 每条都引用 `runs/<id>/run.jsonl` 的**真实事件与数字**。`runs/` 不入库，需在本机打开对应文件核对。
> 不编案例：下面两个失败都实际发生过。

## 案例 1（真实模型）：planner 把已有测试放进 bootstrap，触发 `TOOL_DENIED`

**Run**：`runs/20261129-120151-bd3f16`
**任务**：off-by-one（`clamp(10, 0, 10)` 应为 10）
**终止原因**：`TOOL_DENIED`，`run_finished` 记录 `attempts=0`、`replans=1`

事件序列（节选）：

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | `step-1` feature，`files=["src/clamp.ts"]` |
| 5 | `plan_proposed`（重规划后） | `step-1` **bootstrap**，`files=["test/clamp.test.ts"]` |
| 7 | `schema_violation` | `TOOL_DENIED`：bootstrap 阶段不允许 `replace` 已有测试文件 |
| 10 | `schema_violation` | 同一越权再次发生 |
| 11 | `run_finished` | `verdict=fail`、`reason=TOOL_DENIED` |

**根因**：planner 收到“需要补测试”的语言线索后，排了一个 bootstrap 步骤去**修改**已有测试文件；而 §4.1 规定 bootstrap 只能**新建**测试，已有测试只读。harness 的守卫正确拦截，没有被绕过。

**修复**：只改提示词（`src/roles/chat.ts`），明确：
- bootstrap 只能 `create` 尚不存在的测试文件；
- 已有测试覆盖目标时不要排 bootstrap；
- coder 不要尝试 `replace` 测试文件。

修复后同一任务通过：`runs/20261129-120354-96dde5`。

## 案例 2（真实模型）：coder 返回 `needMoreInfo`，触发 `INFO_INSUFFICIENT`

**Run**：`runs/20261129-120237-c1bbc1`
**任务**：async-config（`loadConfig` 改异步）
**终止原因**：`INFO_INSUFFICIENT`，`run_finished` 记录 `attempts=1`、`replans=1`

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | `step-1` bootstrap，`files=["test/config.test.ts"]`（测试文件） |
| 3 | `step_started` | bootstrap 开始 |
| 7 | `run_finished` | `verdict=fail`、`reason=INFO_INSUFFICIENT` |

**根因**：planner 把测试文件放进授权列表，coder 发现“要改测试才能满足任务”与“测试只读”冲突，选择 `needMoreInfo` 而不是硬改——这符合协议（不硬猜）。问题在 planner 的文件选择，不在 coder。

**修复**：同案例 1（提示词约束）。修复后通过：`runs/20261129-120459-2e15ab`。

## 案例 3（脚本模型）：连续两次改错 → 重试耗尽 → `TEST_FAILED`

**Run**：`runs/20261129-120144-d2ad8e`
**目的**：验证“错误码决定边”和终止条件，**不是**真实模型能力评测。
**模型**：`ScriptedCoder` 固定注入两次错误编辑（`a * b`、`a / b`），tester 跑真实 `npm test`。

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 4 | `edit_applied` | 第一次：`a - b` → `a * b` |
| 5 | `test_run` | `exitCode=1`、`passed=false`、失败用例 `add 2 + 3` |
| 6 | `verdict` | `fail`、`code=TEST_FAILED` |
| 7 | `retry` | `attempt=1`、`max=2` |
| 9 | `edit_applied` | 第二次：`a - b` → `a / b` |
| 10 | `test_run` | 再次 `exitCode=1` |
| 12 | `run_finished` | `verdict=fail`、`attempts=2`、`reason=TEST_FAILED` |

**判定**：`attempts` 到达上限、`replans=0` 无重规划额度，状态机正确终止；工作副本被 `reset --hard` 回尝试基线（`src/math.ts` 仍是 `a - b`）。

## 结论

- 三次失败都不是“模型乱来”，而是**授权边界**与**测试只读**碰撞；守卫与错误码分类按设计生效。
- 两个真实失败暴露的是 planner 提示词问题，修复只改提示词，**没有放宽任何校验**。
- 已知风险：提示词约束是概率性的，模型仍可能再次把测试文件放进 `files`；兜底是 `TOOL_DENIED` + 重规划，不会静默改测试。
