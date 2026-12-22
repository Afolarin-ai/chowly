"""Diners act only on orders they placed.

Order ids are sequential, so the id alone proves nothing. Placing an order
returns a random guest_token; every guest route that takes an order id asks
for it (the X-Order-Token header, or `tokens=` alongside `ids=`). A missing
or wrong token looks exactly like an order that doesn't exist. Signed-in
staff don't need tokens.
"""
import pytest

from app import models
from app.database import SessionLocal

GUEST_ACTIONS = [
    ("cancel", None),
    ("pay", {"payment_method": "card", "tip_amount": 0}),
    ("rating", {"rating_value": 1, "comment": "not mine"}),
    ("complaint", {"description": "not mine either"}),
]


def place_as_guest(guest, table=7, name=("Ada", "Owner")):
    res = guest.post("/api/orders", json={
        "table_number": table,
        "customer": {"first_name": name[0], "last_name": name[1]},
        "items": [{"menu_item_id": 1, "quantity": 1}, {"menu_item_id": 6, "quantity": 1}],
    })
    assert res.status_code == 200, res.text
    return res.json()


def mine(order):
    return {"X-Order-Token": order["guest_token"]}


# ---------- the token itself ----------
def test_placing_an_order_returns_a_fresh_random_token(guest):
    a, b = place_as_guest(guest), place_as_guest(guest)
    assert len(a["guest_token"]) >= 20 and a["guest_token"] != b["guest_token"]


def test_the_token_is_only_ever_in_the_place_order_response(guest, client, serve_order):
    order = place_as_guest(guest)
    oid = order["id"]
    responses = [
        guest.get(f"/api/orders/{oid}", headers=mine(order)).json(),
        *guest.get(f"/api/orders?ids={oid}&tokens={order['guest_token']}").json(),
        client.get(f"/api/orders/{oid}").json(),
        *client.get(f"/api/orders?ids={oid}").json(),
        *[o for o in client.get("/api/orders").json() if o["id"] == oid],
    ]
    serve_order(order)
    responses.append(guest.post(f"/api/orders/{oid}/pay", headers=mine(order)).json())
    responses.append(guest.post(f"/api/orders/{oid}/rating", json={"rating_value": 5}, headers=mine(order)).json())
    assert len(responses) == 7
    for body in responses:
        assert body["id"] == oid
        assert "guest_token" not in body


# ---------- another diner, guessing ids ----------
@pytest.mark.parametrize("headers", [
    {},
    {"X-Order-Token": ""},
    {"X-Order-Token": "not-the-token"},
])
def test_a_guest_cannot_read_someone_elses_order(guest, headers):
    order = place_as_guest(guest)
    res = guest.get(f"/api/orders/{order['id']}", headers=headers)
    assert res.status_code == 404
    assert res.json() == {"detail": "Order not found"}


def test_one_orders_token_does_not_open_another(guest):
    victim, mallory = place_as_guest(guest, name=("Vic", "Tim")), place_as_guest(guest, name=("Mal", "Lory"))
    assert guest.get(f"/api/orders/{victim['id']}", headers=mine(mallory)).status_code == 404
    assert guest.post(f"/api/orders/{victim['id']}/cancel", headers=mine(mallory)).status_code == 404


def test_listing_by_ids_returns_only_orders_with_the_right_token(guest):
    a, b, other = place_as_guest(guest), place_as_guest(guest), place_as_guest(guest, name=("Some", "One"))

    def ids(url):
        res = guest.get(url)
        assert res.status_code == 200, res.text
        return sorted(o["id"] for o in res.json())

    # no tokens at all: nothing, just as if those orders didn't exist
    assert ids(f"/api/orders?ids={a['id']},{other['id']}") == []
    # tokens line up with ids by position
    assert ids(f"/api/orders?ids={a['id']},{b['id']}&tokens={a['guest_token']},{b['guest_token']}") == sorted([a["id"], b["id"]])
    # someone else's order slipped into the list is dropped, yours stay
    assert ids(f"/api/orders?ids={a['id']},{other['id']}&tokens={a['guest_token']},wrong") == [a["id"]]
    assert ids(f"/api/orders?ids={other['id']},{a['id']}&tokens=,{a['guest_token']}") == [a["id"]]
    # swapping tokens between ids doesn't work
    assert ids(f"/api/orders?ids={a['id']},{b['id']}&tokens={b['guest_token']},{a['guest_token']}") == []
    # more ids than tokens: the extras are dropped
    assert ids(f"/api/orders?ids={a['id']},{b['id']}&tokens={a['guest_token']}") == [a["id"]]


@pytest.mark.parametrize("action,body", GUEST_ACTIONS)
@pytest.mark.parametrize("headers", [{}, {"X-Order-Token": "guess"}])
def test_a_guest_cannot_change_someone_elses_order(guest, client, serve_order, action, body, headers):
    order = place_as_guest(guest)
    if action != "cancel":
        serve_order(order)  # so the action would otherwise be allowed
    before = client.get(f"/api/orders/{order['id']}").json()

    res = guest.post(f"/api/orders/{order['id']}/{action}", json=body, headers=headers)
    assert res.status_code == 404, res.text

    after = client.get(f"/api/orders/{order['id']}").json()
    assert after == before, "the order must be untouched"


def test_a_stranger_learns_nothing_about_an_orders_state(guest):
    # Refusals from the order's own rules ("can't pay before it's served")
    # would tell a stranger the order exists and what state it's in.
    order = place_as_guest(guest)
    res = guest.post(f"/api/orders/{order['id']}/pay")
    assert res.status_code == 404
    assert guest.post("/api/orders/999999/pay").json() == res.json()


def test_orders_from_before_tokens_existed_are_staff_only(guest, client, place_order):
    order = place_order()
    with SessionLocal() as db:
        db.get(models.Order, order["id"]).guest_token = None
        db.commit()
    oid = order["id"]
    for headers in [{}, {"X-Order-Token": ""}, mine(order)]:
        assert guest.get(f"/api/orders/{oid}", headers=headers).status_code == 404
    assert guest.get(f"/api/orders?ids={oid}&tokens=").json() == []
    assert client.get(f"/api/orders/{oid}").status_code == 200
    assert client.post(f"/api/orders/{oid}/cancel").json()["status"] == "cancelled"


# ---------- the owner, with the token ----------
def test_the_owner_can_do_everything_with_their_token(guest, client, serve_order):
    order = place_as_guest(guest)
    oid = order["id"]
    assert guest.get(f"/api/orders/{oid}", headers=mine(order)).json()["status"] == "placed"
    serve_order(order)
    assert guest.post(f"/api/orders/{oid}/pay", json={"payment_method": "cash", "tip_amount": 50},
                      headers=mine(order)).json()["status"] == "paid"
    assert guest.post(f"/api/orders/{oid}/rating", json={"rating_value": 5}, headers=mine(order)).status_code == 200
    assert guest.post(f"/api/orders/{oid}/complaint", json={"description": "Too good"},
                      headers=mine(order)).status_code == 200

    other = place_as_guest(guest)
    assert guest.post(f"/api/orders/{other['id']}/cancel", headers=mine(other)).json()["status"] == "cancelled"


def test_the_owners_ordinary_rules_still_apply(guest, client, serve_order):
    order = place_as_guest(guest)
    res = guest.post(f"/api/orders/{order['id']}/pay", headers=mine(order))
    assert res.status_code == 400 and "served" in res.json()["detail"]


# ---------- staff need no token ----------
def test_staff_act_on_any_order_without_a_token(guest, client, serve_order):
    to_cancel = place_as_guest(guest)
    assert client.get(f"/api/orders/{to_cancel['id']}").status_code == 200
    assert [o["id"] for o in client.get(f"/api/orders?ids={to_cancel['id']}").json()] == [to_cancel["id"]]
    assert client.post(f"/api/orders/{to_cancel['id']}/cancel").json()["status"] == "cancelled"

    to_pay = place_as_guest(guest)
    serve_order(to_pay)
    assert client.post(f"/api/orders/{to_pay['id']}/pay", json={"payment_method": "card"}).json()["status"] == "paid"
    assert client.post(f"/api/orders/{to_pay['id']}/rating", json={"rating_value": 3}).status_code == 200
    assert client.post(f"/api/orders/{to_pay['id']}/complaint", json={"description": "Noted by staff"}).status_code == 200


def test_staff_ignore_a_wrong_token(client, guest):
    order = place_as_guest(guest)
    assert client.get(f"/api/orders/{order['id']}", headers={"X-Order-Token": "nonsense"}).status_code == 200
