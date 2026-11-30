"""隐藏验收：CSV 导入必须更新账户/月报，并且重复导入不能重复记账。"""

from datetime import datetime
from decimal import Decimal


def _auth(client, username: str):
    client.post(
        "/api/v1/auth/register",
        json={"username": username, "email": f"{username}@example.com", "password": "123456"},
    )
    response = client.post(
        "/api/v1/auth/login",
        json={"username": username, "password": "123456"},
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def _account(client, headers) -> int:
    response = client.post(
        "/api/v1/accounts",
        json={"name": "导入账户", "account_type": "cash", "balance": "1000.00"},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _balance(client, headers, account_id: int) -> Decimal:
    response = client.get(f"/api/v1/accounts/{account_id}", headers=headers)
    assert response.status_code == 200, response.text
    return Decimal(str(response.json()["balance"]))


def _csv() -> str:
    today = datetime.now().strftime("%Y-%m-%d")
    return (
        "date,amount,remark\n"
        f"{today},-50.00,午餐\n"
        f"{today},2000.00,工资\n"
    )


def _import(client, headers, account_id: int):
    return client.post(
        f"/api/v1/import-export/import?account_id={account_id}",
        files={"file": ("import.csv", _csv(), "text/csv")},
        headers=headers,
    )


def _report(client, headers):
    year_month = datetime.now().strftime("%Y-%m")
    response = client.get(f"/api/v1/reports/{year_month}", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def test_import_updates_account_and_report(client):
    headers = _auth(client, "import_consistency")
    account_id = _account(client, headers)

    response = _import(client, headers, account_id)
    assert response.status_code == 200, response.text

    assert _balance(client, headers, account_id) == Decimal("2950.00")
    report = _report(client, headers)
    assert Decimal(str(report["total_income"])) == Decimal("2000.00")
    assert Decimal(str(report["total_expense"])) == Decimal("50.00")
    assert Decimal(str(report["balance"])) == Decimal("1950.00")


def test_repeated_import_is_idempotent(client):
    headers = _auth(client, "import_idempotent")
    account_id = _account(client, headers)

    first = _import(client, headers, account_id)
    assert first.status_code == 200, first.text
    second = _import(client, headers, account_id)
    assert second.status_code == 200, second.text

    transactions = client.get("/api/v1/transactions", headers=headers)
    assert transactions.status_code == 200, transactions.text
    assert transactions.json()["total"] == 2
    assert _balance(client, headers, account_id) == Decimal("2950.00")
    report = _report(client, headers)
    assert Decimal(str(report["total_expense"])) == Decimal("50.00")
