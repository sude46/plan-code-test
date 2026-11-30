# coinwise held-out

独立 held-out 任务，不进入默认 `evals/tasks.json`，避免默认 eval 每次都跑外部仓库。

## 准备仓库

```bash
git clone https://github.com/sude46/coinwise-ai.git ~/coinwise-ai
cd ~/coinwise-ai/backend
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt 'bcrypt==4.0.1'
```

`bcrypt==4.0.1` 是必要的：仓库依赖的 passlib 与更新版 bcrypt 不兼容，auth 测试会失败。

## 基线

```bash
cd ~/coinwise-ai/backend
JWT_SECRET=test-jwt-secret-0123456789abcdef0123456789abcdef \
ENCRYPTION_KEY=test-encryption-key-0123456789abcdef \
DATA_ENCRYPTION_KEY=test-data-encryption-key-0123456789abcdef \
.venv/bin/python -m pytest -q tests/integration -k "not dashboard"
```

预期：`45 passed, 2 deselected`。

`test_dashboard_api` 是仓库既有失败，暂不纳入本任务 verify；不要用它做 held-out 判据。

## 跑 held-out

```bash
cd /home/ubuntu/plan-code-test
JWT_SECRET=... ENCRYPTION_KEY=... DATA_ENCRYPTION_KEY=... \
PCT_API_KEY_FILE_PLANNER=/home/ubuntu/.config/pct/deepseek.key \
PCT_API_KEY_FILE_CODER=/home/ubuntu/.config/pct/deepseek.key \
PCT_TIMEOUT_MS=1200000 \
node src/cli.ts eval --tasks evals/heldout-coinwise.json --task coinwise-transaction-summary
```

隐藏测试：`evals/coinwise/transaction_summary_hidden.py`，复制到工作副本的
`backend/tests/integration/test_transaction_summary_hidden.py`。

## 任务

新增 `GET /api/v1/transactions/summary`，按时间范围汇总当前用户的收入/支出/分类。
完整契约见 `evals/heldout-coinwise.json` 的 `task` 字段。

## Defect held-out：账户余额差额

- 任务：`evals/heldout-coinwise-defect.json`
- 隐藏测试：`evals/coinwise/test_account_balance_update_hidden.py`
- 基线：`45 passed, 2 deselected`；隐藏测试 2 条失败
- 已记录 pass：`run 20261130-181912-e2f169`，cost 0.3777，agent bootstrap 在 `tests/integration`，最终 `50 passed`

```bash
node src/cli.ts eval \
  --tasks evals/heldout-coinwise-defect.json \
  --task coinwise-account-balance-update
```

## Medium held-out：月报刷新

- 任务：`evals/heldout-coinwise-medium.json`
- 隐藏测试：`evals/coinwise/test_report_freshness_hidden.py`
- 现象：报告生成后新增/修改/删除交易，再查仍是旧数字
- 已记录 pass：`run 20261130-190512-c3c6c9`，cost 0.2359，最终 `51 passed`

```bash
node src/cli.ts eval \
  --tasks evals/heldout-coinwise-medium.json \
  --task coinwise-report-freshness
```
