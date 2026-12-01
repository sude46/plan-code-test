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

## 案例 4（真实模型）：数据文件太大，coder 只能 `needMoreInfo`

**Run**：`runs/20261129-130211-0d4a2e`
**任务**：wzry-rag 补 16 个英雄技能知识
**终止原因**：`INFO_INSUFFICIENT`，`attempts=1`、`replans=1`

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | bootstrap 写测试 → feature 写 `ingest/parse_details.py` → verify |
| 5 | `plan_proposed`（重规划） | 增加 feature：直接改 `data/processed/docs.jsonl` |
| 12 | `retry` | step-2 `SCHEMA_VIOLATION`（脚本输出不合 schema） |
| 17 | `step_started` | step-3 目标是 `data/processed/docs.jsonl` |
| 18 | `run_finished` | `verdict=fail`、`reason=INFO_INSUFFICIENT` |

**根因**：`docs.jsonl` 是大文件，coder 只能返回 `edits`（`oldText` 唯一匹配），无法“运行脚本生成数据”；模型选择返回 `needMoreInfo` 而不是伪造内容。协议按 §2 规则 4 回到 planner，重规划一次后仍无解，终止。

**这暴露的是设计边界，不是模型偷懒**：§4 规定 coder 不执行命令，而这类任务必须跑生成脚本。修复方向是给 coder 加“受控执行 ingest 脚本”的能力（或把数据生成放到 bootstrap 的构建步骤），需要改契约，待确认。

## 案例 5（真实模型，generate 已就绪）：结构化输出写不出完整解析器

**Run**：`runs/20261129-133319-8a6aa6`（`--allow-unisolated`）
**任务**：wzry-rag 补 16 个英雄技能知识
**终止原因**：`INFO_INSUFFICIENT`，`attempts=2`、`replans=1`

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | feature 写 `ingest/parse_details.py` → generate → generate → verify |
| 7 | `retry` | step-1 `SCHEMA_VIOLATION`（第 1 次） |
| 9 | `run_finished` | `verdict=fail`、`reason=INFO_INSUFFICIENT` |

**根因**：解析器是一个新文件，coder 必须用 `edits[].newText` 一次性输出完整内容；两次输出都不合 schema，重规划后模型选择 `needMoreInfo`。协议未硬猜，按 §2 规则 4 终止。

**设计含义**：`generate` 解决了“缺一类任务”，但没有解决“大文件生成”。下一步要么给 coder 分块写入能力（多步 create + append），要么把文件生成也交给 generate 脚本模板。属于能力边界，先记录，不擅自改契约。

## 案例 6（真实模型，append 已就绪）：首块 create 仍产不出来

**Run**：`runs/20261129-135212-00b1b8`（`--allow-unisolated`）
**终止原因**：`INFO_INSUFFICIENT`，`attempts=1`、`replans=1`

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | bootstrap 写测试 → feature 写解析器 → generate → verify |
| 4 | `edit_applied` | bootstrap 新建 `tests/test_parse_details.py` |
| 7 | `verdict` | bootstrap pass，`redGreen=10` |
| 10 | `plan_proposed`（重规划） | 计划结构不变 |
| 12 | `run_finished` | `reason=INFO_INSUFFICIENT` |

**根因**：append 解决了“后续追加”，但第一个 `create` 块仍然要求一次性输出解析器主体；coder 两次结构化输出失败后选择 `needMoreInfo`。`OUTPUT_TOO_LARGE` 没有触发，因为模型根本没交出一个完整的 `CodeResult`。

**含义**：大文件生成需要“更小的首块 + 明确的骨架模板”，仅靠 `append` 不够；这属于下一轮设计，不擅自改。

## 案例 7（对照实验）：换 v4-pro 后变成步数超预算

**Run**：`runs/20261129-140009-254789`（coder=v4-pro，maxReplans=2）
**终止原因**：`BUDGET_EXHAUSTED`，`attempts=1`、`replans=1`

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | 6 步，step-1 仍是单 feature 写整份解析器 |
| 5 | `plan_proposed`（重规划） | 9 步，超过 `maxSteps=8` |
| 6 | `run_finished` | `reason=BUDGET_EXHAUSTED` |

**结论**：模型档位不是瓶颈；skeleton+append 的拆法会让步数超过默认预算。按约定不继续加机制，下一步只做“调大 maxSteps”的实验，仍失败就如实记录边界。

## 案例 8（终局）：拆出了 skeleton，仍然产不完

**Run**：`runs/20261129-140611-5d4ad7`（`maxSteps=12`、`maxReplans=2`、`--allow-unisolated`）
**终止原因**：`INFO_INSUFFICIENT`，`attempts=1`、`replans=2`

| seq | 事件 | 关键数据 |
| --- | --- | --- |
| 2 | `plan_proposed` | **9 步**：3 bootstrap + 3 feature（同一文件拆 3 段）+ 2 generate + verify |
| 10 | `verdict` | bootstrap pass，`redGreen=10` |
| 14 | `verdict` | step-2 feature pass |
| 24 | `run_finished` | `reason=INFO_INSUFFICIENT` |

**结论**：拆分提示词有效（首计划就拆出 3 段），但模型仍无法完成后续 `append` 段落。按约定停止加机制，判定为“**单文件 >80 行生成，当前模型 + 协议做不到**”。

这一条就是边界本身，不再用新机制去绕。

## 结论

- 三次失败都不是“模型乱来”，而是**授权边界**与**测试只读**碰撞；守卫与错误码分类按设计生效。
- 两个真实失败暴露的是 planner 提示词问题，修复只改提示词，**没有放宽任何校验**。
- 已知风险：提示词约束是概率性的，模型仍可能再次把测试文件放进 `files`；兜底是 `TOOL_DENIED` + 重规划，不会静默改测试。

## 最终结论（更新，2026-11-29）

早期结论“主要是提示词问题”已过时。按 run 证据重新收敛：

| 层 | 暴露它的 run | 结论 |
| :--- | :--- | :--- |
| 任务类型缺失 | `20261129-130211-0d4a2e` | 需要 `generate` |
| 执行权限/断网 | `20261129-132713-183fd4` | fail-closed + 人工降级 |
| 输出上限 | `20261129-133319-8a6aa6` | 需要 append / 分步 |
| 协议清进度 | `20261129-161251-9d6f30` | 中间步跑全量 + 重规划 reset 回起点，成功步被丢弃 |
| 环境别名 | `20261129-164633-a4c388` | `python` 不存在，只有 `python3` |

中间四条都已修（`c82fd74`、`ec79948`、`a9e9df7`、`ac8be26`）。T3 尚未在修完后重跑，因此**不宣称通过**。

## 案例 9（T2 反馈接通后）：前两步通过，第三步仍 needMoreInfo

**Run**：`runs/20261129-184557-0f7809`（T2 关注通知节流，第三次真实跑）
**结果**：`INFO_INSUFFICIENT`，`attempts=1`、`replans=2`，10 次模型调用、46,981 tokens

| seq | 事件 | 说明 |
| --- | --- | --- |
| 7 | `verdict` | bootstrap pass，`redGreen=1`（测试在基线为红，规则生效） |
| 10 | `verdict` | step-2 pass（`skippedAcceptance`，中间步不再跑全量） |
| 12 / 15 | `replan` | 连续两次 `INFO_INSUFFICIENT` |
| 18 | `run_finished` | `reason=INFO_INSUFFICIENT` |

**进步**：replace 解析、中间步跳过全量、红-绿都生效，前两步能通过。

**残留缺口**：`needMoreInfo` 正文仍未写入 `retry`/`replan` 事件（只进了内部状态），所以这次仍无法回答“它到底缺什么”。按约定不再加机制，记录为真实边界。

## 案例 10（T2 最接近成功的一次）：测试断言正确，实现没接上

**Run**：`runs/20261129-195623-a8d3fd`
**结果**：`COMPILE_ERROR`（实际是测试失败，Maven 失败行未被解析）、`attempts=3`、61,617 tokens

真实输出（已从 `test_run.output` 取出）：

```
[ERROR] FollowNotificationThrottleIntegrationTest.repeatedFollowWithinTenMinutesDoesNotNotifyAgain:80
        10 分钟内取关后再关注不应重复通知 ==> expected: <1> but was: <2>
```

**结论**：agent 自己写的测试是正确的，失败原因是节流没有接到实际调用链（新建了 service，但 `FollowService` 仍走原通知路径）。它拿到了断言消息，但 3 次都没改到调用点。

**两个自身缺陷**：
1. Maven 失败行没解析 → 归成 `COMPILE_ERROR`、`failures=[]`（已修，`9e92f63`）；
2. 自检只跑 `compile`，语义失败要等 90 秒全量测试才发现，3 次 attempts 不够迭代。

## 案例 11（T2 终局）：bootstrap 写坏了测试，feature 又不能改

**Run**：`runs/20261129-202639-bc298d`
**结果**：`COMPILE_ERROR`，`attempts=3`，全部卡在同一处

```
FollowNotificationThrottleTest.java:[57,45] cannot find symbol
  symbol: class Command
  location: class RegisterUser
```

**根因链**：
1. bootstrap 新建的测试引用了不存在的 `RegisterUser.Command`，测试本身编译不过；
2. 红-绿校验把“编译失败”当成“测试是红的”，于是 bootstrap 被判通过；
3. 进入 feature 后测试文件只读，**无法修这个测试**；
4. 每次全量 `mvn test` 都在测试编译阶段失败，3 次 attempts 全是同一个错；
5. 自检用的是 `mvn compile`，不编译测试，所以自检一直绿的，掩盖了问题。

**结论**：这不是模型能力问题，是协议漏洞——bootstrap 允许“写坏测试并通过”，随后又不给修。修复方向：
- bootstrap 的 verify 若出现编译错误（`COMPILATION ERROR` / `cannot find symbol`），判 `INVALID_TEST`，不能算红；
- bootstrap 允许修改**本次 run 新建**的测试（tracking.created）；
- 自检用 `test-compile`，覆盖测试代码。

## 案例 12（T2 修复后）：bootstrap 可修了，但 coder 输出连续不合 schema

**Run**：`runs/20261129-203602-5c1f33`
**结果**：`SCHEMA_VIOLATION`，`attempts=3`、`replans=1`、65,543 tokens

计划 3 步，窗口固定 10 分钟；第一次重规划的原因是测试用 H2 `DATEADD` 模拟时间、实现打算用内存时间戳，二者不一致。之后 coder 连续 3 次输出不合法（没有产出可应用的 edits），终止。

**含义**：协议自锁（授权、bootstrap 坏测试、测试只读）已修；当前失败回到“模型输出稳定性”——同一任务的结构化输出连续失败。这属于能力边界，不再加机制。

## creator-dm held-out 诊断（2026-11-30）

`creator-dm` 是未参与 T2 调参的真实新功能任务。连续 5 次真实 run 都没有 pass，但每次失败都暴露并修掉了一个通用缺口；成本合计约 16.87 元。

| # | run | 结果 | 直接原因 | 对应修复 |
| --- | --- | --- | --- | --- |
| 1 | `runs/20261130-104333-afdb31` | `SCHEMA_VIOLATION` | bootstrap 新测试包 `com/creator/message`、feature 新源码/迁移被 plan_guard 拒绝 | D40：允许已有包下的新源码/新测试包 |
| 2 | `runs/20261130-105728-ad4f74` | `BUDGET_EXHAUSTED` | planner 产出 9 步，超过 `maxSteps=8` | D41：超步数先免费 compaction |
| 3 | `runs/20261130-110412-8c65bb` | `BUDGET_EXHAUSTED` | 62 次模型调用撞到 `maxModelCalls=60`；bootstrap 测试引用尚不存在的新类 | D42：`maxModelCalls=120` + skeleton-first |
| 4 | `runs/20261130-111433-dc4b01` | `INFO_INSUFFICIENT` | 新表外键导致其他测试 `DELETE FROM user_account` 失败；coder 想改 run 新建的 migration，但 authorize 只认初始 inventory | D43：authorize 允许 `tracking.created` |
| 5 | `runs/20261130-113213-693ad4` | `BUDGET_EXHAUSTED` | 实际耗时 615 秒，超过 `timeoutMs=600000`；step-1 已 pass，step-2 未开始 | 未修：任务级 timeout / tool loop 成本 |

第 5 次的关键数字：

- `tool_call=155`、`edit_applied=20`、`usage.calls=87`
- `inputTokens=1178944`、`costCNY=4.0644`
- start `03:32:13Z`，finish `03:42:28Z`，elapsed `615381ms`

**结论**：agent 已经能自己建迁移、domain、mapper、repository、service、测试，并让 step-1 pass；最后不是语义失败，而是 10 分钟总超时和 tool loop 读取成本。下一步应先做跨 step read cache、重复读抑制、任务级 timeout，再考虑复跑；不要直接继续烧 run。

T2 同日的通过记录：`runs/20261130-101038-98547f`，`attempts=1`、`replans=0`、`costCNY=2.2713`。

### creator-dm 第 6 次：pass（2026-11-30）

在 D40–D45 + `PCT_TIMEOUT_MS=1200000` 后复跑：

- run `runs/20261130-125536-59f325`
- `verdict=pass`、`attempts=1`、`replans=0`、`costCNY=1.6387`
- 耗时约 12.9 分钟
- `tool_call=173`、`edit_applied=17`、`self_check=16`
- 自己新建 migration、domain、repository、service、controller、集成测试，并修改 `AccountQueryService`
- bootstrap 红-绿通过，最终 verify 与隐藏断言通过

对比第 5 次：成本从 4.0644 降到 1.6387，说明跨 step read cache + 每轮 8 个不同文件读取预算有效；20 分钟 timeout 让 step-2 之后能继续执行。  
这证明 agent 能完成 creator-dm 这一类新功能任务，但仍不能外推到 T3。

## T3 held-out 诊断：wzry-16-heroes-contract（2026-11-30）

任务：`evals/heldout-wzry-contract.json`，16 个 GBK 详情页补技能/出装/铭文，更新 `docs.jsonl` 并重建 chunks。baseline `23 passed`，隐藏测试在基线上红。前 7 次真实 run 均未通过 held-out，第 8 次 pass；成本合计约 **49.10 元**。

| # | run | 结果 | 直接原因 | 对应修复 |
| --- | --- | --- | --- | --- |
| 1 | `runs/20261130-143534-609ba7` | `SCRIPT_FAILED` | `gitStatus` 先 trim 再剥状态前缀，已跟踪文件变成 `"M path"`，generate 对修改文件永远 `output_denied`；planner 也拿不到详情 | D51（回传详情）+ D56（修 `gitStatus`） |
| 2 | `runs/20261130-144831-9bf827` | `BUDGET_EXHAUSTED` | step-2 反复 grep 未落盘，fallback 提交 >8000 字符整文件编辑；replan 不知道原因，重复同一 6 步计划 | D52：单次编辑限流 + OUTPUT_TOO_LARGE 回传 + grep 去重 |
| 3 | `runs/20261130-150038-2ab657` | `SCHEMA_VIOLATION` | coder 只读调查阶段抛错，异常被吞且没有事件，step-1 空转两次 | D53：调查阶段可选 + 非 ToolError 带 message |
| 4 | `runs/20261130-150751-8b4391` | `BUDGET_EXHAUSTED` | 跑到 step-2 结束，成本 11.87 元超过 10 元上限；3.15M flash 输入 token | D54：工具历史裁剪 + 调查/tool loop 预算压缩 |
| 5 | `runs/20261130-151506-d9cbef` | `PATCH_CONFLICT` | step-2 读了 28 次耗尽工具预算；fallback 对已存在的 `scripts/clean_docs.py` 用 `append` | D55：append 只限本 run 新建文件 + 只读预算 12 + 失败 edit 去重 |
| 6 | `runs/20261130-153629-d98431` | `SCRIPT_FAILED` | step-1/2 pass；generate 写已跟踪的 `docs.jsonl`，再被 `gitStatus` 前缀 bug 判成越界 | D56：按 porcelain 固定两列剥状态前缀 |
| 7 | `runs/20261130-154728-ba314c` | agent pass / hidden fail | agent run 已 pass；parser 用 `「」` 找技能名，实际技能在 `.skill-name/.skill-desc`，15/16 英雄技能 0 条；没有 bootstrap 测试覆盖新契约 | D59：把 selector 写进可见契约 |
| 8 | `runs/20261130-155243-fd14f0` | **pass** | 按契约解析 16 页，写 65 条技能、1280 docs、chunks 重建；隐藏测试 24 项全过 | 无（验证通过） |

关键数字：

| run | 耗时 | costCNY | attempts | replans | 备注 |
| --- | ---: | ---: | ---: | ---: | --- |
| 143534 | 8.48 min | 5.5665 | 2 | 1 | 手动运行 work 副本脚本 + 隐藏测试通过 |
| 144831 | 8.31 min | 11.5035 | 0 | 1 | step-2 `OUTPUT_TOO_LARGE` |
| 150038 | 2.60 min | 5.2453 | 2 | 0 | 没有 tool_call，调查阶段抛错 |
| 150751 | 4.16 min | 11.8678 | 0 | 0 | step-1/2 pass；85 次模型调用 |
| 151506 | 3.84 min | 5.1629 | 2 | 0 | 87 次 tool_call，只有 1 次 edit |
| 153629 | 4.48 min | 5.0887 | 2 | 1 | step-1/2 pass；generate 被 `gitStatus` 前缀 bug 拦住 |
| 154728 | 2.23 min | 2.8930 | 1 | 0 | agent run pass；hidden 断言失败（技能解析错误） |
| 155243 | 3.07 min | 1.7676 | 1 | 0 | **pass**；65 条技能、1280 docs、隐藏 24 项全过 |

正向证据：`runs/20261130-153629-d98431/work` 是第 6 次的 work 副本，step-1/2 已 pass。手动执行：

```bash
cd runs/20261130-153629-d98431/work
/home/ubuntu/wzry-rag/.venv/bin/python scripts/parse_pages.py   # docs.jsonl 1167 -> 1280
/home/ubuntu/wzry-rag/.venv/bin/python ingest/chunkers.py        # 三个 chunks 重建
cp evals/wzry/test_new_heroes.py tests/test_new_heroes.py
/home/ubuntu/wzry-rag/.venv/bin/python -m pytest -q -p no:cacheprovider
```

结果：脚本对 16/16 英雄输出 `skills=4/5`、`equips=2`、`mingwen=3`，pytest 输出 `........................` 全过。也就是说，**第 6 次的实现本身已经正确**，只差 generate 能真正落盘。

**第 7 次（D56 后）**：harness 侧全通，`verdict=pass`、`attempts=1`、`replans=0`、`costCNY=2.8930`、2.23 分钟；generate 写已跟踪的 docs/chunks 都成功。但隐藏测试失败：

```
王维: 技能文档 0 条（要求 >=3）
...
影: 技能描述过短（2 条 >=30 字）
```

它的 `parse_hero_pages.py` 用 `「([^」]{1,20})」` 在清洗后的文本里找技能名，而页面技能实际在 `.skill-name/.skill-desc` 元素里；16 个英雄里 15 个技能解析为 0。step-2 的 self-check 跑的是现有 23 条测试，全部通过，没有任何检查覆盖新技能契约。

**第 8 次（D59 后）**：把已确认的 selector/文档形状写进可见契约，再跑：

```
[eval] wzry-16-heroes-contract: pass (run 20261130-155243-fd14f0)
```

- `attempts=1`、`replans=0`、`costCNY=1.7676`、3.07 分钟
- `tool_call=42`、`edit_applied=3`
- 脚本写入 65 条技能，docs 1280 条；chunks semantic 1280、heading 474、fixed 180
- 带隐藏测试的 pytest 24 项全过

**结论**：T3 通过 held-out 判据。失败链的价值在于：前 7 次分别暴露并修掉了 generate 落盘、失败回传、只读调查、工具循环成本、append 语义、可见契约缺口；第 8 次没有新增代码修复，只补了契约。T3 的通过仍依赖已确认的 16 页结构和 selector 契约，不能外推到任意模糊任务。

## Defect held-out：coinwise 账户余额差额（2026-11-30）

任务：编辑关联账户的交易金额后，账户余额不对。基线 `45 passed`，隐藏测试 2 条失败。

| # | run | 结果 | 成本 | 说明 |
| --- | --- | --- | ---: | --- |
| 1 | `runs/20261130-180959-8841af` | pass / hidden pass | 0.4033 | bootstrap 写到 `tests/unit`，verify 只跑 `tests/integration`；baseline-red 是 pytest exit 4，被误当红 |
| 2 | `runs/20261130-181912-e2f169` | pass | 0.3777 | bootstrap 在 `tests/integration`，3 条新测试先失败；修复后 48 passed，最终 50 passed |

第一次暴露的通用缺口：**“测试没被验收命令收集”会被当成红**。D68 增加 `addedTestObserved` 和 pytest exit 4 判定，planner 也要求把 bootstrap 写到 verify 会收集的目录。

第二次的真实修复：同一账户按新旧金额差额调整；换账户分别反冲/计入；未关联账户不动。  
这说明 B0 在缺陷类任务上能触发 bootstrap，但测试收集范围仍需要运行时兜底。

## Medium held-out：coinwise 月报刷新（2026-11-30）

任务：生成月报后新增/修改/删除交易，再次查看仍是旧数字。基线 `45 passed`，隐藏测试 2 条失败。

| # | run | 结果 | 成本 | 说明 |
| --- | --- | --- | ---: | --- |
| 1 | `runs/20261130-182842-89d814` | `COMPILE_ERROR` | 0.8412 | bootstrap 固定账号与现有测试邮箱冲突；setup 错误被当红 |
| 2 | `runs/20261130-184929-5e0100` | pass | 0.5276 | bootstrap 阶段改了 `services/report.py`，违反 stage 约束 |
| 3 | `runs/20261130-185730-41a6a9` | agent pass / hidden fail | 0.2786 | 隐藏测试把 `"0"`/`"0.00"` 字符串比较，测试本身过严 |
| 4 | `runs/20261130-190512-c3c6c9` | pass | 0.2359 | 唯一账号、bootstrap 只写测试、修复后 51 passed |

暴露的通用缺口：

- bootstrap 测试复用固定账号 → 全量验收 UNIQUE/setup 冲突（D70）
- bootstrap 阶段自动扩权可改生产源码 → 违反“只补测试”（D71）
- 隐藏测试自身要比较数值而不是序列化字符串

最终修复：`ReportService.get_or_generate_report` 不再直接返回旧报告，重新聚合并更新；已删除交易由 `is_deleted=False` 过滤。

## Cross-module held-out：coinwise CSV 导入一致性（2026-11-30）

任务：CSV 导入后账户余额/月报不更新；同一文件重复导入会重复记账。基线 `45 passed`，隐藏测试 2 条失败。

| # | run | 结果 | 成本 | 说明 |
| --- | --- | --- | ---: | --- |
| 1 | `runs/20261130-191828-49b57f` | `COMPILE_ERROR` | 1.1529 | self-check observation 只截 tail，warning 挤掉 FAILED |
| 2 | `runs/20261130-194003-d9e8e8` | `BUDGET_EXHAUSTED` | 1.3879 | 139/120 调用；只读预算 + PATCH_CONFLICT；INFO_INSUFFICIENT replan |
| 3 | `runs/20261130-195842-2ac1e9` | `COMPILE_ERROR` | 1.1489 | 123 调用；失败已可见，但 2 attempts 内未修复 |

第 1 次后修了 D73（失败用例优先）；第 2 次后修了 D74（PATCH_CONFLICT 回传文件内容），仍未通过。

**结论**：这是当前能力边界：defect/medium/stranger data 能过，跨模块（导入→账户→月报→幂等）在 5 步/2 attempts/120 调用内不能收敛。下一步应做 RepoNotes/自适应探索或计划 DAG，不应继续靠重跑。

### Cross-module 第 4 次：RepoNotes 后仍失败

- run `20261130-202217-b94db9`：`COMPILE_ERROR`，125 calls、14.56 分钟、cost 1.2085。
- read_file 79→62，grep 14→20；重复读下降，但调用数和结果没改善。
- 结论：失败主因不是“记忆不够”，而是跨模块实现/重试预算/模型能力；不要继续只加笔记。

### 修正：前 4 次跨模块 run 无效，第一次有效 run pass

实际导入路由是 `POST /api/v1/import-export/import`；hidden 和 agent 的 bootstrap 都用了不存在的 `/api/v1/import...`，前 4 次 run 基本在追 404，**不能算能力失败**。

修正 hidden 路由（D78）并抽取 pytest FAILURES 段（D79）后，第一次有效 run：

```
run 20261130-205128-5ed335
pass
attempts=1（step-2 有 1 次 retry）
cost 0.9183
13.43 分钟
50 passed（45 原有 + 3 新增 + 2 hidden）
```

实际只改 `api/v1/import_export.py` + `repositories/transaction.py` + 新测试，**不是 ≥9 文件**；真正的 9 文件跨模块仍未验证。关键修复是路由和 self-check 可观测性，不是模型/重试预算。

## 真正的跨模块 held-out：coinwise transfer（2026-11-30）

任务：转账 + 两条流水 + 余额 + idempotency_key + 审计 API + transfers 迁移。

- run `20261130-211857-3001c0`：`COMPILE_ERROR`，133 calls、17.5 分钟、cost 1.2870。
- 计划 6 步，实际 5 个生产文件；没有达到 ≥9 文件。
- 失败阶段：step-5 API 端点整合；重复路由、`AuditLogPage` 未定义、401/400 断言持续失败。
- model/schema/migration/service 已建立，但 API/审计/幂等整合在 2 attempts 内没有收敛。
- 结论：真实跨模块能力边界；不是 hidden 路由/收集问题。9 文件目标仍未达成。

## Pro coder transfer：时间预算耗尽（2026-11-30）

- run `20261130-213842-9c986b`：`BUDGET_EXHAUSTED`，message `耗时 1351s/1200s；停在 step-5`。
- 97 calls、22.5 分钟、cost 3.7931；step-1..4 已提交，step-5 audit API 未完成。
- 计划包含 model/schema/migration/repository/service/transfer API/audit API/main，真正 9 文件级。
- 结论：不是能力失败，是长任务时间预算不足；这是 resume 的首个有效触发案例。

## Pro 30 分钟 transfer：step-6 结构化输出失败（2026-11-30）

- run `20261130-221045-09cb2a`：`SCHEMA_VIOLATION`，108 calls、20.8 分钟、cost 3.6900。
- step-1..5 已提交，step-6 API 路由；错误是连续 3 次 `replace` 缺 `oldText`，不是时间或 hidden。
- 计划 8 步、8 个生产文件 + 测试，首次真正达到 9 文件级。
- 结论：5/8 步完成，重跑浪费大；resume 触发条件成立。

## Pro transfer 第二轮：模型调用上限（2026-11-30）

- run `20261130-223642-b8364a`：`BUDGET_EXHAUSTED`，`模型调用 120/120`。
- 120 calls、20.4 分钟、cost 4.3550；step-1..6 已提交，step-7 API 逻辑失败。
- 失败不是时间/格式，是 maxModelCalls；下一步单变量提高到 180。

## Pro transfer 第三轮：402 Insufficient Balance（2026-11-30）

- run `20261130-225828-69d87b`：`SCHEMA_VIOLATION`，message `402 Insufficient Balance`。
- 56 calls、13.4 分钟、cost 2.1258；step-1..5 已提交，step-6 API 因余额不足未执行。
- 不是能力失败；需充值后重跑。402 被归成 SCHEMA_VIOLATION 是现有基础设施错误分类缺口。

## Pro transfer 第三轮：step-7 append 到已有文件（2026-11-30）

- run `20261130-234520-4aa86f`：COMPILE_ERROR，132 calls、31.7 分钟、cost 5.9853。
- step-1..6 pass；step-7 对已有 `api/v1/__init__.py` 用 append，PATCH_CONFLICT；重试后 6 条测试仍失败。
- 不是时间/调用上限；是 append 语义/模型行为。task 仍未通过。

## 结果更新：transfer 已在 2026-12-01 通过

- run `20261201-083510-9b1ab6`：pass，8/8 步、113 calls、15.8 分钟、cost 4.5165，隐藏断言 55 passed。
- 之前 6 次失败不是白跑：它们分别暴露并修掉了 hidden 路由推导、self-check 断言段、空 oldText、maxSteps 计 retry、append 语义、402 误分类。
- 本次仍未达到判据字面的“跨模块 ≥9 文件”（实际 8 文件：7 生产 + 1 测试），见 03-eval §3.22 的说明。

## 5 任务评分卡首次复跑：1/4（2026-12-01）

- 命令：`evals/scorecard-5-fast.json`（defect / medium / 跨层 / humanize），flash coder。
- 结果：1/4，合计 5.4524 元；只有 humanize pass。
- `20261201-093400-7b025c`（medium）：计划的 `verify` 是 token 数组 `[env, JWT_SECRET=..., -m, pytest, ...]`，runtime 只取 `env` 自检 → 用恒真命令冒充验收。属于计划协议歧义/harness 漏洞（D100）。
- `20261201-091754-d4a96d`（defect）、`20261201-093655-3212bd`（跨层）：coder 自写 bootstrap 测试过度约束，反复编辑同一文件 24 次仍未收敛，`COMPILE_ERROR`。属于测试设计能力边界，不是测试文件篡改。
- 两个 run 的失败都在 feature 步；bootstrap 步均通过，说明红-绿机制本身正常。
- 修复：plan guard 拒绝 token 化 verify；planner 要求 bootstrap 只断言任务明确行为（D100）。

## 评分卡失败的根因复盘：错 bootstrap 测试被冻结（2026-12-01）

用历史成功 run 的正确修复回放到失败副本，再跑 agent 自己的 bootstrap 测试：

- defect `20261201-091754-d4a96d`：正确修复后 3 passed / 1 failed。失败的是 `test_update_switch_account_moves_amount`——agent 自己加的「切换账户」场景，隐藏测试并不要求。
- 跨层 `20261201-093655-3212bd`：正确修复后仍 2 failed，余额 600 vs 400。agent 用 `type` 列 + 正数金额写 CSV；真实 `parse_csv` 只认 `date,amount,remark` 的带符号金额（支出为负）。这是自创输入格式。
- medium `20261201-093400-7b025c`：正确修复后 agent 测试 1 passed；唯一问题是计划把 `verify` 拆成 token 数组，自检只跑了 `env`。

结构性教训：bootstrap 测试通过红-绿后会被冻结（H1），写错就无法修正；隐藏测试才是最终判据。修复方向是让 bootstrap 测试更贴近任务（公共入口、现有格式、只断言明确行为），以及考虑允许一次受控的重新 bootstrap（判据变更，待确认）。

## 跨层第二次 resume：authorize 生效但实现未收敛（2026-12-01）

- 同一 run `20261201-105108-5c405d` 再续一次：累计 4.6080 元、320 calls（本次 +1.3671）。
- coder 接受 D103 提示，authorize 了 `services/import_export.py`、`repositories/transaction.py`、`services/transaction.py`。
- 但后续 32 次编辑全部落在 `api/v1/import_export.py`，repository 始终没改；最后 3 个 bootstrap 测试全部失败。
- 说明“允许改前一步文件”不等于“能定位前一步的错误”。跨层 dedup 在当前 flash + 6 步计划下记为能力边界，停止重跑。

## 跨层 fresh run 通过（2026-12-01）

- run `20261201-115651-7b9a98`：pass，47 calls、5.8 分钟、0.5459 元；0 retry。
- 前几次失败的关键根因是去重查询拿“重新加密后的密文”和库里的密文比较；项目加密是随机 IV，永远不相等。
- 加入通用规则后，agent 实现为 `find_by_import_fingerprint`：稳定字段缩小 + 解密后比较明文，fresh run 一次通过。
- 结论更新：跨层 dedup 不是能力边界；之前判为边界的两次 resume 是旧 prompt / 旧实现的产物。

## transfer 当前 commit：session.query 导致 500（2026-12-01）

- run `20261201-120627-404036`：fresh 6/8 步、5.8681 元；resume 后仍失败，累计 10.3923 元、242 calls。
- 真实错误：`repositories/transfer.py` 用 `session.query`，项目是 async SQLAlchemy → `'AsyncSession' object has no attribute 'query'` → 500。
- coder authorize 了 repository，但 13 次编辑全部落在 `services/transfer.py`；和跨层问题同一模式：敢改前一步文件，但定位不到。
- 历史正确修复能让隐藏测试通过，但 agent 自己的 bootstrap 测试断言 201（实现/历史修复返回 200）；测试略严，不是主要阻塞。
- 修复方向：异常行进 observation、500 按 traceback 定位、async SQLAlchemy 用 select/execute。

## transfer 一次 run：reviewer 生效，debugger 被预算挡住（2026-12-01）

- run `20261201-150912-34062b`：4/6 步、6.1707 元（cap 5）；只跑一次。
- 契约账本生效；test_review 指出 bootstrap 的两个过度约束（201、固定用户名），coder 修正了用户名但保留 201。
- debugger 在 step-5 触发，但诊断调用把预算从临界推到 6.17，直接超支；没有产生 suspectFiles。
- 教训：辅助模型调用必须先检查剩余预算；已加 80% 预算门。

## transfer 最后一次：7/8 步，预算耗尽（2026-12-01）

- run `20261201-153019-17951c`：7/8 步、9 文件、399 行、10.22 元（cap 10）。
- step-8 audit_logs API 首次 COMPILE_ERROR；重试前预算已到 10.22，debugger 被 80% 门跳过，随后终止。
- 这是当前 commit 的最好结果；不是“不会做”，是预算不足完成最后一步。
- 未 resume，按约定停止。

## 结果更新：transfer 通过（2026-12-01）

- run `20261201-153019-17951c`：fresh 7/8（10.22）+ resume step-8（3.35）→ 8/8、隐藏断言通过。
- 9 文件、422 行；总 13.567 元、167 calls、34 分钟。
- 关键：checkpoint/resume 保住了前 7 步；step-8 一次改对。
- 这不是“轻松通过”：需要 resume、成本 13.57；fast 4 项仍未在同一 commit 复跑。

## fast suite 3/4：reviewer 误报导致 medium 超调用（2026-12-01）

- run `20261201-161852-88969d`：120/120 calls、2.1967 元、13.9 分钟。
- reviewer 对 bootstrap 测试报 3 条 issues：状态码 201/200、字段名 total_income/total_expense、PUT 部分更新。
- 这些是项目现有 API/测试惯例，不是额外行为；强制重写 bootstrap 后 feature 步反复 COMPILE_ERROR，撞调用上限。
- 修复：reviewer 只报行为/场景层面的过度约束；实现惯例不报；不确定不报。

## fast suite 3/4：编译错误被 warnings 挤出输出（2026-12-01）

- run `20261201-174517-666507`：129 calls、2.1098 元、COMPILE_ERROR。
- 自检 `failures` 为空，`output` 尾部全是 pytest warnings；真正的 import/collection 错误在头部，被 `tail(2000)` 截掉。
- coder 与 debugger 都只能看到警告，无法定位；连续两次 attempt 失败。
- 修复：输出改为头尾各保留 1500；增加 ERRORS 段解析。

## 跨层隐藏断言失败：重复导入未去重（2026-12-01）

- run `20261201-184052-e8e8a0`：agent 自测 pass，hidden fail；`test_repeated_import_is_idempotent` 断言 total=2，实际 4。
- agent 的 bootstrap 测试没有覆盖“重复导入同一文件不重复记账”；它测了单次导入余额/月报。
- test_review 只查过度约束，不查需求覆盖；这是当前审查的盲区。

## 结果更新：跨层 hidden fail 已修（2026-12-01）

- 上次 `20261201-184052-e8e8a0`：agent 自测 pass，hidden `test_repeated_import_is_idempotent` 失败（total 4 vs 2）。
- reviewer 增加 `missingCoverage` 检查后，本次 `20261201-191451-db8f60` 补上了“重复导入不重复记账”的 bootstrap 断言，隐藏通过。
- fast suite 4/4（2.1393 元）。
