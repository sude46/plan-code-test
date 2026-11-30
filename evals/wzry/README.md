# wzry T3 held-out

`evals/heldout-wzry-contract.json` 的 T3 任务：给 16 个未收录英雄补技能/出装/铭文文档，更新 `docs.jsonl` 并重建 chunks。

## 准备

仓库：`~/wzry-rag`（Python 3.11+，venv 已安装依赖）。

任务输入不进入 git：

- `fixtures/wzry-pages/*.html`（16 个 GBK 详情页）
- `~/wzry-rag/data/raw/heroes.json`

eval 会把它们复制到工作副本的 `data/raw/pages` 与 `data/raw/heroes.json`。

## 基线

```bash
cd ~/wzry-rag
.venv/bin/python -m pytest -q -p no:cacheprovider
```

预期：`23 passed`。

隐藏测试在基线上应为红（16 个英雄技能文档 0 条）。

## 跑 held-out

```bash
cd /home/ubuntu/plan-code-test
PCT_TIMEOUT_MS=1800000 \
PCT_MAX_COST_PER_RUN=10 \
PCT_MAX_EDIT_CHARS_PER_CALL=20000 \
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
node src/cli.ts eval \
  --tasks evals/heldout-wzry-contract.json \
  --task wzry-16-heroes-contract \
  --allow-unisolated
```

隐藏测试：`evals/wzry/test_new_heroes.py`，复制到工作副本的 `tests/test_new_heroes.py`。

## 契约要点

页面结构已确认，task 文本已写明：

- 技能：`.skill-name` / `.skill-desc`
- 出装：`.equip-list` 的 `data-item`
- 铭文：`.sugg-u1` 的 `data-ming`
- 技能文档：`hero_<id>_skill_<n>`，`subject` 用 `heroes.json` 的 `cname`，text ≥30 字

## Stranger 变体（不给 selector）

`evals/heldout-wzry-stranger.json` 使用同一隐藏测试，但 task 文本不写 `.skill-name/.skill-desc` 等 selector，用来验证工件画像是否足够。

```bash
node src/cli.ts eval \
  --tasks evals/heldout-wzry-stranger.json \
  --task wzry-16-heroes-stranger \
  --allow-unisolated
```

已记录 pass：

```text
run 20261130-161137-aea497
attempts=1, replans=1
5.38 min, costCNY=7.9424
129 条新文档, docs 1280, 隐藏测试 24 项全过
```

## 已记录 pass（明确 selector 契约）

```text
run 20261130-155243-fd14f0
attempts=1, replans=0
3.07 min, costCNY=1.7676
65 条技能, docs 1280, 隐藏测试 24 项全过
```

B0 后（planner 自己排 bootstrap）复跑：

```text
run 20261130-162959-4c5840
attempts=1, replans=0
costCNY=2.6525
hasBootstrap=true, redGreen=1
隐藏测试 24 项全过
```
