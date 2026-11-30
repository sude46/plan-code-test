"""隐藏验收：月报必须反映最新交易，而不是永久返回第一次生成的缓存。"""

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


def _dec(value):
    return Decimal(str(value))


def _tx(client, headers, type_: str, amount: str) -> int:
    response = client.post(
        "/api/v1/transactions",
        json={
            "type": type_,
            "amount": amount,
            "transaction_date": datetime.now().isoformat(),
            "remark": "月报新鲜度",
        },
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _report(client, headers):
    year_month = datetime.now().strftime("%Y-%m")
    response = client.get(f"/api/v1/reports/{year_month}", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def test_report_refreshes_after_new_transaction(client):
    headers = _auth(client, "report_fresh_create")
    _tx(client, headers, "income", "1000.00")
    _tx(client, headers, "expense", "200.00")
    first = _report(client, headers)
    assert _dec(first["total_expense"]) == Decimal("200.00")

    _tx(client, headers, "expense", "300.00")
    second = _report(client, headers)
    assert _dec(second["total_expense"]) == Decimal("500.00")
    assert _dec(second["balance"]) == Decimal("500.00")


def test_report_refreshes_after_update_and_delete(client):
    headers = _auth(client, "report_fresh_update")
    _tx(client, headers, "income", "1000.00")
    tx_id = _tx(client, headers, "expense", "100.00")
    assert _dec(_report(client, headers)["total_expense"]) == Decimal("100.00")

    response = client.put(
        f"/api/v1/transactions/{tx_id}",
        json={"amount": "250.00"},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    assert _dec(_report(client, headers)["total_expense"]) == Decimal("250.00")

    response = client.delete(f"/api/v1/transactions/{tx_id}", headers=headers)
    assert response.status_code == 204, response.text
    assert _dec(_report(client, headers)["total_expense"]) == Decimal("0.00")
