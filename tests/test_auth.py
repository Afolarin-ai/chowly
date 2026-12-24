"""Staff sign-in: staff routes need it, guest routes must keep working without it."""
import time

import pytest
from fastapi.routing import APIRoute

from app import auth
from app.main import app
from conftest import STAFF_PASSWORD, tokens_header

# Every route, by (method, path), sorted into who may call it. Paths are the
# route templates, so a new route that isn't listed here fails
# test_every_route_is_classified until someone decides which side it's on.
STAFF_ROUTES = {
    ("POST", "/api/menu"),
    ("PATCH", "/api/menu/{item_id}"),
    ("POST", "/api/menu/{item_id}/toggle-availability"),
    ("GET", "/api/staff"),
    ("GET", "/api/stats/today"),
    ("GET", "/api/analytics"),
    ("GET", "/api/orders/export.csv"),
    ("POST", "/api/orders/{order_id}/assign"),
    ("POST", "/api/orders/{order_id}/items/{order_item_id}/prepare"),
    ("POST", "/api/orders/{order_id}/serve"),
    ("POST", "/api/complaints/{complaint_id}/resolve"),
    ("POST", "/api/service-requests/{request_id}/acknowledge"),
    ("POST", "/api/service-requests/{request_id}/resolve"),
    ("GET", "/api/qr/{table_number}"),
    ("GET", "/qr"),
}
# Open to guests only when filtered to their own orders / their own table.
SHARED_ROUTES = {
    ("GET", "/api/orders"),            # staff: all orders; guest: ?ids=...
    ("GET", "/api/service-requests"),  # staff: every table; guest: ?table_number=...
}
GUEST_ROUTES = {
    ("GET", "/"),
    ("GET", "/api/menu"),
    ("GET", "/api/recommendations"),
    ("POST", "/api/orders"),
    ("GET", "/api/orders/{order_id}"),
    ("POST", "/api/orders/{order_id}/cancel"),
    ("POST", "/api/orders/{order_id}/pay"),
    ("POST", "/api/orders/{order_id}/complaint"),
    ("POST", "/api/orders/{order_id}/rating"),
    ("POST", "/api/service-requests"),
    ("GET", "/api/auth/me"),
    ("POST", "/api/auth/login"),
    ("POST", "/api/auth/logout"),
}

# A concrete request for each staff route. Ids don't need to exist: the
# sign-in check runs before the route looks anything up or validates the body.
STAFF_REQUESTS = [
    ("POST", "/api/menu"),
    ("PATCH", "/api/menu/1"),
    ("POST", "/api/menu/1/toggle-availability"),
    ("GET", "/api/staff"),
    ("GET", "/api/stats/today"),
    ("GET", "/api/analytics"),
    ("GET", "/api/orders/export.csv"),
    ("POST", "/api/orders/1/assign"),
    ("POST", "/api/orders/1/items/1/prepare"),
    ("POST", "/api/orders/1/serve"),
    ("POST", "/api/complaints/1/resolve"),
    ("POST", "/api/service-requests/1/acknowledge"),
    ("POST", "/api/service-requests/1/resolve"),
    ("GET", "/api/qr/1"),
    ("GET", "/qr"),
    ("GET", "/api/orders"),
    ("GET", "/api/service-requests"),
    ("GET", "/api/service-requests?include_resolved=true"),
]


def test_every_route_is_classified():
    routes = {(m, r.path) for r in app.routes if isinstance(r, APIRoute) for m in r.methods}
    classified = STAFF_ROUTES | SHARED_ROUTES | GUEST_ROUTES
    assert routes - classified == set(), "new route: add it to STAFF_ROUTES or GUEST_ROUTES"
    assert classified - routes == set(), "stale entry in the route lists"


def test_staff_requests_cover_every_staff_route():
    def template(path):
        return next(
            r.path for r in app.routes
            if isinstance(r, APIRoute) and r.path_regex.match(path.split("?")[0])
        )
    covered = {(m, template(p)) for m, p in STAFF_REQUESTS}
    assert covered == STAFF_ROUTES | SHARED_ROUTES


@pytest.mark.parametrize("method,path", STAFF_REQUESTS)
def test_staff_routes_reject_guests(guest, method, path):
    res = guest.request(method, path, json={})
    assert res.status_code == 401, res.text


@pytest.mark.parametrize("method,path", STAFF_REQUESTS)
def test_staff_routes_reject_a_forged_cookie(guest, method, path):
    guest.cookies.set(auth.COOKIE_NAME, f"{int(time.time()) + 3600}.{'0' * 64}")
    assert guest.request(method, path, json={}).status_code == 401


def test_staff_reads_work_when_signed_in(client):
    for path in ["/api/orders", "/api/service-requests", "/api/staff", "/api/stats/today",
                 "/api/analytics", "/api/orders/export.csv", "/api/qr/1", "/qr"]:
        assert client.get(path).status_code == 200, path


def test_qr_sheet_shows_a_page_not_json_when_signed_out(guest):
    res = guest.get("/qr")
    assert res.status_code == 401
    assert res.headers["content-type"].startswith("text/html")
    assert "/#manager" in res.text


# ---------- sign-in itself ----------
def test_sign_in_sets_an_httponly_cookie_and_sign_out_clears_it(guest):
    assert guest.get("/api/auth/me").json() == {"staff": False, "configured": True}

    res = guest.post("/api/auth/login", json={"password": STAFF_PASSWORD})
    assert res.status_code == 200
    set_cookie = res.headers["set-cookie"].lower()
    assert "httponly" in set_cookie and "samesite=lax" in set_cookie
    assert "secure" not in set_cookie  # plain-HTTP test server
    assert guest.get("/api/auth/me").json()["staff"] is True
    assert guest.get("/api/orders").status_code == 200

    guest.post("/api/auth/logout")
    assert guest.get("/api/auth/me").json()["staff"] is False
    assert guest.get("/api/orders").status_code == 401


def test_cookie_is_secure_behind_an_https_proxy(guest):
    res = guest.post("/api/auth/login", json={"password": STAFF_PASSWORD},
                     headers={"x-forwarded-proto": "https"})
    assert "secure" in res.headers["set-cookie"].lower()


def test_wrong_password_is_refused(guest):
    for pw in ["", "nope", STAFF_PASSWORD + "x", STAFF_PASSWORD.upper()]:
        res = guest.post("/api/auth/login", json={"password": pw})
        assert res.status_code == 401
        assert "set-cookie" not in res.headers
    assert guest.get("/api/orders").status_code == 401


def test_expired_session_is_refused():
    token = auth.issue_token(now=time.time() - auth.SESSION_SECONDS - 1)
    assert not auth.token_is_valid(token)
    assert auth.token_is_valid(auth.issue_token())
    for bad in [None, "", "garbage", "123", "abc.def"]:
        assert not auth.token_is_valid(bad)


def test_changing_the_password_signs_everyone_out(guest, monkeypatch):
    guest.post("/api/auth/login", json={"password": STAFF_PASSWORD})
    assert guest.get("/api/orders").status_code == 200
    monkeypatch.setenv("STAFF_PASSWORD", "a-new-password")
    assert guest.get("/api/orders").status_code == 401


def test_no_password_configured_locks_staff_out(guest, monkeypatch):
    monkeypatch.delenv("STAFF_PASSWORD")
    assert guest.get("/api/auth/me").json() == {"staff": False, "configured": False}
    assert guest.post("/api/auth/login", json={"password": ""}).status_code == 503
    assert guest.post("/api/auth/login", json={"password": "anything"}).status_code == 503
    assert guest.get("/api/orders").status_code == 401


# ---------- the guest flow still needs no sign-in ----------
def test_guest_flow_works_without_signing_in(guest, client):
    # browse
    menu = guest.get("/api/menu").json()
    assert len(menu) >= 10
    assert guest.get("/api/recommendations?item_ids=2").status_code == 200

    # order
    res = guest.post("/api/orders", json={
        "table_number": 11,
        "customer": {"first_name": "No", "last_name": "Login"},
        "items": [{"menu_item_id": 1, "quantity": 1}, {"menu_item_id": 6, "quantity": 1}],
    })
    assert res.status_code == 200, res.text
    order = res.json()
    oid = order["id"]
    guest.headers.update(tokens_header(order))  # the phone keeps the token

    # ask for service and track it, and track the order
    assert guest.post("/api/service-requests", json={"table_number": 11, "kind": "water"}).status_code == 200
    mine = guest.get("/api/service-requests?table_number=11").json()
    assert [r["kind"] for r in mine] == ["water"]
    assert guest.get(f"/api/orders?ids={oid}").json()[0]["id"] == oid
    assert guest.get(f"/api/orders/{oid}").json()["status"] == "placed"

    # staff run it (signed in)
    assert client.post(f"/api/orders/{oid}/assign", json={"waiter_id": 1}).status_code == 200
    for p in order["preparations"]:
        body = {"chef_id": 1} if p["menu_item"]["item_type"] == "food" else {"bartender_id": 1}
        assert client.post(f"/api/orders/{oid}/items/{p['order_item_id']}/prepare", json=body).status_code == 200
    assert client.post(f"/api/orders/{oid}/serve").status_code == 200

    # pay, rate, complain
    paid = guest.post(f"/api/orders/{oid}/pay", json={"payment_method": "card", "tip_amount": 100})
    assert paid.status_code == 200 and paid.json()["status"] == "paid"
    assert guest.post(f"/api/orders/{oid}/rating", json={"rating_value": 4}).status_code == 200
    assert guest.post(f"/api/orders/{oid}/complaint", json={"description": "Cold zobo"}).status_code == 200
    assert guest.get(f"/api/orders?ids={oid}").json()[0]["complaint"]["description"] == "Cold zobo"


def test_guest_can_cancel_without_signing_in(guest, place_order):
    order = place_order()
    res = guest.post(f"/api/orders/{order['id']}/cancel", headers=tokens_header(order))
    assert res.status_code == 200 and res.json()["status"] == "cancelled"


def test_index_page_is_open(guest):
    assert guest.get("/").status_code == 200


def test_guests_never_see_customer_phone_numbers(guest, client):
    # Order ids are sequential, so a guest could look up someone else's order;
    # make sure that doesn't hand out contact details.
    res = guest.post("/api/orders", json={
        "table_number": 12,
        "customer": {"first_name": "Has", "last_name": "Phone", "phone_number": "08012345678"},
        "items": [{"menu_item_id": 1, "quantity": 1}],
    })
    oid = res.json()["id"]
    guest.headers.update(tokens_header(res.json()))
    assert res.json()["customer"]["phone_number"] is None
    assert guest.get(f"/api/orders/{oid}").json()["customer"]["phone_number"] is None
    assert guest.get(f"/api/orders?ids={oid}").json()[0]["customer"]["phone_number"] is None
    assert guest.post(f"/api/orders/{oid}/cancel").json()["customer"]["phone_number"] is None

    # staff still see it
    assert client.get(f"/api/orders/{oid}").json()["customer"]["phone_number"] == "08012345678"
    assert client.get(f"/api/orders?ids={oid}").json()[0]["customer"]["phone_number"] == "08012345678"


# ---------- per-order tokens: knowing an order id isn't enough ----------
GUEST_ORDER_CALLS = [
    ("GET", "/api/orders/{id}", None),
    ("POST", "/api/orders/{id}/cancel", None),
    ("POST", "/api/orders/{id}/pay", {"payment_method": "card"}),
    ("POST", "/api/orders/{id}/rating", {"rating_value": 1}),
    ("POST", "/api/orders/{id}/complaint", {"description": "Not mine"}),
]


def test_only_placing_an_order_returns_its_token(guest, client, place_order):
    order = place_order()
    assert len(order["guest_token"]) >= 24
    assert "guest_token" not in client.get(f"/api/orders/{order['id']}").json()
    assert "guest_token" not in client.get("/api/orders").json()[0]
    got = guest.get(f"/api/orders?ids={order['id']}", headers=tokens_header(order)).json()
    assert "guest_token" not in got[0]
    assert "guest_token" not in client.get("/api/orders/export.csv?days=1").text.splitlines()[0]


@pytest.mark.parametrize("method,path,body", GUEST_ORDER_CALLS)
def test_guest_order_routes_need_the_token(guest, place_order, serve_order, method, path, body):
    placed = place_order()
    order = serve_order(placed)  # served, so pay and rate would otherwise succeed
    other = place_order()
    url = path.format(id=order["id"])
    for headers in [
        {},                                                         # no token
        {"X-Order-Tokens": f"{order['id']}.not-the-token"},        # wrong token
        {"X-Order-Tokens": f"{order['id']}.{other['guest_token']}"},  # another order's token
        tokens_header(other),                                        # a token for a different order
        {"X-Order-Tokens": "garbage,,..,abc.def"},                   # malformed
    ]:
        res = guest.request(method, url, json=body, headers=headers)
        assert res.status_code == 404, (headers, res.text)
    # nothing changed
    assert guest.get(f"/api/orders/{order['id']}", headers=tokens_header(placed)).json()["status"] == "served"


def test_list_returns_only_orders_whose_tokens_were_sent(guest, place_order):
    a, b, c = place_order(), place_order(), place_order()
    ids = f"{a['id']},{b['id']},{c['id']}"
    assert guest.get(f"/api/orders?ids={ids}").json() == []
    got = guest.get(f"/api/orders?ids={ids}", headers=tokens_header(a, c)).json()
    assert sorted(o["id"] for o in got) == sorted([a["id"], c["id"]])


def test_staff_need_no_token(client, place_order):
    order = place_order()
    assert client.get(f"/api/orders/{order['id']}").status_code == 200
    assert client.post(f"/api/orders/{order['id']}/cancel").status_code == 200


def test_orders_from_before_tokens_are_staff_only(guest, client, place_order):
    from app.database import SessionLocal
    from app import models

    order = place_order()
    with SessionLocal() as db:
        db.get(models.Order, order["id"]).guest_token = None
        db.commit()
    assert guest.get(f"/api/orders/{order['id']}", headers=tokens_header(order)).status_code == 404
    assert guest.get(f"/api/orders/{order['id']}", headers={"X-Order-Tokens": f"{order['id']}."}).status_code == 404
    assert client.get(f"/api/orders/{order['id']}").status_code == 200


def test_non_ascii_tokens_are_refused_not_crashed(guest, place_order):
    order = place_order()
    weird = f"{order['id']}.caf\xe9".encode("latin-1")
    assert guest.get(f"/api/orders/{order['id']}", headers={"X-Order-Tokens": weird}).status_code == 404
    cookie = f"{auth.COOKIE_NAME}=9999999999.caf\xe9".encode("latin-1")
    assert guest.get("/api/orders", headers={"Cookie": cookie}).status_code == 401
