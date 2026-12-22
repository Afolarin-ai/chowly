import csv
import hmac
import io
import secrets
from datetime import datetime, date, timedelta
from pathlib import Path
from typing import Annotated, Optional

import qrcode
from fastapi import FastAPI, Depends, HTTPException, Request, Body, Header, Query
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, StreamingResponse, HTMLResponse, JSONResponse
from sqlalchemy import func
from sqlalchemy.orm import Session, joinedload

from . import auth, models, schemas, insights
from .database import get_db
from .seed import seed

app = FastAPI(title="Chowly")

# Creates tables, adds any new columns to an existing database, seeds once.
seed()

STATIC_DIR = Path(__file__).parent / "static"

# Add to a route's decorator to make it staff-only. Guest routes (menu,
# placing/cancelling/paying/rating/complaining about your own order, asking
# for service) stay open: diners never sign in.
STAFF = [Depends(auth.require_staff)]

# Diners never sign in, so "your own order" is proven with the random token
# returned once, when the order is placed. Guest routes that take an order id
# read it from this header; signed-in staff don't need it.
OrderToken = Annotated[Optional[str], Header(alias="X-Order-Token", description=(
    "The guest_token from the POST /api/orders response. Not needed when signed in as staff."
))]

PAYMENT_METHOD_LABELS = {
    "card": "Card (pretend)",
    "transfer": "Bank transfer (pretend)",
    "cash": "Cash (pretend)",
}


def get_restaurant(db: Session) -> models.Restaurant:
    # This build serves a single restaurant, seeded once at startup.
    restaurant = db.query(models.Restaurant).first()
    if not restaurant:
        raise HTTPException(500, "Restaurant has not been seeded")
    return restaurant


def order_query(db: Session):
    return db.query(models.Order).options(
        joinedload(models.Order.customer),
        joinedload(models.Order.waiter),
        joinedload(models.Order.items).joinedload(models.OrderItem.menu_item),
        joinedload(models.Order.preparations).joinedload(models.OrderPreparation.menu_item),
        joinedload(models.Order.preparations).joinedload(models.OrderPreparation.chef),
        joinedload(models.Order.preparations).joinedload(models.OrderPreparation.bartender),
        joinedload(models.Order.complaint),
        joinedload(models.Order.rating),
        joinedload(models.Order.payment),
    )


def load_orders(db: Session, *filters) -> list[models.Order]:
    orders = order_query(db).filter(*filters).order_by(models.Order.id.desc()).all()
    insights.annotate_predicted_waits(db, orders)
    return orders


def load_order(db: Session, order_id: int) -> models.Order:
    orders = load_orders(db, models.Order.id == order_id)
    if not orders:
        raise HTTPException(404, "Order not found")
    return orders[0]


def token_matches(order: models.Order, token: Optional[str]) -> bool:
    if not token or not order.guest_token:
        return False
    return hmac.compare_digest(token.encode(), order.guest_token.encode())


def check_order_access(request: Request, order: models.Order, token: Optional[str]) -> None:
    """Guests may act only on orders they placed, shown by the order's token.
    A missing or wrong token gets the same 404 as an order that doesn't
    exist, so guessing ids tells a guest nothing."""
    if not auth.is_staff(request) and not token_matches(order, token):
        raise HTTPException(404, "Order not found")


def guest_order_or_404(db: Session, request: Request, order_id: int, token: Optional[str]) -> models.Order:
    order = get_or_404(db, models.Order, order_id, "Order")
    check_order_access(request, order, token)
    return order


def for_viewer(request: Request, result, schema=schemas.OrderOut):
    """Order(s) as the caller may see them. Only signed-in staff get the
    customer's phone number: a guest has no need for it."""
    if auth.is_staff(request):
        return result

    def redact(order):
        out = schema.model_validate(order)
        out.customer.phone_number = None
        return out

    return [redact(o) for o in result] if isinstance(result, list) else redact(result)


def get_or_404(db: Session, model, obj_id: int, label: str):
    obj = db.get(model, obj_id)
    if not obj:
        raise HTTPException(404, f"{label} not found")
    return obj


# ---------------------------------------------------------------------------
# Staff sign-in
# ---------------------------------------------------------------------------
@app.get("/api/auth/me")
def auth_me(request: Request):
    return {"staff": auth.is_staff(request), "configured": auth.is_configured()}


@app.post("/api/auth/login")
def auth_login(payload: schemas.StaffLogin, request: Request):
    if not auth.is_configured():
        raise HTTPException(503, "Staff sign-in isn't set up on this server. Set the STAFF_PASSWORD environment variable and restart.")
    if not auth.check_password(payload.password):
        raise HTTPException(401, "That password isn't right")
    response = JSONResponse({"staff": True, "configured": True})
    auth.set_session_cookie(response, request)
    return response


@app.post("/api/auth/logout")
def auth_logout():
    response = JSONResponse({"staff": False, "configured": auth.is_configured()})
    auth.clear_session_cookie(response)
    return response


# ---------------------------------------------------------------------------
# Menu
# ---------------------------------------------------------------------------
def menu_item_detail(item: models.MenuItem, counts: dict[int, int], popular_ids: set[int], learned: dict[int, float] | None = None):
    return schemas.MenuItemDetailOut(
        id=item.id,
        item_name=item.item_name,
        item_type=item.item_type,
        price=item.price,
        prep_time_minutes=item.prep_time_minutes,
        availability_status=item.availability_status,
        description=item.description,
        tags=item.tag_list,
        orders_30d=counts.get(item.id, 0),
        is_popular=item.id in popular_ids,
        learned_prep_minutes=round(learned[item.id], 1) if learned and item.id in learned else None,
    )


@app.get("/api/menu", response_model=list[schemas.MenuItemDetailOut])
def get_menu(db: Session = Depends(get_db)):
    restaurant = get_restaurant(db)
    menu = db.query(models.Menu).filter(models.Menu.restaurant_id == restaurant.id).first()
    if not menu:
        return []
    counts = insights.popularity(db)
    # "Popular" = the top 3 sellers of the last 30 days that sold at least 3.
    popular_ids = {i for i, c in sorted(counts.items(), key=lambda kv: -kv[1])[:3] if c >= 3}
    learned = insights.learned_prep_minutes(db)
    items = sorted(menu.items, key=lambda m: m.id)
    return [menu_item_detail(i, counts, popular_ids, learned) for i in items]


def _clean_tags(tags: list[str]) -> str:
    seen = []
    for t in tags:
        t = t.strip().lower()
        if t and t not in seen:
            seen.append(t)
    return ",".join(seen[:6])


@app.post("/api/menu", response_model=schemas.MenuItemDetailOut, status_code=201, dependencies=STAFF)
def create_menu_item(payload: schemas.MenuItemCreate, db: Session = Depends(get_db)):
    restaurant = get_restaurant(db)
    menu = db.query(models.Menu).filter(models.Menu.restaurant_id == restaurant.id).first()
    name = payload.item_name.strip()
    if db.query(models.MenuItem).filter(func.lower(models.MenuItem.item_name) == name.lower()).first():
        raise HTTPException(400, f"There's already a menu item called {name}")
    item = models.MenuItem(
        menu_id=menu.id,
        item_name=name,
        item_type=payload.item_type,
        price=payload.price,
        prep_time_minutes=payload.prep_time_minutes,
        description=(payload.description or "").strip() or None,
        tags=_clean_tags(payload.tags),
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return menu_item_detail(item, {}, set())


@app.patch("/api/menu/{item_id}", response_model=schemas.MenuItemDetailOut, dependencies=STAFF)
def update_menu_item(item_id: int, payload: schemas.MenuItemUpdate, db: Session = Depends(get_db)):
    item = get_or_404(db, models.MenuItem, item_id, "Menu item")
    data = payload.model_dump(exclude_unset=True)
    if "item_name" in data:
        name = data["item_name"].strip()
        clash = db.query(models.MenuItem).filter(
            func.lower(models.MenuItem.item_name) == name.lower(), models.MenuItem.id != item.id
        ).first()
        if clash:
            raise HTTPException(400, f"There's already a menu item called {name}")
        item.item_name = name
    for field in ("price", "prep_time_minutes", "availability_status"):
        if field in data and data[field] is not None:
            setattr(item, field, data[field])
    if "description" in data:
        item.description = (data["description"] or "").strip() or None
    if "tags" in data and data["tags"] is not None:
        item.tags = _clean_tags(data["tags"])
    db.commit()
    db.refresh(item)
    return menu_item_detail(item, insights.popularity(db), set())


@app.post("/api/menu/{item_id}/toggle-availability", response_model=schemas.MenuItemOut, dependencies=STAFF)
def toggle_availability(item_id: int, db: Session = Depends(get_db)):
    """86 / un-86 a menu item. A staff-facing action — customers only ever
    see the resulting list, they don't call this directly."""
    item = get_or_404(db, models.MenuItem, item_id, "Menu item")
    item.availability_status = (
        models.AvailabilityStatus.sold_out.value
        if item.availability_status == models.AvailabilityStatus.available.value
        else models.AvailabilityStatus.available.value
    )
    db.commit()
    db.refresh(item)
    return item


@app.get("/api/recommendations", response_model=list[schemas.Recommendation])
def recommendations(item_ids: str = "", limit: int = Query(3, ge=1, le=6), db: Session = Depends(get_db)):
    """'Pairs well with' suggestions for a cart. `item_ids` is comma-separated."""
    try:
        ids = [int(x) for x in item_ids.split(",") if x.strip()]
    except ValueError:
        raise HTTPException(400, "item_ids must be a comma-separated list of numbers")
    return insights.recommend(db, ids, limit)


# ---------------------------------------------------------------------------
# Staff
# ---------------------------------------------------------------------------
@app.get("/api/staff", dependencies=STAFF)
def get_staff(db: Session = Depends(get_db)):
    restaurant = get_restaurant(db)
    waiters = db.query(models.Waiter).filter(models.Waiter.restaurant_id == restaurant.id).all()
    chefs = db.query(models.Chef).filter(models.Chef.restaurant_id == restaurant.id).all()
    bartenders = db.query(models.Bartender).filter(models.Bartender.restaurant_id == restaurant.id).all()
    return {
        "waiters": [schemas.WaiterOut.model_validate(w) for w in waiters],
        "chefs": [schemas.ChefOut.model_validate(c) for c in chefs],
        "bartenders": [schemas.BartenderOut.model_validate(b) for b in bartenders],
    }


# ---------------------------------------------------------------------------
# Stats & analytics
# ---------------------------------------------------------------------------
@app.get("/api/stats/today", dependencies=STAFF)
def stats_today(db: Session = Depends(get_db)):
    """A small snapshot for the floor view — revenue, order count, top
    seller and average rating, all scoped to today."""
    today = date.today()

    revenue_today = (
        db.query(func.coalesce(func.sum(models.Payment.amount), 0.0))
        .join(models.Order, models.Payment.order_id == models.Order.id)
        .filter(models.Order.order_date == today)
        .scalar()
    )

    orders_today = (
        db.query(func.count(models.Order.id))
        .filter(models.Order.order_date == today, models.Order.status != models.OrderStatus.cancelled)
        .scalar()
    )

    top_item_row = (
        db.query(models.MenuItem.item_name, func.sum(models.OrderItem.quantity).label("qty"))
        .join(models.OrderItem, models.OrderItem.menu_item_id == models.MenuItem.id)
        .join(models.Order, models.OrderItem.order_id == models.Order.id)
        .filter(models.Order.order_date == today, models.Order.status != models.OrderStatus.cancelled)
        .group_by(models.MenuItem.item_name)
        .order_by(func.sum(models.OrderItem.quantity).desc())
        .first()
    )

    avg_rating = (
        db.query(func.avg(models.Rating.rating_value))
        .join(models.Order, models.Rating.order_id == models.Order.id)
        .filter(models.Order.order_date == today)
        .scalar()
    )

    return {
        "revenue_today": float(revenue_today or 0),
        "orders_today": orders_today or 0,
        "top_item": top_item_row[0] if top_item_row else None,
        "top_item_quantity": int(top_item_row[1]) if top_item_row else 0,
        "average_rating": round(float(avg_rating), 1) if avg_rating is not None else None,
    }


@app.get("/api/analytics", dependencies=STAFF)
def get_analytics(
    days: int = Query(7, ge=1, le=90),
    tz_offset: int = Query(0, ge=-900, le=900),
    db: Session = Depends(get_db),
):
    data = insights.analytics(db, days=days, tz_offset_minutes=tz_offset)
    for c in data["complaints"]:
        for key in ("complaint_date", "resolved_at"):
            if c[key]:
                c[key] = schemas._as_utc_iso(c[key])
    return data


@app.get("/api/orders/export.csv", dependencies=STAFF)
def export_orders(days: int = Query(30, ge=1, le=365), db: Session = Depends(get_db)):
    since = date.today() - timedelta(days=days - 1)
    orders = order_query(db).filter(models.Order.order_date >= since).order_by(models.Order.id).all()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "order_id", "order_time_utc", "table", "customer", "waiter", "status", "items",
        "bill", "tip", "payment_method", "transaction_reference", "wait_minutes", "rating", "complaint",
    ])
    for o in orders:
        items = "; ".join(
            f"{i.quantity}x {i.menu_item.item_name}" + (f" ({i.notes})" if i.notes else "")
            for i in o.items
        )
        writer.writerow([
            o.id,
            o.order_time.isoformat(timespec="seconds") if o.order_time else "",
            o.table_number,
            f"{o.customer.first_name} {o.customer.last_name}",
            f"{o.waiter.first_name} {o.waiter.last_name}" if o.waiter else "",
            o.status.value,
            items,
            o.total_amount,
            (o.payment.tip_amount or 0) if o.payment else "",
            PAYMENT_METHOD_LABELS.get(o.payment.payment_method, o.payment.payment_method) if o.payment else "",
            o.payment.transaction_reference if o.payment else "",
            o.actual_wait_minutes if o.actual_wait_minutes is not None else "",
            o.rating.rating_value if o.rating else "",
            o.complaint.description if o.complaint else "",
        ])
    buf.seek(0)
    filename = f"chowly-orders-{since.isoformat()}-to-{date.today().isoformat()}.csv"
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Orders
# ---------------------------------------------------------------------------
@app.get("/api/orders", response_model=list[schemas.OrderOut])
def list_orders(
    request: Request,
    ids: Optional[str] = None,
    tokens: Optional[str] = None,
    db: Session = Depends(get_db),
):
    """All orders, newest first (staff only). Pass `ids=1,2,3` to fetch just
    those: the guest view uses this, without signing in, to load "your
    orders" in one request. Guests also pass `tokens=a,b,c`, each order's
    guest_token in the same position as its id; an order whose token is
    missing or wrong is left out, just as if it didn't exist."""
    if not ids:
        auth.require_staff(request)
        return load_orders(db)
    try:
        wanted = [int(x) for x in ids.split(",") if x.strip()][:50]
    except ValueError:
        raise HTTPException(400, "ids must be a comma-separated list of numbers")
    orders = load_orders(db, models.Order.id.in_(wanted))
    if auth.is_staff(request):
        return orders
    given = dict(zip(wanted, (tokens or "").split(",")))
    return for_viewer(request, [o for o in orders if token_matches(o, given.get(o.id))])


@app.get("/api/orders/{order_id}", response_model=schemas.OrderOut)
def get_order(order_id: int, request: Request, x_order_token: OrderToken = None, db: Session = Depends(get_db)):
    order = load_order(db, order_id)
    check_order_access(request, order, x_order_token)
    return for_viewer(request, order)


@app.post("/api/orders", response_model=schemas.OrderCreatedOut)
def create_order(payload: schemas.OrderCreate, request: Request, db: Session = Depends(get_db)):
    if not payload.items:
        raise HTTPException(400, "An order needs at least one item")

    restaurant = get_restaurant(db)

    menu_ids = [i.menu_item_id for i in payload.items]
    menu_items = {
        m.id: m for m in db.query(models.MenuItem).filter(models.MenuItem.id.in_(menu_ids)).all()
    }
    if len(menu_items) != len(set(menu_ids)):
        raise HTTPException(400, "One or more menu items don't exist")
    sold_out = [m.item_name for m in menu_items.values() if m.availability_status == models.AvailabilityStatus.sold_out.value]
    if sold_out:
        raise HTTPException(400, f"{', '.join(sold_out)} just sold out. Remove it from your order and try again.")

    # Get-or-create the customer. Phone is optional — when given, it's used
    # to recognize a returning customer; when not, a fresh Customer row is
    # created per order (still a real record, just without a dedupe key).
    customer = None
    if payload.customer.phone_number:
        customer = db.query(models.Customer).filter(
            models.Customer.phone_number == payload.customer.phone_number
        ).first()
    if not customer:
        customer = models.Customer(**payload.customer.model_dump())
        db.add(customer)
        db.flush()

    order = models.Order(
        customer_id=customer.id,
        restaurant_id=restaurant.id,
        table_number=payload.table_number,
        status=models.OrderStatus.placed,
        guest_token=secrets.token_urlsafe(16),
    )
    db.add(order)
    db.flush()

    for item in payload.items:
        menu_item = menu_items[item.menu_item_id]
        order_item = models.OrderItem(
            order_id=order.id,
            menu_item_id=menu_item.id,
            quantity=item.quantity,
            unit_price=menu_item.price,
            notes=(item.notes or "").strip() or None,
        )
        db.add(order_item)
        db.flush()

        db.add(models.OrderPreparation(
            order_id=order.id,
            order_item_id=order_item.id,
            menu_item_id=menu_item.id,
        ))

    db.commit()
    # The only response that carries the token: the diner's device keeps it.
    return for_viewer(request, load_order(db, order.id), schema=schemas.OrderCreatedOut)


@app.post("/api/orders/{order_id}/assign", response_model=schemas.OrderOut, dependencies=STAFF)
def assign_waiter(order_id: int, payload: schemas.AssignWaiter, db: Session = Depends(get_db)):
    order = get_or_404(db, models.Order, order_id, "Order")
    if order.status not in (models.OrderStatus.placed, models.OrderStatus.assigned):
        raise HTTPException(400, f"This order is already {order.status.value} and can't be reassigned")

    waiter = db.get(models.Waiter, payload.waiter_id)
    if not waiter:
        raise HTTPException(400, "waiter_id does not reference a known waiter")

    order.waiter_id = waiter.id
    order.status = models.OrderStatus.assigned
    db.commit()
    return load_order(db, order_id)


@app.post("/api/orders/{order_id}/items/{order_item_id}/prepare", response_model=schemas.OrderOut, dependencies=STAFF)
def record_preparation(order_id: int, order_item_id: int, payload: schemas.AssignPreparer, db: Session = Depends(get_db)):
    prep = db.query(models.OrderPreparation).filter(
        models.OrderPreparation.order_id == order_id,
        models.OrderPreparation.order_item_id == order_item_id,
    ).first()
    if not prep:
        raise HTTPException(404, "Preparation record not found for this item")
    if prep.order.status != models.OrderStatus.assigned:
        raise HTTPException(400, "A waiter needs to pick up this order before preparation is recorded")

    if prep.menu_item.item_type == models.ItemType.food:
        if not payload.chef_id:
            raise HTTPException(400, "This is a food item — chef_id is required")
        chef = db.get(models.Chef, payload.chef_id)
        if not chef:
            raise HTTPException(400, "chef_id does not reference a known chef")
        prep.chef_id = chef.id
    else:
        if not payload.bartender_id:
            raise HTTPException(400, "This is a drink item — bartender_id is required")
        bartender = db.get(models.Bartender, payload.bartender_id)
        if not bartender:
            raise HTTPException(400, "bartender_id does not reference a known bartender")
        prep.bartender_id = bartender.id

    prep.status = models.PreparationStatus.completed
    prep.preparation_end_time = datetime.utcnow()
    db.commit()
    return load_order(db, order_id)


@app.post("/api/orders/{order_id}/serve", response_model=schemas.OrderOut, dependencies=STAFF)
def mark_served(order_id: int, db: Session = Depends(get_db)):
    order = get_or_404(db, models.Order, order_id, "Order")
    if order.status != models.OrderStatus.assigned:
        raise HTTPException(400, "Order must be assigned to a waiter before it can be marked served")

    unprepared = [p for p in order.preparations if p.status != models.PreparationStatus.completed]
    if unprepared:
        raise HTTPException(400, "Every item needs a chef or bartender recorded before serving")

    order.status = models.OrderStatus.served
    order.actual_completion_time = datetime.utcnow()
    db.commit()
    return load_order(db, order_id)


@app.post("/api/orders/{order_id}/cancel", response_model=schemas.OrderOut)
def cancel_order(order_id: int, request: Request, x_order_token: OrderToken = None, db: Session = Depends(get_db)):
    """A customer can cancel while the order is still just sitting in the
    queue — either nobody has picked it up yet, or a waiter has but no
    chef/bartender has actually started on any item. Once real prep work
    has begun, it's too late: cancelling would waste food already being
    made."""
    order = guest_order_or_404(db, request, order_id, x_order_token)

    prep_started = any(p.status == models.PreparationStatus.completed for p in order.preparations)
    cancellable = order.status == models.OrderStatus.placed or (
        order.status == models.OrderStatus.assigned and not prep_started
    )
    if not cancellable:
        raise HTTPException(400, "This order can no longer be cancelled — preparation has already started")

    order.status = models.OrderStatus.cancelled
    db.commit()
    return for_viewer(request, load_order(db, order_id))


@app.post("/api/orders/{order_id}/pay", response_model=schemas.OrderOut)
def pay_order(
    order_id: int,
    request: Request,
    payload: Optional[schemas.PaymentCreate] = Body(default=None),
    x_order_token: OrderToken = None,
    db: Session = Depends(get_db),
):
    """Record a pretend payment. The body is optional so the original
    no-body call still works: it defaults to card with no tip."""
    payload = payload or schemas.PaymentCreate()
    order = guest_order_or_404(db, request, order_id, x_order_token)
    if order.payment:
        raise HTTPException(400, "Order is already paid")
    if order.status != models.OrderStatus.served:
        raise HTTPException(400, "An order can only be paid once it has been served")

    db.add(models.Payment(
        order_id=order.id,
        customer_id=order.customer_id,
        amount=order.total_amount,
        tip_amount=round(payload.tip_amount, 2),
        payment_method=payload.payment_method.value,
    ))
    order.status = models.OrderStatus.paid
    db.commit()
    return for_viewer(request, load_order(db, order_id))


@app.post("/api/orders/{order_id}/complaint", response_model=schemas.OrderOut)
def submit_complaint(order_id: int, payload: schemas.ComplaintCreate, request: Request,
                     x_order_token: OrderToken = None, db: Session = Depends(get_db)):
    order = guest_order_or_404(db, request, order_id, x_order_token)
    if order.status == models.OrderStatus.cancelled:
        raise HTTPException(400, "This order was cancelled")
    if order.complaint:
        raise HTTPException(400, "This order already has a complaint on file")

    db.add(models.Complaint(
        order_id=order.id,
        customer_id=order.customer_id,
        description=payload.description.strip(),
    ))
    db.commit()
    return for_viewer(request, load_order(db, order_id))


@app.post("/api/complaints/{complaint_id}/resolve", response_model=schemas.OrderOut, dependencies=STAFF)
def resolve_complaint(complaint_id: int, payload: schemas.ComplaintResolve, db: Session = Depends(get_db)):
    complaint = get_or_404(db, models.Complaint, complaint_id, "Complaint")
    if complaint.status == models.ComplaintStatus.resolved:
        raise HTTPException(400, "This complaint is already resolved")
    complaint.status = models.ComplaintStatus.resolved
    complaint.resolution_note = payload.resolution_note.strip()
    complaint.resolved_at = datetime.utcnow()
    db.commit()
    return load_order(db, complaint.order_id)


@app.post("/api/orders/{order_id}/rating", response_model=schemas.OrderOut)
def submit_rating(order_id: int, payload: schemas.RatingCreate, request: Request,
                  x_order_token: OrderToken = None, db: Session = Depends(get_db)):
    order = guest_order_or_404(db, request, order_id, x_order_token)
    if order.status not in (models.OrderStatus.served, models.OrderStatus.paid):
        raise HTTPException(400, "You can rate an order once it has been served")
    if order.rating:
        raise HTTPException(400, "This order already has a rating on file")

    db.add(models.Rating(
        order_id=order.id,
        customer_id=order.customer_id,
        rating_value=payload.rating_value,
        comment=(payload.comment or "").strip() or None,
    ))
    db.commit()
    return for_viewer(request, load_order(db, order_id))


# ---------------------------------------------------------------------------
# Service requests — a table asks for a waiter, the bill, water, cutlery
# ---------------------------------------------------------------------------
def service_request_query(db: Session):
    return db.query(models.ServiceRequest).options(joinedload(models.ServiceRequest.waiter))


@app.get("/api/service-requests", response_model=list[schemas.ServiceRequestOut])
def list_service_requests(
    request: Request,
    table_number: Optional[int] = None,
    include_resolved: bool = False,
    db: Session = Depends(get_db),
):
    """Open requests for every table (staff only), or for one table with
    `table_number` (the guest view, no sign-in)."""
    if table_number is None:
        auth.require_staff(request)
    q = service_request_query(db)
    if table_number is not None:
        q = q.filter(models.ServiceRequest.table_number == table_number)
    if not include_resolved:
        q = q.filter(models.ServiceRequest.status != models.ServiceRequestStatus.resolved.value)
    else:
        q = q.filter(models.ServiceRequest.created_at >= datetime.utcnow() - timedelta(hours=12))
    return q.order_by(models.ServiceRequest.created_at.asc()).all()


@app.post("/api/service-requests", response_model=schemas.ServiceRequestOut)
def create_service_request(payload: schemas.ServiceRequestCreate, db: Session = Depends(get_db)):
    # One open request per table per kind: pressing "Call waiter" five
    # times shouldn't put five alerts on the floor.
    existing = service_request_query(db).filter(
        models.ServiceRequest.table_number == payload.table_number,
        models.ServiceRequest.kind == payload.kind,
        models.ServiceRequest.status != models.ServiceRequestStatus.resolved.value,
    ).first()
    if existing:
        return existing
    req = models.ServiceRequest(
        restaurant_id=get_restaurant(db).id,
        table_number=payload.table_number,
        kind=payload.kind,
    )
    db.add(req)
    db.commit()
    return service_request_query(db).filter(models.ServiceRequest.id == req.id).first()


@app.post("/api/service-requests/{request_id}/acknowledge", response_model=schemas.ServiceRequestOut, dependencies=STAFF)
def acknowledge_service_request(request_id: int, payload: schemas.ServiceRequestAcknowledge, db: Session = Depends(get_db)):
    req = get_or_404(db, models.ServiceRequest, request_id, "Request")
    if req.status == models.ServiceRequestStatus.resolved.value:
        raise HTTPException(400, "This request is already done")
    if not db.get(models.Waiter, payload.waiter_id):
        raise HTTPException(400, "waiter_id does not reference a known waiter")
    req.status = models.ServiceRequestStatus.acknowledged.value
    req.waiter_id = payload.waiter_id
    req.acknowledged_at = datetime.utcnow()
    db.commit()
    return service_request_query(db).filter(models.ServiceRequest.id == req.id).first()


@app.post("/api/service-requests/{request_id}/resolve", response_model=schemas.ServiceRequestOut, dependencies=STAFF)
def resolve_service_request(request_id: int, db: Session = Depends(get_db)):
    req = get_or_404(db, models.ServiceRequest, request_id, "Request")
    req.status = models.ServiceRequestStatus.resolved.value
    req.resolved_at = datetime.utcnow()
    db.commit()
    return service_request_query(db).filter(models.ServiceRequest.id == req.id).first()


# ---------------------------------------------------------------------------
# Table QR codes — generated on request rather than stored, and just encode
# a link back to this same app with the table number pre-filled.
# ---------------------------------------------------------------------------
@app.get("/api/qr/{table_number}", dependencies=STAFF)
def table_qr(table_number: int, request: Request):
    base = str(request.base_url).rstrip("/")
    url = f"{base}/?table={table_number}"

    qr = qrcode.QRCode(box_size=10, border=2)
    qr.add_data(url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="#14244A", back_color="#FFFFFF")

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return StreamingResponse(buf, media_type="image/png")


@app.get("/qr", response_class=HTMLResponse)
def qr_sheet(request: Request, count: int = Query(12, ge=1, le=60)):
    if not auth.is_staff(request):
        # A browser page, so answer with a page rather than JSON.
        return HTMLResponse(SIGN_IN_FIRST_PAGE, status_code=401)
    base = str(request.base_url).rstrip("/")
    cards = "".join(
        f'<figure class="qr-card"><div class="qr-band"></div>'
        f'<img src="{base}/api/qr/{n}" alt="QR code for table {n}">'
        f'<figcaption><span>Table</span><strong>{n}</strong></figcaption>'
        f'<p>Scan to see the menu and order from your seat.</p></figure>'
        for n in range(1, count + 1)
    )
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chowly table QR codes</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wdth,wght@12..96,75..100,400..800&display=swap" rel="stylesheet">
<style>
  :root {{ --indigo:#1D3264; --cotton:#F6F1E7; --palm:#D8784F; --ink:#292B30; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:"Bricolage Grotesque",system-ui,sans-serif; background:var(--cotton); color:var(--ink); }}
  header {{ background:var(--indigo) url("/static/images/adire.svg"); background-size:120px; color:#fff; padding:40px 36px; }}
  header h1 {{ margin:0; font-size:44px; font-weight:800; font-stretch:80%; letter-spacing:-0.02em; }}
  header p {{ margin:8px 0 0; max-width:60ch; opacity:.85; }}
  .actions {{ margin-top:18px; display:flex; gap:10px; flex-wrap:wrap; }}
  .actions a, .actions button {{ font:inherit; font-weight:600; border:0; border-radius:999px; padding:10px 18px; background:var(--palm); color:var(--ink); text-decoration:none; cursor:pointer; }}
  .actions a {{ background:rgba(255,255,255,.14); color:#fff; }}
  .grid {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:20px; padding:32px 36px 60px; max-width:1200px; margin:0 auto; }}
  .qr-card {{ margin:0; background:#fff; border-radius:18px; overflow:hidden; text-align:center; break-inside:avoid; border:1px solid rgba(41,43,48,.12); }}
  .qr-band {{ height:18px; background:var(--indigo) url("/static/images/adire.svg"); background-size:60px; }}
  .qr-card img {{ width:78%; display:block; margin:16px auto 4px; }}
  figcaption {{ display:flex; align-items:baseline; justify-content:center; gap:8px; }}
  figcaption span {{ font-size:15px; }}
  figcaption strong {{ font-size:40px; font-weight:800; font-stretch:75%; color:var(--indigo); }}
  .qr-card p {{ font-size:12px; margin:2px 18px 18px; color:#5A5C63; }}
  @media print {{ header, .actions {{ display:none; }} body {{ background:#fff; }} .grid {{ padding:0; }} .qr-card {{ border:1px solid #bbb; }} }}
</style></head>
<body>
  <header>
    <h1>Table QR codes</h1>
    <p>Print this page and put one card on each table. Scanning a code opens the menu with that table already filled in.</p>
    <div class="actions"><button onclick="window.print()">Print cards</button><a href="/qr?count={min(count + 6, 60)}">Add 6 more tables</a><a href="/">Back to Chowly</a></div>
  </header>
  <div class="grid">{cards}</div>
</body></html>"""


SIGN_IN_FIRST_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Staff sign-in required, Chowly</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 24px;line-height:1.5;color:#1C2036}a{color:#1D3264;font-weight:600}</style>
</head><body>
<h1>Staff sign-in required</h1>
<p>The table QR sheet is for restaurant staff. <a href="/#manager">Sign in on the Manager view</a>, then open Table QR codes from there.</p>
</body></html>"""


# ---------------------------------------------------------------------------
# Frontend (single-page app, vanilla HTML/CSS/JS served from the same origin)
# ---------------------------------------------------------------------------
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def serve_index():
    return FileResponse(STATIC_DIR / "index.html")
