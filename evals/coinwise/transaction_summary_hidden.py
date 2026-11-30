"""Hidden acceptance for GET /api/v1/transactions/summary."""

from datetime import datetime


def _auth(client, username: str):
    client.post(
        "/api/v1/auth/register",
        json={
            "username": username,
            "email": f"{username}@example.com",
            "password": "123456",
        },
    )
    r = client.post(
        "/api/v1/auth/login",
        json={"username": username, "password": "123456"},
    )
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _tx(client, headers, *, type_, amount, date, category_id=None, remark=None):
    r = client.post(
        "/api/v1/transactions",
        json={
            "type": type_,
            "amount": amount,
            "transaction_date": date,
            **({"category_id": category_id} if category_id is not None else {}),
            **({"remark": remark} if remark is not None else {}),
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


def test_summary_totals_categories_isolation_and_soft_delete(client):
    alice = _auth(client, "summary_alice")
    bob = _auth(client, "summary_bob")
    food = client.post(
        "/api/v1/categories",
        json={"name": "餐饮", "icon": "food"},
        headers=alice,
    )
    assert food.status_code == 201, food.text
    food_id = food.json()["id"]

    _tx(client, alice, type_="expense", amount="10.00", date="2026-01-05T10:00:00", category_id=food_id)
    _tx(client, alice, type_="expense", amount="20.00", date="2026-01-15T10:00:00", category_id=food_id)
    _tx(client, alice, type_="expense", amount="5.00", date="2026-01-20T10:00:00")
    _tx(client, alice, type_="income", amount="100.00", date="2026-01-10T10:00:00")
    _tx(client, alice, type_="expense", amount="1.00", date="2026-01-01T00:00:00")
    _tx(client, alice, type_="expense", amount="2.00", date="2026-01-31T23:59:59")
    _tx(client, alice, type_="expense", amount="30.00", date="2026-02-01T10:00:00", category_id=food_id)
    _tx(client, bob, type_="expense", amount="99.00", date="2026-01-05T10:00:00")

    deleted = _tx(
        client,
        alice,
        type_="expense",
        amount="7.00",
        date="2026-01-12T10:00:00",
        category_id=food_id,
    )
    r = client.delete(f"/api/v1/transactions/{deleted}", headers=alice)
    assert r.status_code == 204, r.text

    r = client.get(
        "/api/v1/transactions/summary",
        params={"start_date": "2026-01-01T00:00:00", "end_date": "2026-01-31T23:59:59"},
        headers=alice,
    )
    assert r.status_code == 200, r.text
    data = r.json()
    assert float(data["income"]) == 100.0
    assert float(data["expense"]) == 38.0  # 10+20+5+1+2; excludes deleted/outside/bob
    assert float(data["net"]) == 62.0

    categories = {item["category_id"]: item for item in data["categories"]}
    assert categories[food_id]["category_name"] == "餐饮"
    assert float(categories[food_id]["amount"]) == 30.0
    assert categories[food_id]["count"] == 2
    assert categories[None]["category_name"] == "未分类"
    assert float(categories[None]["amount"]) == 8.0  # 5 + 1 + 2
    assert categories[None]["count"] == 3
    assert data["categories"][0]["category_id"] == food_id


def test_summary_empty_range_and_auth(client):
    alice = _auth(client, "summary_empty")
    r = client.get(
        "/api/v1/transactions/summary",
        params={"start_date": "2025-01-01T00:00:00", "end_date": "2025-01-31T23:59:59"},
        headers=alice,
    )
    assert r.status_code == 200, r.text
    data = r.json()
    assert float(data["income"]) == 0.0
    assert float(data["expense"]) == 0.0
    assert float(data["net"]) == 0.0
    assert data["categories"] == []

    assert client.get(
        "/api/v1/transactions/summary",
        params={"start_date": "2025-01-01T00:00:00", "end_date": "2025-01-31T23:59:59"},
    ).status_code == 401
