"""The core order lifecycle, plus the rules each step enforces."""


def test_menu_has_details(client):
    menu = client.get("/api/menu").json()
    assert len(menu) >= 10
    jollof = next(m for m in menu if m["item_name"].startswith("Jollof"))
    assert jollof["description"]
    assert "signature" in jollof["tags"]


def test_full_lifecycle_with_notes_tip_and_method(client, place_order, serve_order):
    order = place_order([{"menu_item_id": 2, "quantity": 1, "notes": "  extra onions "}])
    assert order["status"] == "placed"
    assert order["items"][0]["notes"] == "extra onions"
    assert order["order_time"].endswith("+00:00"), "timestamps must be marked UTC"
    assert order["predicted_wait_minutes"] >= 1

    served = serve_order(order)
    assert served["status"] == "served"
    assert served["actual_wait_minutes"] is not None

    paid = client.post(f"/api/orders/{order['id']}/pay", json={"payment_method": "cash", "tip_amount": 380}).json()
    assert paid["status"] == "paid"
    assert paid["payment"]["payment_method"] == "cash"
    assert paid["payment"]["tip_amount"] == 380
    assert paid["payment"]["amount"] == order["total_amount"]


def test_pay_without_body_still_works(client, place_order, serve_order):
    order = serve_order(place_order())
    paid = client.post(f"/api/orders/{order['id']}/pay").json()
    assert paid["payment"]["payment_method"] == "card"
    assert paid["payment"]["tip_amount"] == 0


def test_cannot_pay_before_served(client, place_order):
    order = place_order()
    res = client.post(f"/api/orders/{order['id']}/pay")
    assert res.status_code == 400


def test_cannot_pay_twice(client, place_order, serve_order):
    order = serve_order(place_order())
    assert client.post(f"/api/orders/{order['id']}/pay").status_code == 200
    assert client.post(f"/api/orders/{order['id']}/pay").status_code == 400


def test_negative_tip_rejected(client, place_order, serve_order):
    order = serve_order(place_order())
    res = client.post(f"/api/orders/{order['id']}/pay", json={"tip_amount": -5})
    assert res.status_code == 422


def test_prep_requires_assignment(client, place_order):
    order = place_order()
    p = order["preparations"][0]
    res = client.post(f"/api/orders/{order['id']}/items/{p['order_item_id']}/prepare", json={"chef_id": 1})
    assert res.status_code == 400


def test_wrong_preparer_type_rejected(client, place_order):
    order = place_order([{"menu_item_id": 6, "quantity": 1}])  # a drink
    client.post(f"/api/orders/{order['id']}/assign", json={"waiter_id": 1})
    p = order["preparations"][0]
    res = client.post(f"/api/orders/{order['id']}/items/{p['order_item_id']}/prepare", json={"chef_id": 1})
    assert res.status_code == 400


def test_cancel_rules(client, place_order):
    order = place_order()
    assert client.post(f"/api/orders/{order['id']}/cancel").json()["status"] == "cancelled"

    started = place_order()
    client.post(f"/api/orders/{started['id']}/assign", json={"waiter_id": 1})
    food = next(p for p in started["preparations"] if p["menu_item"]["item_type"] == "food")
    client.post(f"/api/orders/{started['id']}/items/{food['order_item_id']}/prepare", json={"chef_id": 1})
    assert client.post(f"/api/orders/{started['id']}/cancel").status_code == 400


def test_cannot_reassign_paid_order(client, place_order, serve_order):
    order = serve_order(place_order())
    client.post(f"/api/orders/{order['id']}/pay")
    assert client.post(f"/api/orders/{order['id']}/assign", json={"waiter_id": 2}).status_code == 400


def test_sold_out_item_cannot_be_ordered(client):
    client.patch("/api/menu/9", json={"availability_status": "sold_out"})
    try:
        res = client.post("/api/orders", json={
            "table_number": 1,
            "customer": {"first_name": "A", "last_name": "B"},
            "items": [{"menu_item_id": 9, "quantity": 1}],
        })
        assert res.status_code == 400
        assert "sold out" in res.json()["detail"]
    finally:
        client.patch("/api/menu/9", json={"availability_status": "available"})


def test_rating_only_after_served(client, place_order, serve_order):
    order = place_order()
    assert client.post(f"/api/orders/{order['id']}/rating", json={"rating_value": 5}).status_code == 400
    serve_order(order)
    res = client.post(f"/api/orders/{order['id']}/rating", json={"rating_value": 4, "comment": "lovely"})
    assert res.json()["rating"]["rating_value"] == 4
    assert client.post(f"/api/orders/{order['id']}/rating", json={"rating_value": 5}).status_code == 400


def test_complaint_and_resolution(client, place_order, serve_order):
    order = serve_order(place_order())
    filed = client.post(f"/api/orders/{order['id']}/complaint", json={"description": "Soup was cold"}).json()
    complaint = filed["complaint"]
    assert complaint["status"] == "open"

    resolved = client.post(f"/api/complaints/{complaint['id']}/resolve", json={"resolution_note": "Reheated, drink on us"}).json()
    assert resolved["complaint"]["status"] == "resolved"
    assert resolved["complaint"]["resolution_note"] == "Reheated, drink on us"
    assert client.post(f"/api/complaints/{complaint['id']}/resolve", json={"resolution_note": "again"}).status_code == 400


def test_fetch_orders_by_ids(client, place_order):
    a, b = place_order(), place_order()
    got = client.get(f"/api/orders?ids={a['id']},{b['id']},999999").json()
    assert {o["id"] for o in got} == {a["id"], b["id"]}
