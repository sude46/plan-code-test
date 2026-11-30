"""隐藏验收：账户转账 + 幂等 + 两条流水 + 审计日志。"""

from datetime import datetime
from decimal import Decimal
import uuid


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


def _account(client, headers, name: str, balance: str) -> int:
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
    return Decimal(str(response.json()["balance"]))


def _transfer(client, headers, from_id: int, to_id: int, key: str, amount: str = "200.00"):
    return client.post(
        "/api/v1/transfers",
        json={
            "from_account_id": from_id,
            "to_account_id": to_id,
            "amount": amount,
            "transaction_date": datetime.now().isoformat(),
            "remark": "测试转账",
            "idempotency_key": key,
        },
        headers=headers,
    )


def _audit_total(client, headers) -> int:
    response = client.get("/api/v1/audit-logs?resource=transfer", headers=headers)
    assert response.status_code == 200, response.text
    data = response.json()
    assert "items" in data and "total" in data, data
    return data["total"]


def test_transfer_updates_balances_and_creates_transactions(client):
    headers = _auth(client, "transfer_user")
    source = _account(client, headers, "源账户", "1000.00")
    target = _account(client, headers, "目标账户", "500.00")

    response = _transfer(client, headers, source, target, str(uuid.uuid4()))
    assert response.status_code in (200, 201), response.text
    body = response.json()
    assert body.get("transfer_id") or body.get("id")

    assert _balance(client, headers, source) == Decimal("800.00")
    assert _balance(client, headers, target) == Decimal("700.00")

    transactions = client.get("/api/v1/transactions", headers=headers)
    assert transactions.status_code == 200, transactions.text
    data = transactions.json()
    assert data["total"] == 2, data
    types = {item["type"] for item in data["items"]}
    assert types == {"expense", "income"}
    assert all(item["source"] == "transfer" for item in data["items"])
    assert {Decimal(str(item["amount"])) for item in data["items"]} == {Decimal("200.00")}

    assert _audit_total(client, headers) == 1


def test_transfer_idempotency_key(client):
    headers = _auth(client, "transfer_idem")
    source = _account(client, headers, "源账户", "1000.00")
    target = _account(client, headers, "目标账户", "500.00")
    key = str(uuid.uuid4())

    first = _transfer(client, headers, source, target, key, "200.00")
    assert first.status_code in (200, 201), first.text
    second = _transfer(client, headers, source, target, key, "200.00")
    assert second.status_code in (200, 201), second.text
    assert (first.json().get("transfer_id") or first.json().get("id")) == (
        second.json().get("transfer_id") or second.json().get("id")
    )

    assert _balance(client, headers, source) == Decimal("800.00")
    assert _balance(client, headers, target) == Decimal("700.00")
    assert client.get("/api/v1/transactions", headers=headers).json()["total"] == 2
    assert _audit_total(client, headers) == 1


def test_transfer_rejects_same_account(client):
    headers = _auth(client, "transfer_same")
    account = _account(client, headers, "唯一账户", "1000.00")
    response = _transfer(client, headers, account, account, str(uuid.uuid4()))
    assert response.status_code == 400, response.text


def test_transfer_requires_auth(client):
    response = client.post(
        "/api/v1/transfers",
        json={
            "from_account_id": 1,
            "to_account_id": 2,
            "amount": "10.00",
            "transaction_date": datetime.now().isoformat(),
            "idempotency_key": "no-auth",
        },
    )
    assert response.status_code == 401, response.text
