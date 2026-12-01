# 案例复盘（2026-12-01）

> 只引用真实 run。每个案例都写：现象、根因、修复、结果。

## 案例 1：transfer 8/8（成功）

任务：给 CoinWise 加账户转账能力（8 文件级、6 层链路、幂等键、审计日志、迁移）。

### 过程

1. **fresh run** `20261201-153019-17951c`
   - 8 步计划；前 7 步 pass
   - step-8（audit API）首次 `COMPILE_ERROR` 后撞 cap 10
   - 成本 10.22 元、123 calls、19.4 分钟
2. **resume**（同一 runId）
   - 从 step-8 继续，前 7 步不重做
   - step-8 一次通过
   - +3.35 元、+44 calls
3. **隐藏断言通过**：8/8，9 文件、422 行，总 13.567 元

### 起作用的机制

- **契约账本**：planner 填了 `provides/consumes`，计划按 model/schema → migration → API/main → bootstrap → repository → service → transfers API → audit API 分层
- **checkpoint/resume**：保住了前 7 步，避免 fresh 重跑
- **test_review**：step-4 `issues: []`，没有误报

### 没起作用的

- **debugger**：step-8 失败时预算已 10.22，被辅助调用 80% 预算门跳过
- **no-progress**：未触发

### 教训

- 跨模块任务的瓶颈经常是**预算**，不是单点能力
- resume 是这类任务的关键基础设施
- 5/5 的 transfer 是 fresh + resume 的组合，不是一次 run

## 案例 2：reviewer 误报（失败 → 修复）

fast suite `2026-12-01 16:12–16:42` 的 medium：

- `test_review` 报 3 条问题：断言 `201/200`、字段名 `total_income/total_expense`、`PUT` 部分更新
- 这些是项目现有 API/测试惯例，不是额外行为
- 触发 bootstrap 重写后，feature 步连续 `COMPILE_ERROR`，撞 120 次调用上限
- 成本 2.20 元，任务 fail

### 根因

reviewer 把“任务文本没写、但项目已有惯例”的实现细节当成过度约束。

### 修复

reviewer 只报**行为/场景层面**的额外约束：

- 不报状态码、字段名、HTTP 方法、响应格式
- 不确定不报

### 结果

下一次 fast suite 的 medium 通过（0.30 元）。

### 教训

**审查器也会制造工作量。** 审查规则要保守，宁可漏报，不要误报。

## 案例 3：编译错误不可见（失败 → 修复）

fast suite `2026-12-01 17:39–18:08` 的 medium：

- step-2 连续 `COMPILE_ERROR`
- 自检 `failures` 为空，输出尾部全是 pytest warnings
- 成本 2.11 元、129 calls

### 根因

`runCommandTool` 的 output 只保留最后 2000 字符；pytest 的 warnings 在尾部，`ImportError / ERROR collecting` 在头部被截掉。coder 和 debugger 都看不到真正的错误。

### 修复

- output 改为**头 1500 + 尾 1500**
- `selectFailureSection` 增加 `= ERRORS =` / `ERROR collecting`
- 加单测：长输出必须保留头部 import 错误

### 结果

下一次 fast suite 的 medium 通过；跨层也在后续 run 通过。

### 教训

**可观测性本身就是 agent 能力的一部分。** 模型看不到错误，就会在错误文件上反复打转。

## 三个案例的共同点

- 失败几乎都不是“模型不会写代码”，而是：
  - 看错文件
  - 测试写错 / 漏测
  - 看不到错误
  - 预算不足
- 修复都落在 harness 层，而不是加任务特判
- 每个修复都有单测；真实 run 只用来验证，不用来试错
