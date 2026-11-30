# 评测：命令与预期

> 只收录**实际跑通**的命令与结果；跑不通的不写。数据截止 2026-11-30。

## 0. 范围

| 编号 | 来源 | 状态 |
| :--- | :--- | :--- |
| T1 | creator：竖屏浏览缺评论入口 | 基线不可自动化（前端无测试，`npm run build` 只证明能编译） |
| T2 | creator：关注通知节流 | **已接入并跑通**（见 3.5） |
| T3 | wzry-rag：16 个未收录新英雄补技能知识 | **已接入并跑通**（见 3.8） |
| T4 | 玩具：off-by-one（clamp 边界） | **已接入并跑通** |
| T5 | 玩具：同步改异步（loadConfig） | **已接入并跑通** |

T1–T3 的仓库在 `/home/ubuntu/creator`、`/home/ubuntu/wzry-rag`。T2 已接入并跑通（见 3.5）；T1 仍不可自动化，T3 已接入并跑通（见 3.8）。

## 1. 自测

```bash
PATH="$HOME/.local/node/24/bin:$PATH" npm test
```

预期：`tests 221`、`pass 221`、`fail 0`。

```bash
PATH="$HOME/.local/node/24/bin:$PATH" npx tsc --noEmit
```

预期：退出码 0、无输出。

## 2. 评测集

```bash
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
PATH="$HOME/.local/node/24/bin:$PATH" node src/cli.ts eval
```

预期（分任务实测，2026-11-29 / 2026-11-30）：

| 任务 | 结果 | run |
| :--- | :--- | :--- |
| off-by-one | pass | `runs/20261129-120354-96dde5` |
| async-config | pass | `runs/20261129-120459-2e15ab` |
| creator-follow-throttle | pass | `runs/20261130-101038-98547f` |
| creator-dm | pass | `runs/20261130-125536-59f325` |
| wzry-16-heroes-contract | pass | `runs/20261130-155243-fd14f0` |
| coinwise-account-balance-update | pass | `runs/20261130-181912-e2f169` |
| coinwise-report-freshness | pass | `runs/20261130-190512-c3c6c9` |
| coinwise-import-consistency | pass | `runs/20261130-205128-5ed335` |
| coinwise-transfer-integrity | fail | `runs/20261130-211857-3001c0` |

按任务实测成功率 8/9；T3 的最终通过记录见 3.8。

按难度分层：

| 层级 | 结果 |
| :--- | :--- |
| 简单（T4/T5） | 2/2 |
| 中等（creator-follow-throttle / creator-dm / coinwise-defect / coinwise-medium） | 4/4 |
| 不可自动化（T1） | 未纳入（前端无测试，判据不成立） |
| 困难（T3 / 跨层 / 跨模块） | 2/3（跨模块 transfer fail，见 3.16） |

评测输出已按 `difficulty` 字段分层统计，不再只给总数。

### T4 off-by-one

- 任务描述：`clamp(10, 0, 10)` 返回 9，应为 10；`clamp(11, 0, 10)` 也应为 10。
- fixture：`fixtures/off-by-one`（可见测试绿）
- 隐藏断言：`evals/off-by-one/clamp.hidden.test.ts`
- 验收：`npm test`
- 预期：agent 改 `src/clamp.ts`，隐藏断言通过。

### T5 async-config

- 任务描述：`loadConfig` 改成异步（返回 Promise），调用方 `await`。
- fixture：`fixtures/async-config`（可见测试已用 `await`，基线绿）
- 隐藏断言：`evals/async-config/config.hidden.test.ts`
- 验收：`npm test`
- 预期：`loadConfig` 返回 Promise，隐藏断言通过。

## 3. 判定口径

- 每个任务先跑基线，**基线不绿直接判失败**（不出结论）。
- agent run 未 pass → 任务失败（记录 `runId` 与 `terminatedReason`）。
- agent run pass 后，把隐藏断言复制进工作副本再跑验收命令；通过才算成功。
- 逐任务结果见 `runs/*/run.jsonl`，可用 `node src/cli.ts replay <runId>` 回放。

## 3.1 T1–T3 基线实测（2026-11-29）

| 任务 | 命令 | 结果 |
| :--- | :--- | :--- |
| T2 | `cd backend && mvn -q -s maven-settings.xml test`（在 `/tmp` 副本里跑） | 退出码 0，约 70s，Spring Boot 3.5 + H2 |
| T3 | `cd ~/wzry-rag && .venv/bin/python -m pytest -q -p no:cacheprovider` | 退出码 0，23 项通过，pytest 9.1.1 |
| T1 | 无测试；前端 `npm run build` 需先 `npm ci`，且构建通过不代表 UI 行为正确 | 不纳入自动评测 |

T3 已具备可判定条件（见 3.2），首跑失败（见 3.3）；T2 仍**不能**接入自动评测：仓库现有测试不覆盖“新增关注用户”“新增最新数据”，没有隐藏断言就无法区分“真的做了”和“什么都没做”（01-criteria 的防自证要求）。

### 3.2 T3 的判定方式

> 先执行 `node scripts/fetch-wzry-fixtures.ts` 拉取评测输入（不入库，校验 sha256）。

- 输入：`fixtures/wzry-pages/` 下 16 个详情页（真实抓取，GBK），评测时复制到工作副本 `data/raw/pages/`。
- 任务：新增 `ingest/parse_details.py`，解析技能名+描述写入 `data/processed/docs.jsonl`（`doc_id=hero_<id>_skill_<n>`，`type=技能`），可重复执行；再重建 chunks。
- 隐藏断言：`evals/wzry/test_new_heroes.py`，要求 16 个英雄各有 ≥3 条技能文档、无“暂未收录”占位、doc_id 含英雄 id。
- 基线验证（2026-11-29，副本 `/tmp/opencode/t3`）：

```bash
# 基线：23 项通过，退出码 0
/home/ubuntu/wzry-rag/.venv/bin/python -m pytest -q -p no:cacheprovider

# 隐藏断言在基线上：1 项失败，退出码 1（每个英雄 0 条技能文档）
python -m pytest -q tests/test_new_heroes.py
```

这满足「红-绿」前提：基线绿、隐藏断言红。

### 3.3 T3 最终结果（2026-11-29，maxSteps=12 实验）

```bash
node src/cli.ts eval --task wzry-new-heroes
```

最终跑（`maxSteps=12`、`maxReplans=2`、默认 coder）：

```
[eval] wzry-new-heroes: agent run fail (INFO_INSUFFICIENT)
run: runs/20261129-140611-5d4ad7
```

**关键观察：首次计划确实拆出了 skeleton。** 首个 `plan_proposed` 共 9 步：

- 3 个 bootstrap（测试拆成三步）
- **3 个 feature（`ingest/parse_details.py` 拆成三步）**
- 2 个 generate + 1 个 verify

也就是说，提示词生效了，不是“没拆”。但执行到后续步骤仍然 `INFO_INSUFFICIENT`（`attempts=1`、`replans=2`）。

**结论**：`skeleton + append` 拆分有效，但单文件 >80 行的生成，当前模型 + 协议仍做不到。默认 `maxSteps` **不改**（实验未通过）。

过程：
1. 第一次（`runs/20261129-130211-0d4a2e`）planner 直接排 feature 改 `docs.jsonl`，coder 返回 `needMoreInfo`，暴露“缺少生成型步骤”。
2. 加入 `generate` 后重跑（`runs/20261129-133319-8a6aa6`）：planner 正确排出 `feature(写解析器) → generate → generate → verify`；但 feature 步骤连续两次 `SCHEMA_VIOLATION`（coder 无法在一次结构化输出里写出完整解析器），重规划后返回 `needMoreInfo` 终止。

过程补充：bootstrap 步骤成功（新建 10 条测试并通过红线检验），随后 feature 写 `ingest/parse_details.py` 仍然失败——append 没有改变“第一个 create 块都写不出来”的事实。

**结论**：`generate` 链路已通，append/OUTPUT_TOO_LARGE 已就位；当前瓶颈是 **coder 连首块大文件都产不出来**（不是后续追加）。这属于模型输出能力，不是协议漏洞。当前不写入成功率。

### 3.4 coder 换模型对照（2026-11-29）

同一任务、同一计划规则，把 coder 换成 `deepseek-v4-pro`，并把 `maxReplans` 临时提到 2：

```bash
PCT_MAX_REPLANS=2 node src/cli.ts eval --task wzry-new-heroes \
  --allow-unisolated --model coder=deepseek-v4-pro
```

结果：**fail**，`BUDGET_EXHAUSTED`，run `runs/20261129-140009-254789`。

- 首次计划 6 步（step-1 仍是单个 feature 写整份解析器，未按 skeleton+append 拆）
- 重规划后 9 步，超过 `maxSteps` 默认 8 → 终止

**结论**：换 pro 没有变好，且失败原因从“输出不出来”变成“拆步后步数超预算”。这说明瓶颈不在模型档位，而在 **`maxSteps=8` 与 skeleton+append 的步数不匹配**。按约定不继续加机制；如需验证 A，下一步只能把 `maxSteps` 临时调大重跑（实验配置），仍失败就按 `99` 记为真实边界。

### 3.5 T2 creator-follow-throttle 最终结果（2026-11-30）

```bash
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
PATH="$HOME/.local/node/24/bin:$PATH" node src/cli.ts eval --task creator-follow-throttle
```

结果：

```
[eval] creator-follow-throttle: pass (run 20261130-101038-98547f)
| creator-follow-throttle | pass | 验收通过 | 20261130-101038-98547f |
成功率（总）：1/1
成功率（medium）：1/1
```

run `20261130-101038-98547f`：

- `attempts=1`、`replans=0`、`costCNY=2.2713`
- `tool_call=69`、`edit_applied=8`、`self_check=8`
- 计划：bootstrap 测试 → NotificationRepository/Mapper → NotificationService/FollowService → verify
- coder 在 tool loop 里自己读 `FollowIntegrationTest`、`V17__notifications.sql`、Service/Mapper，自己 `apply_edit`，自己 `run_check`（step-3 直接跑全量 `mvn test` 并通过）
- bootstrap 第一版测试用了 H2 不支持的 `DATE_SUB`，被 setup 失败守卫判 `INVALID_TEST`；第二版重写后通过
- 最终隐藏断言通过

**结论**：T2 真实 run 通过；这证明当前 harness + tool loop 能自己解决 T2 这一类真实任务，但不能外推到 T1/T3 或泛化能力。

### 3.6 creator-dm 最终结果（2026-11-30）

```bash
PCT_TIMEOUT_MS=1200000 \
PCT_MAX_COST_PER_RUN=8 \
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
PATH="$HOME/.local/node/24/bin:$PATH" node src/cli.ts eval --task creator-dm
```

结果：

```
[eval] creator-dm: pass (run 20261130-125536-59f325)
| creator-dm | pass | 验收通过 | 20261130-125536-59f325 |
成功率（总）：1/1
成功率（medium）：1/1
```

run `20261130-125536-59f325`：

- `attempts=1`、`replans=0`、`costCNY=1.6387`
- 总耗时约 12.9 分钟（`PCT_TIMEOUT_MS=1200000`）
- `tool_call=173`、`edit_applied=17`、`self_check=16`
- 计划：7 步，自己新建 migration、domain、repository、service、controller、集成测试，并修改 `AccountQueryService`
- step-1/2/4/5/6 由 coder 自己 apply_edit + run_check；step-3 bootstrap 红-绿通过；step-7 verify 通过
- 隐藏断言通过

**结论**：creator-dm 这个新的 medium 功能任务由 agent 自己完成并通过验收。T2 + creator-dm 说明当前系统能处理“新文件/新表/新服务/测试”的真实任务，但仍不能外推到 T1/T3。

### 3.7 Held-out：coinwise transaction summary（2026-11-30）

独立 held-out，不进入默认 `evals/tasks.json`：

- 任务：`evals/heldout-coinwise.json`
- 隐藏测试：`evals/coinwise/transaction_summary_hidden.py`
- 准备说明：`evals/coinwise/README.md`
- 仓库：`~/coinwise-ai`（Python 3.12 / FastAPI / SQLite integration fixtures）

Baseline：

```bash
cd ~/coinwise-ai/backend
JWT_SECRET=... ENCRYPTION_KEY=... DATA_ENCRYPTION_KEY=... \
.venv/bin/python -m pytest -q tests/integration -k "not dashboard"
```

结果：`45 passed, 2 deselected`。

Agent run（用等价的临时 task 跑通，内容已固化到 `evals/heldout-coinwise.json`）：

```
[eval] coinwise-transaction-summary: pass (run 20261130-140117-735ad7)
```

- `attempts=1`、`replans=1`、`costCNY=1.8841`
- 约 6.7 分钟
- `tool_call=61`、`edit_applied=6`
- coder 自己改 `schemas/transaction.py`、`services/transaction.py`、`api/v1/transactions.py`
- 隐藏测试通过

说明：

- 首次计划有 bootstrap 测试但触发 `OUTPUT_TOO_LARGE`，replan 后没有 bootstrap，最终由隐藏测试验收。
- `bcrypt==4.0.1` 是环境要求；`test_dashboard_api` 是仓库既有失败，本任务 verify 用 `-k "not dashboard"`。
- 这是跨语言/新 API 的 held-out 证据，但仍不能外推到 T3 的大数据/模糊任务。

### 3.8 T3 held-out：wzry 16 heroes（2026-11-30）

任务：`evals/heldout-wzry-contract.json` + `evals/wzry/test_new_heroes.py`。  
输入：16 个 GBK 详情页（`fixtures/wzry-pages` → work 副本 `data/raw/pages`）+ `heroes.json`。  
基线：

```bash
cd ~/wzry-rag && .venv/bin/python -m pytest -q -p no:cacheprovider
```

结果：`23 passed`；隐藏测试在基线上红（16 个英雄技能文档 0 条）。

真实 agent run（8 次；前 7 次未过，第 8 次 pass）：

| run | 结果 | costCNY | 直接原因 |
| --- | --- | ---: | --- |
| `runs/20261130-143534-609ba7` | `SCRIPT_FAILED` | 5.5665 | `gitStatus` 前缀 bug；generate 对修改文件永远越界 |
| `runs/20261130-144831-9bf827` | `BUDGET_EXHAUSTED` | 11.5035 | step-2 `OUTPUT_TOO_LARGE`，replan 无详情 |
| `runs/20261130-150038-2ab657` | `SCHEMA_VIOLATION` | 5.2453 | 只读调查阶段异常被吞 |
| `runs/20261130-150751-8b4391` | `BUDGET_EXHAUSTED` | 11.8678 | 成本超 10 元；3.15M flash 输入 |
| `runs/20261130-151506-d9cbef` | `PATCH_CONFLICT` | 5.1629 | 对已存在文件 `append` |
| `runs/20261130-153629-d98431` | `SCRIPT_FAILED` | 5.0887 | step-1/2 pass；generate 再撞 `gitStatus` 前缀 bug |
| `runs/20261130-154728-ba314c` | agent pass / hidden fail | 2.8930 | parser 用 `「」` 而非 `.skill-name/.skill-desc`；15/16 英雄技能 0 条 |
| `runs/20261130-155243-fd14f0` | **pass** | 1.7676 | 契约补充 selector 后，parse 写 65 条技能、chunks 重建、隐藏断言通过 |

累计约 **49.10 元**。逐次根因与修复见 `99-failure-case.md`；对应决策 D51–D59。

离线核验：`runs/20261130-153629-d98431/work` 是第 6 次 work 副本，step-1/2 已 pass。手动执行其 `scripts/parse_pages.py` + `ingest/chunkers.py`，`docs.jsonl` 1167 → 1280 条，三个 chunks 重建，带隐藏测试的 pytest 输出 `........................` 全过。实现本身正确，失败只在 generate 落盘判定。

第 7 次（D56 后）harness 侧全通：`verdict=pass`、`attempts=1`、`replans=0`、2.23 分钟；generate 写已跟踪文件成功。隐藏测试失败原因是 parser 用 `「」` 找技能名，15/16 英雄技能 0 条。

第 8 次在 D59（把页面 selector 写进可见契约）后通过：

```
[eval] wzry-16-heroes-contract: pass (run 20261130-155243-fd14f0)
```

- `attempts=1`、`replans=0`、`costCNY=1.7676`、3.07 分钟
- `tool_call=42`、`edit_applied=3`
- 计划 6 步：3 个 feature + 2 个 generate + verify
- 脚本输出：更新 16 个英雄，写入 65 条技能，docs 1280 条
- chunks：semantic 1280、heading 474、fixed 180
- 带隐藏测试的 pytest：`........................`（24 项）全过

**结论**：T3 通过 held-out 判据，计入 hard 层成功率 1/1。主要修复链：D56 修 generate 落盘、D51–D55 修失败回传/工具循环/append、D59 补可见 selector 契约。仍不能因此外推到“任意模糊任务”；T3 的通过依赖已确认的页面结构与契约。

### 3.9 Stranger T3：不给 selector 的数据任务（2026-11-30）

任务：`evals/heldout-wzry-stranger.json`。task 文本只描述现象与验收要求，**不写** `.skill-name/.skill-desc` 等 selector；隐藏测试与 3.8 相同。

基线：`23 passed`；隐藏测试在基线上红。

真实 run：

```
[eval] wzry-16-heroes-stranger: pass (run 20261130-161137-aea497)
```

- `attempts=1`、`replans=1`、`costCNY=7.9424`、5.38 分钟
- `tool_call=22`、`edit_applied=5`
- 计划：1 个 feature（写 parser）+ 2 个 generate + verify
- 首次 generate 的 outputs 漏了脚本间接重建的 chunks，`output_denied` 后 replan 补齐；D51 的失败回传生效
- 脚本输出：129 条新文档、docs 1280 条、chunks 重建
- 带隐藏测试 pytest：24 项全过

关键区别：这次 planner/coder 没有 selector 提示，是从 `run_started.inventory.artifacts` 里看到的：

```
data/raw/pages/138_wangwei.html（html）
421 行; class：..., skill-desc×5, skill-name×5, ...;
data-*：..., data-item×2（样例=1423|1233|...）, data-ming×2（样例=1514|3515|...）
```

说明 D61 的工件画像确实让 agent 自己发现了输入结构；T3 的通过不再依赖 task 里的 selector 答案。

对比：

| 变体 | 契约 | 结果 | costCNY | replans |
| :--- | :--- | :--- | ---: | ---: |
| T3 contract | 明确 selector | pass | 1.7676 | 0 |
| T3 stranger | 不给 selector | pass（本次） | 7.9424 | 1 |

**结论**：这是比 3.8 更强的通用性证据；但仍依赖固定的 16 页输入、GBK、docs/chunks 契约，不能外推到任意数据任务。

### 3.10 B0 验证：planner 自己排 bootstrap（2026-11-30）

在 D63（B0：新行为自证）后复跑 T3 contract（明确 selector 契约，成本较低）：

```
[eval] wzry-16-heroes-contract: pass (run 20261130-162959-4c5840)
```

- `attempts=1`、`replans=0`、`costCNY=2.6525`、约 4 分钟
- 7 步计划：`feature skeleton → bootstrap → 3 个 feature → generate → verify`
- `plan_proposed.hasBootstrap=true`、`bootstrapFiles=["tests/test_update_hero_docs.py"]`、`verificationGap=false`
- bootstrap 红-绿：`redGreen=1`
- 隐藏测试 24 项全过

agent 自己写的 bootstrap 测试覆盖了真实契约，不是永真断言：

- 读取 16 个 GBK 页面，逐个断言 `parse_hero_html` 至少解析出 3 个技能
- 断言 `hero_<id>_skill_<n>` 的 doc_id、source_url、text ≥30 字、subject=cname
- 断言 `hero_<id>_basic` 的 `detail_available=true` 且不含“暂未收录”
- 断言 `build_docs` 不产生重复 doc_id

对比 D60 的无 bootstrap 版本：

| 版本 | 计划 | bootstrap | costCNY | 结果 |
| :--- | :--- | :--- | ---: | :--- |
| D60 | 6 步 | 无 | 1.7676 | pass |
| D63 B0 | 7 步 | 有，红-绿 | 2.6525 | pass |

**结论**：B0 在真实任务上生效：planner 不再依赖“现有 8 个测试文件全绿”作为完成证据，而是为新增数据契约写了自己的红-绿检查。下一步仍需一个 **defect/遗漏类** 任务验证 B0 对“未覆盖缺陷”同样有效。

## 4. 已知局限

- T2（3.5）、creator-dm（3.6）、coinwise（3.7）、T3（3.8）已跑通，但 T4/T5 是玩具任务、T1 不可自动化；**不能因此外推到任意模糊任务**（01-criteria §5 的分层要求）。T3 的通过依赖已确认的页面 selector 契约与固定 16 页输入。
- 同一任务重复跑会因模型非确定性出现不同结果；2026-11-29 曾出现两次真实失败（`TOOL_DENIED`、`INFO_INSUFFICIENT`），已通过 planner/coder 提示词约束修复，详见 `99-failure-case.md`。
- 早期评测未统计 token/费用；T2 的 `run_finished` 已记录 `usage` 与 `costCNY`，后续 run 沿用。

## 5. T3 数据验证与最终状态（2026-11-29）

本地快照逐页解析结果（`fixtures/wzry-pages/`，GBK）：

| 页面 | 技能数 | 描述字数 |
| :--- | ---: | ---: |
| 138 王维 | 4 | 499 |
| 151 孙权 | 4 | 488 |
| 172 蚩奼 | 4 | 418 |
| 188 大禹 | 4 | 636 |
| 517 大司命 | 4 | 1050 |
| 519 敖隐 | 5 | 1250 |
| 547 卢雅那 | 4 | 444 |
| 549 心魔六耳 | 4 | 524 |
| 550 空空儿 | 4 | 767 |
| 558 影 | 4 | 966 |
| 577 少司缘 | 4 | 960 |
| 581–585 元流之子 ×5 | 各 4 | 501–772 |

**16/16 页面都有技能名与描述**，任务输入有效。仓库里之所以是空壳，是旧爬虫用了数字 URL（已 404）且 `if out.exists(): continue`，不是官网没有数据。

最终状态（2026-11-30）：

- 协议层问题已修：中间步不再跑全量、重规划从最后成功步继续、失败上下文（diff/失败码/用例）已传给 coder/planner、失败路由收敛为一个入口。
- generate 落盘 bug（`gitStatus` 前缀）已修，并有“修改已跟踪文件”的单测与 orchestrator 回归。
- T3 最终 run `20261130-155243-fd14f0` **pass**：65 条技能、docs 1280 条、chunks 重建、隐藏测试 24 项全过。
- 早前的 `spawn python ENOENT` 已修；当前 T3 不再复跑。

### 3.11 预算硬闸验证（2026-11-30）

用低预算跑 T3 contract，确认 tool loop/planner 内部也会停，而不是等 step 结束：

```bash
PCT_MAX_COST_PER_RUN=1 \
PCT_TIMEOUT_MS=1800000 \
node src/cli.ts eval \
  --tasks evals/heldout-wzry-contract.json \
  --task wzry-16-heroes-contract \
  --allow-unisolated
```

结果：

```
[eval] wzry-16-heroes-contract: fail (run 20261130-170624-994b11)
reason = BUDGET_EXHAUSTED
message = 成本 1.1298/1 元
attempts=0, replans=0
```

- 2.09 分钟
- `calls=5`，`costCNY=1.1298`
- 停在 `plan_proposed` 之后、step-1 之前
- 单次在途模型调用仍可能让成本略超上限（这里 1.1298 > 1），但不会继续进入下一步；这是“硬停”而不是“精确不超一厘”

这次也验证了 B0：planner 在计划里排了 bootstrap（`tests/test_hero_details.py`），只是预算先耗尽，未执行。

### 3.12 Defect held-out：coinwise 账户余额差额（2026-11-30）

任务：`evals/heldout-coinwise-defect.json`。  
现象：编辑一笔关联账户的交易金额后，账户余额不对。隐藏测试只断言支出/收入金额更新后的账户余额，不提示函数名。

基线：`45 passed, 2 deselected`；隐藏测试 2 条在基线上失败。

第一次 run `20261130-180959-8841af`：

- agent run pass，cost `0.4033`，hidden pass
- 但 bootstrap 测试写到了 `backend/tests/unit/`，verify 只跑 `tests/integration`
- baseline-red 是 pytest exit 4（没收集到测试），被误当成“红”
- 结论：hidden 碰巧通过，但 agent 的自测没有真正执行；D68 修了这个收集缺口

第二次 run `20261130-181912-e2f169`（D68 后）：

```
[eval] coinwise-account-balance-update: pass (run 20261130-181912-e2f169)
```

- `attempts=1`、`replans=0`、`costCNY=0.3777`、约 4 分钟
- 计划 2 步：bootstrap（`backend/tests/integration/test_transaction_update_balance.py`）→ feature（`backend/services/transaction.py`）
- `hasBootstrap=true`、`bootstrapFiles` 在 `tests/integration`、`redGreen=1`
- 当前 bootstrap 3 条测试失败 → 修复后 48 passed
- 最终工作副本：`50 passed, 2 deselected`（45 原有 + 3 新增 + 2 hidden）

修复逻辑：同一账户按新旧金额差额调整；换账户分别反冲旧账户/计入新账户；未关联账户不调整。

**结论**：这是第一个 deposit/缺陷类 held-out，且 agent 自己写了会被 verify 执行的集成测试。B0 + D68 在缺陷类任务上生效；但仍不能说明所有缺陷类任务都能通过。

### 3.13 Medium held-out：coinwise 月报刷新（2026-11-30）

任务：`evals/heldout-coinwise-medium.json`。  
现象：生成月报后新增/修改/删除交易，再次查看仍是旧数字。隐藏测试断言最新收入/支出/结余，并排除已删除交易。

基线：`45 passed, 2 deselected`；隐藏测试 2 条失败。

| run | 结果 | 成本 | 说明 |
| --- | --- | ---: | --- |
| `runs/20261130-182842-89d814` | `COMPILE_ERROR` | 0.8412 | bootstrap 用固定账号，与现有测试邮箱冲突；D70 |
| `runs/20261130-184929-5e0100` | agent pass / hidden pass | 0.5276 | bootstrap 阶段同时改了生产文件，违反 stage；D71 |
| `runs/20261130-185730-41a6a9` | agent pass / hidden fail | 0.2786 | 隐藏断言把 `"0"` 和 `"0.00"` 当字符串比较；测试本身修正 |
| `runs/20261130-190512-c3c6c9` | **pass** | 0.2359 | 最终验证 |

最终 run：

- `attempts=1`、`replans=0`、cost `0.2359`、约 1 分钟
- bootstrap 在 `backend/tests/integration/test_monthly_report_refresh.py`，使用唯一用户名/邮箱
- feature 只改 `backend/services/report.py`
- 当前 4 条新测试先失败，修复后通过
- 最终工作副本：`51 passed, 2 deselected`（45 原有 + 4 新增 + 2 hidden）

**结论**：这是第一个 medium 任务验证，成本很低；过程中修掉两个通用缺口：bootstrap 测试数据冲突（D70）和 bootstrap 阶段改生产代码（D71）。三次任务（defect、medium、stranger data）都没有出现“跑到一半预算耗尽”的情况，resume 继续暂缓。

### 3.14 Cross-layer held-out：coinwise CSV 导入一致性（2026-11-30）

任务：`evals/heldout-coinwise-cross.json`。  
现象：CSV 导入后账户余额/月报不更新；同一文件重复导入会重复记账。隐藏测试覆盖余额、月报、幂等。

基线：`45 passed, 2 deselected`；隐藏测试 2 条失败。

**修正**：前 4 次 run（191828/194003/195842/202217）的 hidden 用了不存在的 `/api/v1/import...`，实际路由是 `/api/v1/import-export/import`；这些 run 基本在追 404，**标记为无效实验，不能算能力失败**。D78 修正 hidden 路由并在 task 文本写明现有接口；D79 抽取 pytest FAILURES 段，避免 warning 挤掉断言。

第一次有效 run：

```
[eval] coinwise-import-consistency: pass (run 20261130-205128-5ed335)
```

- `attempts=1`（step-2 有 1 次 retry）、`replans=0`、`costCNY=0.9183`、13.43 分钟
- `tool_call=105`：read_file 46、apply_edit 35、run_check 11、grep 11
- 计划 3 步：bootstrap（`tests/integration/test_import_export_api.py`）→ feature（`api/v1/import_export.py` + `repositories/transaction.py`）→ verify
- 当前 bootstrap 失败 → 修复后 50 passed（45 原有 + 3 新增 + 2 hidden）

实际改动：

- `backend/api/v1/import_export.py`
- `backend/repositories/transaction.py`
- 新增集成测试

**结论**：跨层导入链路（API → service/repository → 账户/月报）通过。但它只改 2 个生产文件 + 1 个测试，**不满足“≥9 文件”的跨模块标准**；真正的 9 文件任务仍未验证。关键修复是 hidden 路由（D78）和 self-check 断言段（D79），不是 RepoNotes。

## 4. 已知局限

- T2（3.5）、creator-dm（3.6）、coinwise（3.7）、T3（3.8）已跑通，但 T4/T5 是玩具任务、T1 不可自动化；**不能因此外推到任意模糊任务**（01-criteria §5 的分层要求）。T3 的通过依赖已确认的页面 selector 契约与固定 16 页输入。
- 同一任务重复跑会因模型非确定性出现不同结果；2026-11-29 曾出现两次真实失败（`TOOL_DENIED`、`INFO_INSUFFICIENT`），已通过 planner/coder 提示词约束修复，详见 `99-failure-case.md`。
- 早期评测未统计 token/费用；T2 的 `run_finished` 已记录 `usage` 与 `costCNY`，后续 run 沿用。

## 5. T3 数据验证与最终状态（2026-11-29）

本地快照逐页解析结果（`fixtures/wzry-pages/`，GBK）：

| 页面 | 技能数 | 描述字数 |
| :--- | ---: | ---: |
| 138 王维 | 4 | 499 |
| 151 孙权 | 4 | 488 |
| 172 蚩奼 | 4 | 418 |
| 188 大禹 | 4 | 636 |
| 517 大司命 | 4 | 1050 |
| 519 敖隐 | 5 | 1250 |
| 547 卢雅那 | 4 | 444 |
| 549 心魔六耳 | 4 | 524 |
| 550 空空儿 | 4 | 767 |
| 558 影 | 4 | 966 |
| 577 少司缘 | 4 | 960 |
| 581–585 元流之子 ×5 | 各 4 | 501–772 |

**16/16 页面都有技能名与描述**，任务输入有效。仓库里之所以是空壳，是旧爬虫用了数字 URL（已 404）且 `if out.exists(): continue`，不是官网没有数据。

最终状态（2026-11-30）：

- 协议层问题已修：中间步不再跑全量、重规划从最后成功步继续、失败上下文（diff/失败码/用例）已传给 coder/planner、失败路由收敛为一个入口。
- generate 落盘 bug（`gitStatus` 前缀）已修，并有“修改已跟踪文件”的单测与 orchestrator 回归。
- T3 最终 run `20261130-155243-fd14f0` **pass**：65 条技能、docs 1280 条、chunks 重建、隐藏测试 24 项全过。
- 早前的 `spawn python ENOENT` 已修；当前 T3 不再复跑。

### 3.11 预算硬闸验证（2026-11-30）

用低预算跑 T3 contract，确认 tool loop/planner 内部也会停，而不是等 step 结束：

```bash
PCT_MAX_COST_PER_RUN=1 \
PCT_TIMEOUT_MS=1800000 \
node src/cli.ts eval \
  --tasks evals/heldout-wzry-contract.json \
  --task wzry-16-heroes-contract \
  --allow-unisolated
```

结果：

```
[eval] wzry-16-heroes-contract: fail (run 20261130-170624-994b11)
reason = BUDGET_EXHAUSTED
message = 成本 1.1298/1 元
attempts=0, replans=0
```

- 2.09 分钟
- `calls=5`，`costCNY=1.1298`
- 停在 `plan_proposed` 之后、step-1 之前
- 单次在途模型调用仍可能让成本略超上限（这里 1.1298 > 1），但不会继续进入下一步；这是“硬停”而不是“精确不超一厘”

这次也验证了 B0：planner 在计划里排了 bootstrap（`tests/test_hero_details.py`），只是预算先耗尽，未执行。

### 3.12 Defect held-out：coinwise 账户余额差额（2026-11-30）

任务：`evals/heldout-coinwise-defect.json`。  
现象：编辑一笔关联账户的交易金额后，账户余额不对。隐藏测试只断言支出/收入金额更新后的账户余额，不提示函数名。

基线：`45 passed, 2 deselected`；隐藏测试 2 条在基线上失败。

第一次 run `20261130-180959-8841af`：

- agent run pass，cost `0.4033`，hidden pass
- 但 bootstrap 测试写到了 `backend/tests/unit/`，verify 只跑 `tests/integration`
- baseline-red 是 pytest exit 4（没收集到测试），被误当成“红”
- 结论：hidden 碰巧通过，但 agent 的自测没有真正执行；D68 修了这个收集缺口

第二次 run `20261130-181912-e2f169`（D68 后）：

```
[eval] coinwise-account-balance-update: pass (run 20261130-181912-e2f169)
```

- `attempts=1`、`replans=0`、`costCNY=0.3777`、约 4 分钟
- 计划 2 步：bootstrap（`backend/tests/integration/test_transaction_update_balance.py`）→ feature（`backend/services/transaction.py`）
- `hasBootstrap=true`、`bootstrapFiles` 在 `tests/integration`、`redGreen=1`
- 当前 bootstrap 3 条测试失败 → 修复后 48 passed
- 最终工作副本：`50 passed, 2 deselected`（45 原有 + 3 新增 + 2 hidden）

修复逻辑：同一账户按新旧金额差额调整；换账户分别反冲旧账户/计入新账户；未关联账户不调整。

**结论**：这是第一个 deposit/缺陷类 held-out，且 agent 自己写了会被 verify 执行的集成测试。B0 + D68 在缺陷类任务上生效；但仍不能说明所有缺陷类任务都能通过。

### 3.13 Medium held-out：coinwise 月报刷新（2026-11-30）

任务：`evals/heldout-coinwise-medium.json`。  
现象：生成月报后新增/修改/删除交易，再次查看仍是旧数字。隐藏测试断言最新收入/支出/结余，并排除已删除交易。

基线：`45 passed, 2 deselected`；隐藏测试 2 条失败。

| run | 结果 | 成本 | 说明 |
| --- | --- | ---: | --- |
| `runs/20261130-182842-89d814` | `COMPILE_ERROR` | 0.8412 | bootstrap 用固定账号，与现有测试邮箱冲突；D70 |
| `runs/20261130-184929-5e0100` | agent pass / hidden pass | 0.5276 | bootstrap 阶段同时改了生产文件，违反 stage；D71 |
| `runs/20261130-185730-41a6a9` | agent pass / hidden fail | 0.2786 | 隐藏断言把 `"0"` 和 `"0.00"` 当字符串比较；测试本身修正 |
| `runs/20261130-190512-c3c6c9` | **pass** | 0.2359 | 最终验证 |

最终 run：

- `attempts=1`、`replans=0`、cost `0.2359`、约 1 分钟
- bootstrap 在 `backend/tests/integration/test_monthly_report_refresh.py`，使用唯一用户名/邮箱
- feature 只改 `backend/services/report.py`
- 当前 4 条新测试先失败，修复后通过
- 最终工作副本：`51 passed, 2 deselected`（45 原有 + 4 新增 + 2 hidden）

**结论**：这是第一个 medium 任务验证，成本很低；过程中修掉两个通用缺口：bootstrap 测试数据冲突（D70）和 bootstrap 阶段改生产代码（D71）。三次任务（defect、medium、stranger data）都没有出现“跑到一半预算耗尽”的情况，resume 继续暂缓。

### 3.14 Cross-module held-out：coinwise CSV 导入一致性（2026-11-30）

任务：`evals/heldout-coinwise-cross.json`。  
现象：CSV 导入后账户余额/月报不更新；同一文件重复导入会重复记账。隐藏测试覆盖余额、月报、幂等。

基线：`45 passed, 2 deselected`；隐藏测试 2 条失败。

| run | 结果 | 成本 | 说明 |
| --- | --- | ---: | --- |
| `runs/20261130-191828-49b57f` | `COMPILE_ERROR` | 1.1529 | self-check tail 被 warning 挤掉，agent 看不到失败用例 |
| `runs/20261130-194003-d9e8e8` | `BUDGET_EXHAUSTED` | 1.3879 | 139/120 模型调用；只读预算耗尽 + PATCH_CONFLICT；INFO_INSUFFICIENT replan |
| `runs/20261130-195842-2ac1e9` | `COMPILE_ERROR` | 1.1489 | 123 调用、13.3 分钟；失败用例已可见，但 2 次 attempts 内没修好 |

已修通用问题：

- D73：self-check observation 先列 failures，避免 warning 挤掉 FAILED
- D74：PATCH_CONFLICT 直接回传当前文件内容，绕过只读预算

仍未解决：

- 跨模块任务需要更多探索/更多步，当前 agent 在 5 步内不能收敛
- 模型调用预算 120 会先耗尽，且没有 RepoNotes 这类跨轮记忆
- 这不是 resume 问题：run 是在预算/重试内结束，不是被中断

**结论**：3-task 验证集（defect/medium/stranger data）通过，但跨模块任务失败。**不能声称跨模块已支持**；下一步应先做 RepoNotes/自适应探索或计划 DAG，而不是继续重跑这个任务。

### 3.15 RepoNotes 单变量实验（2026-11-30）

在 D76 后、但**路由仍是错的**时跑过一次（因此指标不能归因于 RepoNotes）：

```
run 20261130-202217-b94db9
COMPILE_ERROR
attempts=2, replans=0
125 model calls, 14.56 min, cost 1.2085
```

对比 D74 后那次：

| 指标 | D74 后 | D76 后 |
| :--- | ---: | ---: |
| read_file | 79 | 62 |
| grep | 14 | 20 |
| apply_edit | 26 | 24 |
| 结果 | COMPILE_ERROR | COMPILE_ERROR |

结论：这次数据是在错误路由下测的，只能说明当时 read_file 下降；不能证明 RepoNotes 对成功率的贡献。有效 run 的 read_file=46，但同时也修了路由/断言抽取，不能做单变量归因。

### 3.16 真正的跨模块 held-out：coinwise transfer（2026-11-30）

任务：`evals/heldout-coinwise-transfer.json`。  
契约：转账 API、两条流水、余额、idempotency_key、审计日志 API、transfers 表/迁移。预期 ≥9 文件。

预检：baseline 现有 45 passed；hidden 在新接口上 404（新接口允许，不是收集/500 错误）。

第一次有效 run：

```
run 20261130-211857-3001c0
COMPILE_ERROR
attempts=2, replans=0
133 model calls, 17.5 分钟, cost 1.2870
```

计划 6 步：

```
创建 transfer model/schema/migration
→ transactions.py 加 API 骨架
→ bootstrap 测试
→ TransactionService.transfer
→ transactions.py 实现端点/审计 API
→ verify
```

实际只落盘 5 个生产文件（model/schema/migration/api/transactions service），**没有达到 ≥9 文件**；agent 把审计端点也塞进 `transactions.py`。step-5 反复出现重复路由、AuditLogPage 未定义、401/400 断言不通过，2 attempts 用尽。

**结论**：这是真实的跨模块能力边界：agent 能建 model/schema/migration/service，但在 API 端点/审计/幂等整合处无法收敛；同时它不会自然拆成 ≥9 文件。真正的 9 文件任务仍未验证。

### 3.17 Pro coder 单变量：transfer 任务停在第 5 步（2026-11-30）

用 `PCT_MODEL_CODER=deepseek-v4-pro` 复跑 transfer 任务：

```
run 20261130-213842-9c986b
BUDGET_EXHAUSTED
message = 耗时 1351s/1200s；停在 step-5
attempts=1, replans=0
97 model calls, 22.5 分钟, cost 3.7931
```

计划首次真正达到 9 文件级别：

- transfer model/schema/migration
- TransferRepository / TransferService
- transfers API + main 注册
- audit-logs API + main 注册
- bootstrap 测试

实际完成到 step-4（transfer 路由），step-5（audit API）因 20 分钟总超时被时间预算停止；step-5 的改动被回滚。

**结论**：这次不是模型“不会写”，而是长任务时间预算不足。它已经跑完 4/6 步、成本 3.79 元；这是第一个明确的 **resume 触发案例**：完成一半以上、因时间停止、重跑成本明显高。

### 3.18 Pro 30 分钟：跑到 step-5，step-6 结构化输出失败（2026-11-30）

```
run 20261130-221045-09cb2a
SCHEMA_VIOLATION
message = 代码输出连续 3 次不合法：replace 必须提供非空 oldText
attempts=2, replans=0
108 calls, 20.8 分钟, cost 3.6900
```

计划 8 步，首次真正 9 文件级：

- transfer model/schema
- TransferRepository
- TransferService（余额/两条流水）
- TransferService（幂等/审计/错误）
- API routes（transfers + audit-logs + __init__）
- Alembic migration
- verify

step-1..5 已提交；step-6（API 路由）因 legacy structured 输出连续不合法失败，不是时间/预算。

**结论**：5/8 步完成、20.8 分钟、3.69 元；这是最明确的 resume 触发案例。重跑会重复前 5 步。

### 3.19 Pro 30 分钟第二轮：6/8 步，撞模型调用上限（2026-11-30）

```
run 20261130-223642-b8364a
BUDGET_EXHAUSTED
message = 预算耗尽：模型调用 120/120
120 calls, 20.4 分钟, cost 4.3550
```

计划 8 步；step-1..6 已提交，step-7（transfers/audit 路由真实逻辑）开始后撞 `maxModelCalls=120`，并发生一次 `INFO_INSUFFICIENT` replan。

这说明：

- 不是时间（20.4 < 30 分钟）
- 不是 structured 输出（step-6 已过）
- 是模型调用预算；需要单变量测试更高上限

下一步实验：`PCT_MAX_MODEL_CALLS=180`，仍 pro/30 分钟/cap 8。

### 3.20 Pro + maxModelCalls=180：API 余额不足中断（2026-11-30）

```
run 20261130-225828-69d87b
SCHEMA_VIOLATION
message = 402 Insufficient Balance
56 calls, 13.4 分钟, cost 2.1258
```

- step-1..5 已提交，step-6 连续两次遇到 DeepSeek `402 Insufficient Balance`
- 这不是 agent/harness 失败；是模型账户余额不足
- 当前失败归类仍是 `SCHEMA_VIOLATION`（基础设施错误分类尚未完成）
- 需要充值 API 后再继续 transfer 实验

### 3.21 Pro 180 第三轮：6/8 步，step-7 append 冲突（2026-11-30）

```
run 20261130-234520-4aa86f
COMPILE_ERROR
132 calls, 31.7 分钟, cost 5.9853
```

step-1..6 pass；step-7（注册 audit/transfers 路由）对已有 `backend/api/v1/__init__.py` 使用 `append`，被 PATCH_CONFLICT 拒绝；重试后 6 条新测试仍失败，未完成 step-7/step-8。

**结论**：这次不是时间/模型调用上限；是 coder 对已有文件使用了 append。任务仍未通过。
