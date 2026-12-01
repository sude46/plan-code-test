# Held-out 任务预检

新任务在跑 agent 前，先过这份检查。目标是避免“测试本身写错”被误判成 agent 能力失败。

## 1. 路由/接口

- 修改已有接口时，路径必须从 `main.py` 的 `include_router(prefix=...) + router path` 推导，或从现有测试确认。
- 新接口才允许 baseline 404；已有接口的 hidden 不能在 baseline 404。
- task 文本写明“现有接口”的路径；不要写“导入接口”但不给路径。
- 不要新建别名路由来绕过 hidden。

## 2. baseline hidden

在真实仓库上手动跑 hidden：

```bash
cp evals/<task>/hidden.py <repo>/tests/...
<verify command>
```

必须确认：

- 失败原因是**行为断言**（余额/字段/计数不对）
- 不是 404、fixture not found、collection error、UNIQUE 冲突
- 现有测试仍然全绿（隐藏测试除外）

另外：

- 基线要在**干净副本**上跑（排除 `.git` / `.venv` / `__pycache__`），否则会漏掉“clone 后缺文件”的问题。
- 被 `.gitignore` 忽略的生成文件不会进入 eval 的 clone（`git add -A` 跳过）；需要的文件必须放进 `setup` 显式复制，不要靠 `git add -f`（会连带 `.env`/`.venv`）。
- 隐藏测试要同时验证：baseline 红、参考修复后绿。只验证“能跑”不算有效。

如果 hidden 在 baseline 是 404/收集失败，先修 task/hidden，不要跑 agent。

## 3. 测试范围

- bootstrap/hidden 测试必须放在 verify 命令实际收集的目录/命名下。
- 例如 verify 只跑 `pytest tests/integration`，不要写到 `tests/unit`。
- 测试数据用户名/邮箱/ID 必须唯一，避免与现有测试冲突。

## 4. 改动面

- 记录预期改动文件数。
- 跨模块按**结构**认定：模型/迁移/路由/服务/仓储/测试等多层都改到即可；不强制凑满 9 个文件（D97）。
- 如果真实需求只有 5–7 个文件，就记录为“跨层”，不要硬凑 9 文件。

## 5. 跑后记录

每个 run 记录：

- runId、pass/fail
- attempts、replans
- costCNY、elapsed
- 失败码 / 失败阶段
- 实际改动文件

失败后先判断是：

1. 任务/hidden 写错 → 修任务，不修 agent
2. harness 通用问题 → 修 harness
3. 真实能力边界 → 记录，不反复重跑

## 6. 已知教训

- 跨层导入第一次 hidden 用了不存在的 `/api/v1/import`，实际是 `/api/v1/import-export/import`；4 次 run 无效。
- self-check 只截 pytest tail 会漏掉 `assert`，应抽取 `FAILURES` 段（D79）。
- pytest exit 4 / setup 错误不能当成有效红（D68/D70）。
- `_version.py` 这类被 gitignore 的生成文件不会进入 clone；用 `setup` 补（D99），否则 agent 会为环境缺口多改无关文件。
- `verify` 数组的每一项必须是完整命令；`[env, KEY=VALUE, -m, pytest]` 这种 token 数组会让自检只跑 `env`（D100）。
- bootstrap 测试只能断言任务明确行为；过度约束（额外场景/并发/性能）会让 coder 追一个错测试（D100）。
