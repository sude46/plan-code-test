"""隐藏验收：编辑关联账户的交易金额后，账户余额必须按差额调整。"""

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


def _account(client, headers, name: str, balance: str = "1000.00") -> int:
    response = client.post(
        "/api/v1/accounts",
        json={"name": name, "account_type": "cash", "balance": balance},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _balance(client, headers, account_id: int) -> Decimal:
    response = client.get(f"/api/v1/accounts/{account_id}", headers=headers)
    assert response.status_code == 200, response.text
    return Decimal(response.json()["balance"])


def _transaction(client, headers, account_id: int, type_: str, amount: str) -> int:
    response = client.post(
        "/api/v1/transactions",
        json={
            "type": type_,
            "amount": amount,
            "account_id": account_id,
            "transaction_date": datetime.now().isoformat(),
            "remark": "余额回归",
        },
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def test_update_expense_amount_adjusts_account_balance(client):
    headers = _auth(client, "defect_expense")
    account_id = _account(client, headers, "工资卡")
    tx_id = _transaction(client, headers, account_id, "expense", "100.00")
    assert _balance(client, headers, account_id) == Decimal("900.00")

    response = client.put(
        f"/api/v1/transactions/{tx_id}",
        json={"amount": "250.00"},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert _balance(client, headers, account_id) == Decimal("750.00")


def test_update_income_amount_adjusts_account_balance(client):
    headers = _auth(client, "defect_income")
    account_id = _account(client, headers, "零钱")
    tx_id = _transaction(client, headers, account_id, "income", "100.00")
    assert _balance(client, headers, account_id) == Decimal("1100.00")

    response = client.put(
        f"/api/v1/transactions/{tx_id}",
        json={"amount": "250.00"},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert _balance(client, headers, account_id) == Decimal("1250.00")
