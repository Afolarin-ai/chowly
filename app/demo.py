"""Fill a local database with realistic past orders, for demos and for
seeing the data-driven features work (charts, learned wait times,
"goes well with" suggestions).

    python -m app.demo                 # 21 days of history + a few live orders
    python -m app.demo --days 45 --seed 7

It refuses to write to a non-SQLite database unless you pass --force, so it
can't pollute production by accident.

The generated data has deliberate structure for the models to find:
  * dishes have favourite drink pairings (suya with lager, jollof with chapman)
  * real prep times run longer than the menu's nominal times, more so for
    some dishes (peppered snails), so learned estimates visibly diverge
  * lunch and dinner peaks, busier weekends
"""
from __future__ import annotations

import argparse
import random
import sys
from datetime import date, datetime, timedelta, timezone

from .database import DATABASE_URL, SessionLocal
from . import models
from .seed import seed

FIRST = ["Daniel", "Kemi", "Chidi", "Funmi", "Tobi", "Ada", "Segun", "Zainab", "Ifeanyi", "Bisi",
         "Emeka", "Halima", "Uche", "Yemi", "Ngozi", "Femi", "Amara", "Kunle", "Tolu", "Efe"]
LAST = ["Adeyemi", "Okafor", "Bello", "Eze", "Balogun", "Nwachukwu", "Ogunleye", "Musa", "Okon", "Afolabi"]

# dish -> (drink, probability the drink is ordered alongside)
PAIRINGS = {
    "Suya Platter": [("Chilled Star Lager", 0.6), ("Palm Wine", 0.25)],
    "Jollof Rice & Grilled Chicken": [("Chapman", 0.55), ("Zobo", 0.2)],
    "Pounded Yam & Egusi Soup": [("Palm Wine", 0.5), ("Fresh Pineapple Juice", 0.2)],
    "Peppered Snails": [("Chilled Star Lager", 0.55), ("Chapman", 0.2)],
    "Plantain & Fish Pepper Soup": [("Zobo", 0.45), ("Fresh Pineapple Juice", 0.3)],
}
# how much longer than nominal each dish really takes, on average
SLOWDOWN = {"Peppered Snails": 1.45, "Pounded Yam & Egusi Soup": 1.25}

COMPLAINTS = [
    ("The soup was lukewarm when it arrived.", "Sorry about that. We reheated it and took the drinks off your bill."),
    ("Waited a long time for the drinks.", "The bar was short-handed tonight. Your next Chapman is on us."),
    ("Jollof was much spicier than I expected.", None),
    ("We were brought the wrong drink.", "Swapped straight away, and we've reminded the bar to double-check tickets."),
]
RATING_COMMENTS = [None, None, None, "Lovely suya!", "Great service from the team.", "Jollof was spot on.",
                   "A bit slow but worth it.", "Palm wine was perfect."]

LOCAL_UTC_OFFSET_HOURS = 1  # Lagos


def _utcnow() -> datetime:
    # naive UTC, matching how the app stores timestamps
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hour() -> float:
    # lunch around 13:00, dinner around 20:00 (local)
    if random.random() < 0.3:
        return random.gauss(13.2, 0.9)
    return random.gauss(20.0, 1.4)


def _make_order(db, *, restaurant, menu_by_name, staff, local_dt, live_status=None):
    waiters, chefs, bartenders = staff
    customer = models.Customer(first_name=random.choice(FIRST), last_name=random.choice(LAST))
    db.add(customer)
    db.flush()

    picks: dict[str, int] = {}
    for _ in range(random.choices([1, 2, 3], weights=[5, 4, 1])[0]):
        dish = random.choice(list(PAIRINGS))
        picks[dish] = picks.get(dish, 0) + 1
        for drink, p in PAIRINGS[dish]:
            if random.random() < p:
                picks[drink] = picks.get(drink, 0) + 1
                break
    if random.random() < 0.12:  # drinks-only table
        picks = {random.choice(["Chapman", "Zobo", "Palm Wine", "Chilled Star Lager"]): random.randint(1, 3)}

    order_time = local_dt - timedelta(hours=LOCAL_UTC_OFFSET_HOURS)  # stored as UTC
    status = live_status or models.OrderStatus.paid
    order = models.Order(
        customer_id=customer.id,
        restaurant_id=restaurant.id,
        table_number=random.randint(1, 12),
        order_date=local_dt.date(),
        order_time=order_time,
        status=status,
    )
    if status != models.OrderStatus.placed:
        order.waiter_id = random.choice(waiters).id
    db.add(order)
    db.flush()

    finish = order_time
    for name, qty in picks.items():
        item = menu_by_name[name]
        oi = models.OrderItem(order_id=order.id, menu_item_id=item.id, quantity=qty, unit_price=item.price)
        if random.random() < 0.15:
            oi.notes = random.choice(["Less pepper please", "No onions", "Extra ice", "Sauce on the side"])
        db.add(oi)
        db.flush()
        prep = models.OrderPreparation(order_id=order.id, order_item_id=oi.id, menu_item_id=item.id,
                                       preparation_start_time=order_time)
        done = status in (models.OrderStatus.served, models.OrderStatus.paid)
        if done:
            factor = SLOWDOWN.get(name, 1.1) * random.lognormvariate(0, 0.18)
            end = order_time + timedelta(minutes=item.prep_time_minutes * factor + random.uniform(1, 4))
            prep.status = models.PreparationStatus.completed
            prep.preparation_end_time = end
            if item.item_type == models.ItemType.food:
                prep.chef_id = random.choice(chefs).id
            else:
                prep.bartender_id = random.choice(bartenders).id
            finish = max(finish, end)
        db.add(prep)

    if status in (models.OrderStatus.served, models.OrderStatus.paid):
        order.actual_completion_time = finish + timedelta(minutes=random.uniform(1, 3))
    db.flush()

    if status == models.OrderStatus.paid:
        total = sum(i.unit_price * i.quantity for i in order.items)
        tip_pct = random.choices([0, 5, 10, 15], weights=[3, 3, 4, 1])[0]
        db.add(models.Payment(
            order_id=order.id, customer_id=customer.id, amount=total,
            tip_amount=round(total * tip_pct / 100, -1),
            payment_method=random.choices(["card", "transfer", "cash"], weights=[5, 4, 2])[0],
            payment_time=order.actual_completion_time + timedelta(minutes=random.uniform(10, 40)),
        ))
        if random.random() < 0.55:
            slow = (order.actual_completion_time - order_time).total_seconds() / 60 > 30
            value = random.choices([5, 4, 3, 2], weights=[4, 4, 2, 1] if slow else [7, 4, 1, 0.3])[0]
            db.add(models.Rating(order_id=order.id, customer_id=customer.id, rating_value=value,
                                 comment=random.choice(RATING_COMMENTS),
                                 rating_date=order.actual_completion_time + timedelta(minutes=20)))
        if random.random() < 0.05:
            text, reply = random.choice(COMPLAINTS)
            c = models.Complaint(order_id=order.id, customer_id=customer.id, description=text,
                                 complaint_date=order.actual_completion_time + timedelta(minutes=15))
            if reply and local_dt.date() < date.today():
                c.status = models.ComplaintStatus.resolved
                c.resolution_note = reply
                c.resolved_at = c.complaint_date + timedelta(hours=2)
            db.add(c)
    return order


def generate(days: int = 21, seed_value: int = 42, live: bool = True) -> int:
    random.seed(seed_value)
    seed()
    db = SessionLocal()
    try:
        restaurant = db.query(models.Restaurant).first()
        menu_by_name = {m.item_name: m for m in db.query(models.MenuItem).all()}
        missing = [n for n in list(PAIRINGS) + [d for v in PAIRINGS.values() for d, _ in v] if n not in menu_by_name]
        if missing:
            raise SystemExit(f"Menu is missing seeded items: {missing}")
        staff = (db.query(models.Waiter).all(), db.query(models.Chef).all(), db.query(models.Bartender).all())

        now_local = _utcnow() + timedelta(hours=LOCAL_UTC_OFFSET_HOURS)
        created = 0
        for back in range(days, -1, -1):
            day = (now_local - timedelta(days=back)).date()
            weekend = day.weekday() >= 4
            for _ in range(random.randint(14, 22) if weekend else random.randint(7, 14)):
                h = min(23.4, max(11.0, _hour()))
                local_dt = datetime.combine(day, datetime.min.time()) + timedelta(hours=h)
                if local_dt > now_local - timedelta(minutes=45):
                    continue  # nothing "finished" in the last 45 minutes
                _make_order(db, restaurant=restaurant, menu_by_name=menu_by_name, staff=staff, local_dt=local_dt)
                created += 1

        if live:
            # A few orders in flight right now, so the floor view has work on it.
            for minutes_ago, status in ((3, models.OrderStatus.placed), (9, models.OrderStatus.placed),
                                        (14, models.OrderStatus.assigned), (31, models.OrderStatus.assigned)):
                _make_order(db, restaurant=restaurant, menu_by_name=menu_by_name, staff=staff,
                            local_dt=now_local - timedelta(minutes=minutes_ago), live_status=status)
                created += 1
            db.add(models.ServiceRequest(restaurant_id=restaurant.id, table_number=7, kind="bill",
                                         created_at=_utcnow() - timedelta(minutes=2)))
        db.commit()
        return created
    finally:
        db.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--days", type=int, default=21)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--no-live", action="store_true", help="don't add in-progress orders")
    parser.add_argument("--force", action="store_true", help="allow writing to a non-SQLite database")
    args = parser.parse_args(argv)
    if not DATABASE_URL.startswith("sqlite") and not args.force:
        sys.exit("Refusing to add demo data to a non-SQLite database. Pass --force if you really mean it.")
    n = generate(days=args.days, seed_value=args.seed, live=not args.no_live)
    print(f"Added {n} demo orders.")


if __name__ == "__main__":
    main()
