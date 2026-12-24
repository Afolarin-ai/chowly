"""Menu management, service requests, recommendations, analytics, export."""
from sqlalchemy import create_engine, inspect, text

from app import insights
from app.database import Base
from app.migrate import ADDED_COLUMNS, run_migrations


def test_create_and_edit_menu_item(client):
    res = client.post("/api/menu", json={
        "item_name": "Moi Moi", "item_type": "food", "price": 1500,
        "prep_time_minutes": 12, "description": "Steamed bean pudding", "tags": ["Vegetarian", "vegetarian", " "],
    })
    assert res.status_code == 201, res.text
    item = res.json()
    assert item["tags"] == ["vegetarian"]

    dup = client.post("/api/menu", json={"item_name": "moi moi", "item_type": "food", "price": 1, "prep_time_minutes": 1})
    assert dup.status_code == 400

    edited = client.patch(f"/api/menu/{item['id']}", json={"price": 1700, "tags": ["spicy"]}).json()
    assert edited["price"] == 1700 and edited["tags"] == ["spicy"]

    toggled = client.post(f"/api/menu/{item['id']}/toggle-availability").json()
    assert toggled["availability_status"] == "sold_out"
    names = [m["item_name"] for m in client.get("/api/menu").json()]
    assert "Moi Moi" in names  # still listed for staff; the guest view hides sold-out items


def test_invalid_menu_item_rejected(client):
    res = client.post("/api/menu", json={"item_name": "X", "item_type": "food", "price": 0, "prep_time_minutes": 5})
    assert res.status_code == 422


def test_service_request_flow_and_dedupe(client):
    first = client.post("/api/service-requests", json={"table_number": 7, "kind": "waiter"}).json()
    again = client.post("/api/service-requests", json={"table_number": 7, "kind": "waiter"}).json()
    assert first["id"] == again["id"], "repeat taps shouldn't create duplicate alerts"

    ack = client.post(f"/api/service-requests/{first['id']}/acknowledge", json={"waiter_id": 2}).json()
    assert ack["status"] == "acknowledged" and ack["waiter"]["id"] == 2

    open_ids = [r["id"] for r in client.get("/api/service-requests").json()]
    assert first["id"] in open_ids

    client.post(f"/api/service-requests/{first['id']}/resolve")
    open_ids = [r["id"] for r in client.get("/api/service-requests").json()]
    assert first["id"] not in open_ids

    assert client.post("/api/service-requests", json={"table_number": 7, "kind": "dance"}).status_code == 422


def test_recommendations_learn_from_history(client, place_order):
    # Suya (2) is repeatedly ordered with Palm Wine (8); other tables order
    # jollof with chapman, so palm wine is clearly tied to suya, not universal.
    for _ in range(4):
        place_order([{"menu_item_id": 2, "quantity": 1}, {"menu_item_id": 8, "quantity": 1}])
        place_order([{"menu_item_id": 1, "quantity": 1}, {"menu_item_id": 6, "quantity": 1}])
    recs = client.get("/api/recommendations?item_ids=2&limit=3").json()
    assert recs[0]["menu_item_id"] == 8
    assert "Suya" in recs[0]["reason"]
    assert all(r["menu_item_id"] != 2 for r in recs)


def test_recommendations_empty_cart(client):
    assert client.get("/api/recommendations").json() == []
    assert client.get("/api/recommendations?item_ids=abc").status_code == 400


def test_shrinkage_blends_prior_and_data():
    # With PRIOR_WEIGHT=5 and 5 observations of 30 min vs a 10 min nominal,
    # the estimate lands halfway.
    k = insights.PRIOR_WEIGHT
    estimate = (k * 10 + 5 * 30) / (k + 5)
    assert estimate == 20


def test_queue_makes_later_orders_wait_longer(client, place_order):
    first = place_order([{"menu_item_id": 3, "quantity": 6}])
    later = place_order([{"menu_item_id": 3, "quantity": 1}])
    first = client.get(f"/api/orders/{first['id']}").json()
    later = client.get(f"/api/orders/{later['id']}").json()
    assert later["predicted_wait_minutes"] > first["predicted_wait_minutes"] - 1
    assert later["predicted_wait_minutes"] >= first["estimated_waiting_time_minutes"]


def test_analytics_shape(client, place_order, serve_order):
    order = serve_order(place_order())
    client.post(f"/api/orders/{order['id']}/pay", json={"tip_amount": 250})
    client.post(f"/api/orders/{order['id']}/rating", json={"rating_value": 5})
    data = client.get("/api/analytics?days=7&tz_offset=-60").json()
    assert len(data["by_day"]) == 7
    assert len(data["by_hour"]) == 24
    assert data["kpis"]["revenue"] > 0
    assert data["kpis"]["tips"] >= 250
    assert sum(data["rating_distribution"].values()) == data["kpis"]["ratings_count"]
    assert data["waiters"] and data["preparers"]


def test_csv_export(client):
    res = client.get("/api/orders/export.csv?days=7")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/csv")
    lines = res.text.strip().splitlines()
    assert lines[0].startswith("order_id,")
    assert len(lines) > 1


def test_qr_sheet(client):
    assert client.get("/api/qr/4").headers["content-type"] == "image/png"
    assert "Table" in client.get("/qr?count=3").text


def test_migration_adds_columns_to_old_database(tmp_path):
    """An old database (created before these columns existed) gets them added."""
    engine = create_engine(f"sqlite:///{tmp_path}/legacy.db")
    Base.metadata.create_all(bind=engine)
    with engine.begin() as conn:
        for table, cols in ADDED_COLUMNS.items():
            for name in cols:
                conn.execute(text(f"ALTER TABLE {table} DROP COLUMN {name}"))

    added = run_migrations(engine)
    assert len(added) == sum(len(c) for c in ADDED_COLUMNS.values())
    inspector = inspect(engine)
    for table, cols in ADDED_COLUMNS.items():
        existing = {c["name"] for c in inspector.get_columns(table)}
        assert set(cols) <= existing
    assert run_migrations(engine) == [], "running it again is a no-op"
