import os
import tempfile

import pytest

# Point the app at a throwaway SQLite file *before* it is imported.
_db_dir = tempfile.mkdtemp(prefix="chowly-test-")
os.environ["DATABASE_URL"] = f"sqlite:///{_db_dir}/test.db"
STAFF_PASSWORD = "test-staff-password"
os.environ["STAFF_PASSWORD"] = STAFF_PASSWORD
os.environ.pop("SESSION_SECRET", None)

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402


@pytest.fixture(scope="session")
def client():
    """Signed in as staff, so it can drive the whole order lifecycle."""
    c = TestClient(app)
    res = c.post("/api/auth/login", json={"password": STAFF_PASSWORD})
    assert res.status_code == 200, res.text
    return c


def tokens_header(*orders):
    """The header a guest's phone sends to prove it placed these orders."""
    return {"X-Order-Tokens": ",".join(f"{o['id']}.{o['guest_token']}" for o in orders)}


@pytest.fixture
def guest():
    """A diner's phone: never signs in, starts with no cookies."""
    return TestClient(app)


@pytest.fixture
def place_order(client):
    def _place(items=None, table=3, name=("Test", "Guest")):
        items = items or [{"menu_item_id": 1, "quantity": 1}, {"menu_item_id": 6, "quantity": 2}]
        res = client.post("/api/orders", json={
            "table_number": table,
            "customer": {"first_name": name[0], "last_name": name[1]},
            "items": items,
        })
        assert res.status_code == 200, res.text
        return res.json()
    return _place


@pytest.fixture
def serve_order(client):
    """Walk an order through assign -> prepare every item -> serve."""
    def _serve(order):
        oid = order["id"]
        assert client.post(f"/api/orders/{oid}/assign", json={"waiter_id": 1}).status_code == 200
        for p in order["preparations"]:
            body = {"chef_id": 1} if p["menu_item"]["item_type"] == "food" else {"bartender_id": 1}
            res = client.post(f"/api/orders/{oid}/items/{p['order_item_id']}/prepare", json=body)
            assert res.status_code == 200, res.text
        res = client.post(f"/api/orders/{oid}/serve")
        assert res.status_code == 200, res.text
        return res.json()
    return _serve
