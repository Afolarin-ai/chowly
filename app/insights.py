"""Data-driven features built on the order history the app already stores.

Three small, explainable models:

1. Learned wait times. Each menu item has a nominal `prep_time_minutes`
   written by hand. Once real orders exist, the time from "order placed" to
   "item recorded as prepared" is observed too. The estimate blends the two
   with *shrinkage*: the nominal value acts as a prior worth
   `PRIOR_WEIGHT` observations, so an item with 2 real data points barely
   moves, and one with 200 is driven almost entirely by data.

       estimate = (PRIOR_WEIGHT * nominal + n * observed_mean) / (PRIOR_WEIGHT + n)

   A queue term is added on top: each dish already waiting at the same
   station (kitchen or bar), ahead of this order, adds a little time,
   divided by the number of people working that station.

2. "Pairs well with" suggestions. Item-to-item co-occurrence across past
   orders (the classic "people who bought X also bought Y"), with additive
   smoothing towards overall popularity so it still works with very little
   history, plus a nudge towards the missing half of a meal (a drink for a
   food-only cart and the other way around).

3. Analytics for the manager view: plain aggregations, zero-filled so charts
   never have gaps.
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from itertools import combinations

from sqlalchemy.orm import Session

from . import models

PRIOR_WEIGHT = 5          # nominal prep time counts as this many observations
MAX_OBSERVED_MINUTES = 180  # ignore obviously abandoned tickets
QUEUE_MINUTES_PER_DISH = 1.5
MAX_QUEUE_MINUTES = 25

ACTIVE_STATUSES = (models.OrderStatus.placed, models.OrderStatus.assigned)


# ---------------------------------------------------------------------------
# 1. Learned wait times
# ---------------------------------------------------------------------------
def learned_prep_minutes(db: Session) -> dict[int, float]:
    """menu_item_id -> shrinkage-blended prep estimate in minutes."""
    rows = (
        db.query(
            models.OrderPreparation.menu_item_id,
            models.Order.order_time,
            models.OrderPreparation.preparation_end_time,
        )
        .join(models.Order, models.OrderPreparation.order_id == models.Order.id)
        .filter(models.OrderPreparation.status == models.PreparationStatus.completed)
        .filter(models.OrderPreparation.preparation_end_time.isnot(None))
        .all()
    )
    observed: dict[int, list[float]] = defaultdict(list)
    for item_id, start, end in rows:
        if not start or not end:
            continue
        minutes = (end - start).total_seconds() / 60
        if 0 < minutes <= MAX_OBSERVED_MINUTES:
            observed[item_id].append(minutes)

    estimates = {}
    for item in db.query(models.MenuItem).all():
        samples = observed.get(item.id, [])
        n = len(samples)
        mean = sum(samples) / n if n else 0.0
        estimates[item.id] = (PRIOR_WEIGHT * item.prep_time_minutes + n * mean) / (PRIOR_WEIGHT + n)
    return estimates


def _station(item_type) -> str:
    return "kitchen" if item_type == models.ItemType.food else "bar"


def annotate_predicted_waits(db: Session, orders: list[models.Order]) -> None:
    """Sets `predicted_wait_minutes` (minutes from order_time) on each order.

    Computed, never stored, so it can't drift from the data it's based on.
    """
    if not orders:
        return
    learned = learned_prep_minutes(db)
    staff = {
        "kitchen": max(1, db.query(models.Chef).count()),
        "bar": max(1, db.query(models.Bartender).count()),
    }

    # Every still-pending dish in an active order, with its order id and station.
    pending = (
        db.query(models.Order.id, models.MenuItem.item_type, models.OrderItem.quantity)
        .join(models.OrderPreparation, models.OrderPreparation.order_id == models.Order.id)
        .join(models.OrderItem, models.OrderPreparation.order_item_id == models.OrderItem.id)
        .join(models.MenuItem, models.OrderPreparation.menu_item_id == models.MenuItem.id)
        .filter(models.Order.status.in_(ACTIVE_STATUSES))
        .filter(models.OrderPreparation.status == models.PreparationStatus.pending)
        .all()
    )

    for order in orders:
        if not order.items:
            order.predicted_wait_minutes = 0
            continue
        worst = 0.0
        for oi in order.items:
            station = _station(oi.menu_item.item_type)
            base = learned.get(oi.menu_item_id, oi.menu_item.prep_time_minutes)
            queue = 0.0
            if order.status in ACTIVE_STATUSES:
                ahead = sum(
                    qty for oid, itype, qty in pending
                    if oid < order.id and _station(itype) == station
                )
                queue = min(MAX_QUEUE_MINUTES, QUEUE_MINUTES_PER_DISH * ahead / staff[station])
            worst = max(worst, base + queue)
        order.predicted_wait_minutes = max(1, math.ceil(worst))


# ---------------------------------------------------------------------------
# 2. "Pairs well with" suggestions
# ---------------------------------------------------------------------------
SMOOTHING = 2.0
MIN_PAIR_COUNT = 3   # need at least this many shared orders...
MIN_LIFT = 1.3       # ...and a pairing clearly above chance, to say "often ordered with"


def recommend(db: Session, cart_ids: list[int], limit: int = 3) -> list[dict]:
    menu = {m.id: m for m in db.query(models.MenuItem).all()}
    cart = [i for i in dict.fromkeys(cart_ids) if i in menu]
    if not cart:
        return []

    baskets = [
        {row.menu_item_id for row in order.items}
        for order in db.query(models.Order)
        .filter(models.Order.status != models.OrderStatus.cancelled)
        .all()
    ]
    item_count: Counter = Counter()
    pair_count: Counter = Counter()
    for basket in baskets:
        item_count.update(basket)
        for a, b in combinations(sorted(basket), 2):
            pair_count[(a, b)] += 1
    total_baskets = max(1, len(baskets))

    cart_types = {menu[i].item_type for i in cart}
    scored = []
    for cid, item in menu.items():
        if cid in cart or item.availability_status == models.AvailabilityStatus.sold_out:
            continue
        popularity = (item_count[cid] + 1) / (total_baskets + len(menu))
        base_rate = item_count[cid] / total_baskets
        best_anchor, best_lift, best_co = None, 0.0, 0
        score = 0.0
        for a in cart:
            co = pair_count[tuple(sorted((a, cid)))]
            # P(candidate | anchor), smoothed towards overall popularity
            conf = (co + SMOOTHING * popularity) / (item_count[a] + SMOOTHING)
            score += conf
            # lift > 1 means "ordered together more often than chance"
            lift = (co / item_count[a]) / base_rate if item_count[a] and base_rate else 0.0
            if lift > best_lift:
                best_anchor, best_lift, best_co = a, lift, co
        score /= len(cart)
        completes_meal = item.item_type not in cart_types
        if completes_meal:
            score *= 1.6
        if best_co >= MIN_PAIR_COUNT and best_lift >= MIN_LIFT:
            reason = f"Often ordered with {menu[best_anchor].item_name}"
        elif completes_meal:
            reason = "Something to drink with it" if item.item_type == models.ItemType.drink else "Something to eat with it"
        elif item_count[cid] > 0:
            reason = "Popular here"
        else:
            reason = "Worth a try"
        scored.append((score, -item.price, cid, reason))

    scored.sort(reverse=True)
    return [
        {"menu_item_id": cid, "reason": reason, "score": round(score, 4)}
        for score, _, cid, reason in scored[:limit]
    ]


def popularity(db: Session, days: int = 30) -> dict[int, int]:
    since = date.today() - timedelta(days=days - 1)
    rows = (
        db.query(models.OrderItem.menu_item_id, models.OrderItem.quantity)
        .join(models.Order, models.OrderItem.order_id == models.Order.id)
        .filter(models.Order.status != models.OrderStatus.cancelled)
        .filter(models.Order.order_date >= since)
        .all()
    )
    counts: Counter = Counter()
    for item_id, qty in rows:
        counts[item_id] += qty
    return dict(counts)


# ---------------------------------------------------------------------------
# 3. Analytics
# ---------------------------------------------------------------------------
def _minutes(a: datetime | None, b: datetime | None):
    if not a or not b:
        return None
    return (b - a).total_seconds() / 60


def _mean(values):
    values = [v for v in values if v is not None]
    return round(sum(values) / len(values), 1) if values else None


def analytics(db: Session, days: int = 7, tz_offset_minutes: int = 0) -> dict:
    """tz_offset_minutes follows JS `Date.getTimezoneOffset()` (UTC - local),
    so hours are bucketed in the viewer's local time."""
    days = max(1, min(days, 90))
    start = date.today() - timedelta(days=days - 1)
    orders = (
        db.query(models.Order)
        .filter(models.Order.order_date >= start)
        .all()
    )
    live = [o for o in orders if o.status != models.OrderStatus.cancelled]
    paid = [o for o in orders if o.payment]

    revenue = sum(o.payment.amount for o in paid)
    tips = sum(o.payment.tip_amount or 0 for o in paid)
    ratings = [o.rating.rating_value for o in orders if o.rating]
    complaints = [o.complaint for o in orders if o.complaint]
    serve_times = [_minutes(o.order_time, o.actual_completion_time) for o in live]

    by_day = {start + timedelta(days=i): {"revenue": 0.0, "orders": 0} for i in range(days)}
    for o in live:
        if o.order_date in by_day:
            by_day[o.order_date]["orders"] += 1
    for o in paid:
        if o.order_date in by_day:
            by_day[o.order_date]["revenue"] += o.payment.amount

    by_hour = [0] * 24
    for o in live:
        if o.order_time:
            local = o.order_time - timedelta(minutes=tz_offset_minutes)
            by_hour[local.hour] += 1

    item_qty: Counter = Counter()
    item_rev: Counter = Counter()
    for o in live:
        for oi in o.items:
            item_qty[oi.menu_item.item_name] += oi.quantity
            item_rev[oi.menu_item.item_name] += oi.subtotal
    top_items = [
        {"name": name, "quantity": qty, "revenue": item_rev[name]}
        for name, qty in item_qty.most_common(8)
    ]

    rating_dist = {str(v): 0 for v in range(1, 6)}
    for r in ratings:
        rating_dist[str(r)] += 1

    # Staff performance
    waiter_stats: dict[int, dict] = {}
    for w in db.query(models.Waiter).all():
        mine = [o for o in live if o.waiter_id == w.id]
        waiter_stats[w.id] = {
            "name": f"{w.first_name} {w.last_name}",
            "orders": len(mine),
            "avg_serve_minutes": _mean(_minutes(o.order_time, o.actual_completion_time) for o in mine),
            "avg_rating": _mean(o.rating.rating_value for o in mine if o.rating),
            "tips": sum((o.payment.tip_amount or 0) for o in mine if o.payment),
            "complaints": sum(1 for o in mine if o.complaint),
        }

    prepared_by: Counter = Counter()
    for o in live:
        for p in o.preparations:
            if p.status != models.PreparationStatus.completed:
                continue
            if p.chef:
                prepared_by[("Chef", f"{p.chef.first_name} {p.chef.last_name}")] += p.order_item.quantity
            elif p.bartender:
                prepared_by[("Bartender", f"{p.bartender.first_name} {p.bartender.last_name}")] += p.order_item.quantity
    preparers = [
        {"role": role, "name": name, "items": count}
        for (role, name), count in prepared_by.most_common()
    ]

    complaint_rows = sorted(
        (
            {
                "id": c.id,
                "order_id": c.order_id,
                "table_number": c.order.table_number,
                "description": c.description,
                "status": c.status.value if hasattr(c.status, "value") else c.status,
                "complaint_date": c.complaint_date,
                "resolution_note": c.resolution_note,
                "resolved_at": c.resolved_at,
            }
            for c in complaints
        ),
        key=lambda c: (c["status"] != "open", -(c["complaint_date"].timestamp() if c["complaint_date"] else 0)),
    )

    return {
        "days": days,
        "start_date": start.isoformat(),
        "kpis": {
            "revenue": revenue,
            "tips": tips,
            "orders": len(live),
            "paid_orders": len(paid),
            "cancelled_orders": len(orders) - len(live),
            "average_ticket": round(revenue / len(paid), 2) if paid else None,
            "average_rating": _mean(ratings),
            "ratings_count": len(ratings),
            "open_complaints": sum(1 for c in complaints if c.status == models.ComplaintStatus.open),
            "complaints": len(complaints),
            "average_serve_minutes": _mean(serve_times),
        },
        "by_day": [
            {"date": d.isoformat(), "revenue": v["revenue"], "orders": v["orders"]}
            for d, v in by_day.items()
        ],
        "by_hour": by_hour,
        "top_items": top_items,
        "rating_distribution": rating_dist,
        "waiters": sorted(waiter_stats.values(), key=lambda w: -w["orders"]),
        "preparers": preparers,
        "complaints": complaint_rows,
    }
