# Chowly

A table-side ordering platform for a restaurant: customers order and pay from
their table, waiters pick up orders and record which chef or bartender
prepared each item, and every order carries its own waiting time, rating,
complaint, and payment record.

Version 2 adds a manager view with analytics, a menu editor and a
complaints inbox, service requests from the table, notes on dishes,
tipping and bill splitting, and three small data-driven features:
wait times learned from real prep history, "goes well with" suggestions,
and popularity badges. It also has a new visual identity. See
[Section 7](#7-version-2-the-makeover).

**Live app:** https://chowly-9hem.onrender.com/
**Repository:** https://github.com/Afolarin-ai/chowly

---

## 1. How It Was Built

### Stack
- **Backend:** FastAPI (Python) + SQLAlchemy ORM
- **Database:** SQLite for local development, PostgreSQL in production (the app
  reads a `DATABASE_URL` environment variable and falls back to SQLite if it
  isn't set — same codebase, no branching logic needed)
- **Frontend:** vanilla HTML/CSS/JS, no build step, no framework. Served as
  static files by the same FastAPI process, so the whole app is one
  deployable service and one live link.
- **Deployment:** Render (web service) + Neon (managed Postgres), wired
  together with `render.yaml`

One service instead of a separate frontend/backend deploy was a deliberate
call given the timeline — it halves the moving parts without giving up a
real, polished UI.

### Structure
```
chowly/
├── app/
│   ├── __init__.py       # makes `app` a Python package
│   ├── main.py           # FastAPI app + all API routes
│   ├── auth.py           # staff sign-in: password check, signed session cookie
│   ├── models.py         # SQLAlchemy tables
│   ├── schemas.py        # Pydantic request/response models
│   ├── seed.py           # loads restaurant, menu, and staff on startup
│   ├── migrate.py        # adds new columns to an existing database on boot
│   ├── insights.py       # learned wait times, suggestions, analytics
│   ├── demo.py           # `python -m app.demo`: realistic history for demos
│   ├── database.py       # engine/session setup, SQLite<->Postgres switch
│   └── static/           # the entire frontend
│       ├── index.html
│       ├── css/style.css
│       ├── js/app.js
│       └── images/
│           ├── adire.svg # the generated adire pattern tile
│           ├── food/     # dish photography, one file per menu item
│           └── bg/       # v1 background photos (no longer used by the UI)
├── tests/                # pytest suite for the API (96 tests, incl. staff sign-in and order tokens)
├── requirements.txt
├── requirements-dev.txt  # pytest + httpx, for running the tests
├── pytest.ini
├── render.yaml
└── .gitignore
```

### Data model, as finally implemented
This build's model is a direct implementation of the entities from the
prior engineered-model assignment, carried through unchanged: `Customer`,
`Restaurant`, `Menu`, `MenuItem`, `Waiter`, `Chef`, `Bartender`, `Order`,
`OrderItem`, `OrderPreparation`, `Complaint`, `Rating`, and `Payment`.

| Table | Key fields |
|---|---|
| `Customer` | first_name, last_name, phone_number (optional, unique when given), email, date_registered |
| `Restaurant` | name, address, phone_number, email |
| `Menu` | restaurant_id, name, menu_type, description |
| `MenuItem` | menu_id, item_name, item_type (food/drink), price, prep_time_minutes, availability_status |
| `Waiter` / `Chef` / `Bartender` | restaurant_id, first_name, last_name, phone_number |
| `Order` | customer_id, restaurant_id, waiter_id, table_number, status (placed/assigned/served/paid/cancelled), order_time, actual_completion_time |
| `OrderItem` | order_id, menu_item_id, quantity, unit_price |
| `OrderPreparation` | order_id, order_item_id, menu_item_id, chef_id, bartender_id, status, preparation_start/end_time |
| `Complaint` | order_id, customer_id, description, complaint_date, status |
| `Rating` | order_id, customer_id, rating_value (1-5), comment, rating_date |
| `Payment` | order_id, customer_id, amount, payment_method, payment_time, status, transaction_reference |

**Three deliberate deviations remain, each forced by the build itself,**
per the instruction to change the model where the build requires it and
say why:

- **No `CustomerID`-based login.** The assignment explicitly states,
  "logins are not required, a simple switch is enough." `Customer` still
  exists as a real table — a customer's name is captured at order time.
- **A single seeded `Restaurant` and `Menu`.** The original model supports
  many restaurants, each with their own menu. This build is a single
  restaurant's ordering system (Chowly deployed for one restaurant, not a
  multi-tenant platform serving many), so one `Restaurant` row and one
  `Menu` row are seeded at startup and everything else hangs off them.
  The foreign keys are still there — a second restaurant could be added
  without a schema change — there's just no UI for restaurant selection.
- **`estimated_waiting_time` is derived, not stored.** It's computed as
  the slowest single item in the order (max of each item's
  `prep_time_minutes`), not entered or stored as a free field on `Order`,
  because a kitchen and bar work in parallel rather than making items one
  after another — and because deriving it means it can never drift out of
  sync with what's actually on the order.

`OrderPreparation` is implemented exactly as originally modelled: one row
per order item, referencing either a chef or a bartender depending on
whether the item is food or a drink. A waiter picks up an order (setting
`Order.waiter_id`), then records a preparer for each item individually —
the API rejects a chef on a drink item or a bartender on a food item.
Serving an order is blocked until every item's preparation is complete.

`Rating` and `Complaint` are separate, independent actions, matching the
original model's separate tables — a customer can rate an order without
complaining, or complain without rating, and each can only be filed once
per order.

### Deployment
Render (web service) reads `render.yaml` and builds directly from the
GitHub repository; Neon provides a managed Postgres database via a
`DATABASE_URL` environment variable. Staff sign in to the Floor and
Manager views with the `STAFF_PASSWORD` environment variable. Full
step-by-step deployment instructions are in Section 6 of this document.

---

## 2. How AI Was Used

This app was built working turn-by-turn with Claude (Anthropic), in an
agentic coding environment with real file access and a live server —
not just a chat that suggested snippets.

### What I asked for
A working build of the Chowly assignment end-to-end — API, frontend,
deployment packaging — prioritizing a polished, non-templated visual
design over speed.

### How it went, across several passes
1. Claude first designed a simplified schema from scratch (no separate
   Customer/Restaurant/Menu tables, chef/bartender fields bolted directly
   onto `Order`, complaint and rating merged into one entity) because it
   didn't have my original engineered-model document in front of it.
2. I supplied that document, and Claude reconciled the build against it —
   restructuring the tables, rewriting the API's assignment flow from a
   single order-level action into a two-step "pick up the order, then
   record a preparer per item" flow, and splitting rating and complaint
   back into two independent actions. I chose to spend the extra time on
   this rather than keep the simplified version, specifically so the
   submitted model matches the one I was graded on designing.
3. I asked for a first visual pass — a logo, generated staff avatars, and
   motion. Claude used hand-illustrated SVG icons for menu items at this
   stage, since it didn't have real photos yet.
4. I supplied real photography for every dish plus two venue shots.
   Claude swapped the illustrated icons for the actual photos, added a
   background photo treatment behind the app, and — separately, based on
   my own read of the ordering flow — dropped the phone number field
   from checkout since it added friction with no benefit in a no-login
   app.
5. I asked for the visual design to be pushed further — bolder fonts,
   more saturated color, and backgrounds that were visible rather than
   washed almost flat. Claude resaturated the palette, swapped the body
   font, and rebuilt how the background photos stay legible (frosted
   panels instead of a heavy wash).
6. I asked for the "assigned" order status to be split into two distinct
   labels — "Assigned to a waiter" versus "Order is being prepared" —
   once I noticed the single "Being prepared" label didn't distinguish
   between a waiter just picking up an order and a chef/bartender
   actually starting on it. Claude computed this from whether any
   `OrderPreparation` row was complete yet, rather than adding a new
   stored status value, since it's fully derivable from existing state.
7. Given the assignment's bonus prompt, I added five features (cancel an
   order, 86 an item, a small stats panel, table QR codes, printable
   tickets).
8. I found five real, separate bugs, each fixed in its own pass: qty
   buttons and form fields were invisible in dark mode (form controls
   don't inherit page text color by default in browsers); the rail's
   spike-hole was invisible because it was being silently clipped away
   by the ticket's own torn-edge clip-path, not a color problem; rating
   stars and typed complaint text were being wiped every ~6 seconds by
   the background poll rebuilding the whole page; the same issue also
   reset the chef/bartender dropdown before a waiter could hit Record;
   and the waiter stats panel was counting cancelled orders toward
   "orders today" and even letting a cancelled order win "top seller."
9. I flagged that most of the food photos looked oddly zoomed in and
   cropped. The cause: the original uploads were mostly tall portrait
   shots, force-cropped to a landscape 4:3 card at upload time — for the
   suya platter specifically, that crop had kept only about half the
   photo's height. Reprocessed every dish photo from the original
   uploads at a 4:5 portrait ratio matching how they were actually shot.
10. I asked for a makeover with more functionality and more features.
    This became version 2, described in full in Section 7: a third
    Manager view, service requests, item notes, tipping and splitting,
    a menu editor, complaint replies, CSV export, learned wait times and
    "goes well with" suggestions, a new adire-indigo visual identity,
    an additive database migration so the live Postgres data carries
    over, and the project's first automated test suite.

### What I accepted
- The overall architecture (single FastAPI service serving both API and
  static frontend, SQLite→Postgres via one env var).
- The visual design direction at each stage — the ticket-style order
  cards, the illustrated-icon system before I had real photos, and later
  the photo-and-frosted-panel treatment — each proposed specifically to
  avoid the generic "AI-generated SaaS card" look.
- The three named deviations from my original model (no login, single
  restaurant/menu, derived rather than stored waiting time) — Claude
  flagged these as forced by the assignment's actual feature list rather
  than silently dropping them, and I agreed with the reasoning for each.
- Computing the "Assigned to a waiter" / "Order is being prepared" split
  from existing preparation data instead of adding a new stored status.
- The fix approach for every bug in pass 8 — a shared "draft" pattern
  for anything a poll could wipe (rating, complaint, chef/bartender
  selection) rather than a one-off fix per form, and a status filter in
  the stats queries rather than hiding cancelled orders from the
  database entirely.

### What I corrected / rejected
- Rejected the first data model outright — even though it worked, it
  wasn't the one I'd actually designed and been graded on, so I had it
  fully restructured to match my original document rather than accept
  the shortcut version.
- Rejected phone number as a required field once I saw it sitting in
  the actual checkout flow — it added friction for no real benefit in
  an app with no login, so I had it dropped and made properly optional
  on the backend, not just hidden in the UI.
- Pushed back on the single "Being prepared" status label as
  ambiguous — a waiter picking up an order and a chef actually starting
  to cook are two different moments, and I wanted the label to say
  which one had actually happened.
- Rejected the first visual pass as too safe — illustrated icons, a
  muted palette, background photos washed almost to invisibility. Asked
  for real dish photography, then a second time for bolder fonts, more
  saturated color, and backgrounds that were actually visible rather
  than decorative.
- Rejected the first version of the kitchen rail — the ticket sat too
  far from the rail bar (a 26px gap) with a spike-hole too small and
  too subtle to read as connected to anything. Asked directly "is this
  how the hanger feature is supposed to work?" rather than assuming it
  was intentional, which is what prompted the actual clip-path bug to
  get found.
- Rejected the Food/Drinks section headers as too small (21px) to read
  as real section dividers, and asked what else should change rather
  than just accepting a single size bump.

### What I verified myself
- Every screen and the full order lifecycle (place → assign → per-item
  preparation → serve → rate/complain → pay) was tested by clicking
  through the running app — not just reading the code — both before and
  after the model reconciliation, since the rewrite touched every layer
  of the stack.
- Walked through the actual Neon database setup and Render deployment
  myself rather than taking the instructions on faith — along the way I
  caught that my extracted project was missing its `.git` folder (my
  file manager was just hiding dotfiles, not a real bug) and confirmed
  the fix before moving on.
- Noticed independently that the documentation had gone stale after a
  run of feature commits, by checking it against the actual commit
  history rather than assuming it was current.
- Flagged things that looked off during my own use of the app — an
  apparent missing waiting-time display, and a report of orders looking
  duplicated on the customer page — rather than assuming everything was
  fine. The first turned out to be a screenshot-tool artifact, confirmed
  against the live DOM state, not a real bug; the second I chose to
  deprioritize rather than chase down immediately, and it's noted as an
  open item in Section 4 instead of being quietly dropped.
- I caught, through my own use of the app, that the kitchen rail's
  hanger effect wasn't visually working, that rating/complaint forms
  and the chef/bartender picker were losing input to the background
  poll, and that the stats panel was counting cancelled orders — five
  separate real bugs, each confirmed fixed before moving on.

---

## 3. The Specific Behaviour of the Application

*This section and Section 4 describe the original (v1) build. Everything
here still works in version 2, though some button labels have changed.
The v2 additions are in Section 7.*

### Menu browsing
A customer opens the app and lands on the Customer tab by default. Food
and drinks are shown in separate sections, each item listing its name,
price, and prep time — loaded from the database at startup via
`Restaurant` → `Menu` → `MenuItem`, not hardcoded in the frontend.

### Order placement
The customer enters their name and table number, adjusts quantities
with the +/− controls on each item, and a cart bar appears at the
bottom showing the running item count and total. Pressing Place Order
looks up or creates their `Customer` record, creates the `Order` and
its `OrderItem` rows, and creates one `OrderPreparation` row per item
(unassigned). The customer immediately sees an order ticket with its
status, itemised total, and estimated waiting time.

### Order assignment
Switching to the Waiter tab shows every unpaid order. A waiter selects
their own name once (remembered for the session). Pressing Assign to Me
on a new order records that waiter against the order (`Order.waiter_id`)
and reveals a preparation checklist — one row per item. Each row shows
a chef selector for food items or a bartender selector for drinks
(never both), because the preparer is recorded per item, not once for
the whole order. The order's status label reads "Assigned to a waiter"
until at least one item has an actual chef or bartender recorded, at
which point it switches to "Order is being prepared" — both are derived
from existing data, not a separate stored status. Mark Served only
appears once every row is checked off.

### Complaint and rating
Once an order is being prepared or later, the customer's ticket grows
two independent, optional forms: a star rating (1–5, with an optional
comment) and a free-text complaint. Either, both, or neither can be
submitted — each is stored as its own record and can only be filed once
per order.

### Payment
Once an order is marked served, both the customer's ticket and the
waiter's dashboard show a Pay (Pretend) button — either side can record
it, matching "payment is made on the platform just before the customer
exits." Paying creates a `Payment` row with a generated transaction
reference, explicitly labelled pretend, marks the order paid, and moves
it to the waiter's "Settled tonight" list.

### Real storage
Every action above is a write to the database (Postgres in production).
Refreshing the page, or coming back later, doesn't lose anything — the
customer's own orders are remembered by browser (order IDs kept in
`localStorage`, since there's no login), and the waiter dashboard
re-fetches the full current order list from the server on every load.

---

## 4. Bonus — Beyond the Requirements

The assignment calls out bonus points for anything built beyond the
core requirements. Everything below is additional; none of it is
needed for the required story to work.

### Cancel an order
A customer can cancel from their ticket while it's still genuinely just
sitting in the queue — either nobody's picked it up yet (placed), or a
waiter has but no chef/bartender has actually started on any item
(assigned, with every `OrderPreparation` still pending). The instant
real prep work begins on even one item, the Cancel button disappears —
cancelling at that point would mean wasting food already being made.
The backend enforces the same rule independently (rejects with a 400 if
called too late), so this isn't just a hidden UI button.

### 86 an item
A waiter can mark any menu item sold out from a small "Menu
availability" panel on the Floor screen. This flips
`MenuItem.availability_status`, which already existed in the original
data model but wasn't wired to anything until now. A sold-out item
disappears from the customer's menu within one polling cycle (the app
already refreshes every few seconds) — no page reload needed.

### Today's numbers
The waiter dashboard shows a small live panel: revenue today, order
count, the top-selling item, and the average rating — all computed from
data the app already has (`Payment`, `OrderItem`, `Rating`), scoped to
the current date.

### Table QR codes
Every table gets a generated QR code encoding a link straight back to
the ordering page with that table pre-filled, plus a printable sheet of
them for however many tables the restaurant has — print it, cut it up,
one card per table.

### Printable kitchen ticket / receipt
Every order ticket, on both the customer and waiter side, has a Print
button. It builds a clean, minimal, monospace ticket in a hidden
print-only area and triggers the browser's print dialog — labelled
"KITCHEN TICKET" for an unpaid order or "RECEIPT" once it's paid,
matching what a restaurant would want to hand someone or stick on a
rail.

### Design escalation
The assignment specifically calls out that "design will make you stand
out," so beyond the base visual pass described under Visual Design in
Section 1 — real dish photography, a saturated color palette, motion —
the app also has a full dark mode, torn-paper ticket edges, and a
kitchen ticket rail that active orders visually hang from. None of it
was required; all of it was built and tested specifically because the
design itself was called out as something worth investing in.

---

## 5. How to Use It (Walkthrough)

Tip: open two browser windows side by side, one on **Guest** and one on
**Floor**, and you can watch an order move between them.

**As a guest**
1. Open the live link. You land on the Guest view. The sun/moon button
   at the top right switches light and dark mode (it follows your
   device setting until you choose).
2. Enter your name and table number in the indigo panel at the top.
   Scanning a table's QR code fills the table in for you.
3. Browse, search, or filter the menu (Food, Drinks, Spicy, Vegetarian,
   House favourite). Tap **+** to add a dish, or tap its photo to open
   it, add a note for the kitchen ("less pepper") and pick a quantity.
4. Your order builds up in the panel on the right (on a phone, a
   **View your order** button opens it from the bottom). It suggests
   things that go well with what you've chosen.
5. Press **Send order to the kitchen**. A ticket appears under *Your
   orders* with a progress bar (Sent, Picked up, Cooking, Served, Paid)
   and a live "ready in about N min" countdown.
6. Use **Call a waiter**, **Bring the bill**, **Water, please** or
   **Cutlery** at any time. The button shows when a waiter is on the way.
7. Once the order is served, press **Pay the bill**: choose card,
   transfer or cash, add a tip (5/10/15% or your own amount), and split
   it between several people if you like. Payment is pretend.
8. Rate the order, and if something was wrong, tell the manager. Their
   reply appears on your order.
9. **Order again** puts a past order back in your basket. **Print** gives
   a kitchen ticket, or a receipt once paid. **Cancel order** is offered
   until the kitchen starts.

**As a waiter (Floor)**
1. Click **Floor** (it shows a padlock until you sign in), enter the staff
   password, then choose who you are. **Sign out** locks it again, which
   matters on a shared tablet.
2. Table requests appear at the top. Press **On my way** (the guest
   sees your name), then **Done**.
3. New orders hang on the rail, oldest on the left. Each shows how long
   ago it was ordered against the time promised, and turns red when it's
   running late. Filter with *All active, Mine, New, Cooking, To pay*.
4. **Pick up order**, then for each item choose the chef or bartender
   who made it and press **Done**. Guest notes are shown on each item.
5. Once everything is made, **Mark served**, then **Take payment** when
   the table is ready (or let the guest pay from their phone).
6. Reply to a complaint right on the ticket. Mark dishes sold out under
   *Sold-out dishes*; they disappear from guests' menus within seconds.

**As a manager**
1. Click **Manager** (the same staff password; one sign-in opens both
   staff views). Choose *Today, 7 days* or *30 days*.
2. Read the key figures, revenue by day, busiest hours, best sellers,
   ratings and team performance. Hover any bar for exact figures, or open
   *See the numbers* for a table.
3. Reply to and resolve complaints.
4. Edit the menu: change prices, prep times, descriptions and labels,
   add a new dish, or mark one sold out. The *Prep* column also shows how
   long each dish **really** takes, learned from order history.
5. **Download orders (CSV)** for a spreadsheet, or open **Table QR codes**
   to print a card for every table.

---

## 6. How to Deploy It Yourself

Requires a free GitHub account, a free Neon account for Postgres, and a
free Render account for hosting. No card is needed for either.

1. **Push this repo to GitHub.**
   ```bash
   cd chowly
   git remote add origin https://github.com/Afolarin-ai/chowly.git
   git branch -M main
   git push -u origin main
   ```
2. **Create a Neon Postgres database.** Sign up at neon.tech, create a
   project, and copy the connection string it gives you (starts with
   `postgres://` or `postgresql://`).
3. **Deploy to Render.**
   - New → Blueprint → connect your GitHub repo. Render will read
     `render.yaml` automatically and propose a web service called `chowly`.
   - When prompted for the `DATABASE_URL` environment variable, paste the
     Neon connection string from step 2.
   - When prompted for `STAFF_PASSWORD`, enter the password your staff
     will use to open the Floor and Manager views. Use a long passphrase
     (four or five random words), not a short PIN: the sign-in form is on
     the public internet. `SESSION_SECRET` needs nothing from you; Render
     generates it.
   - Deploy. Render installs `requirements.txt` and starts the app with
     `uvicorn app.main:app --host 0.0.0.0 --port $PORT`.
4. **Visit the URL Render gives you.** The first request creates the
   tables and seeds the restaurant/menu/staff automatically (see
   `app/seed.py`) — nothing else to run by hand. Upgrading an existing
   v1 deployment is the same: on startup `app/migrate.py` adds the new
   columns and tables, leaving existing orders untouched.
5. Update the **Live app** and **Repo** links at the top of this document,
   commit, and push.

**Already deployed before staff sign-in existed?** Render only asks for
new variables when a Blueprint is first created. Open the service in the
Render dashboard, go to **Environment**, add `STAFF_PASSWORD` (your
passphrase) and `SESSION_SECRET` (any long random string, for example the
output of `python -c "import secrets; print(secrets.token_hex(32))"`),
and save. Render redeploys with them. Until `STAFF_PASSWORD` is set, the
staff views stay locked for everyone, and guests can still order.

To change the staff password later, edit `STAFF_PASSWORD` in the same
place. Everyone who is signed in is signed out.

If Render's free tier spins the service down after inactivity, the
first request after a while will just be slow (10–30 seconds) while it
wakes up — that's normal for a free-tier deploy and not a bug in the
app.

### Running it locally

```bash
python -m venv .venv && source .venv/bin/activate
```

```bash
pip install -r requirements.txt -r requirements-dev.txt
```

```bash
python -m app.demo          # optional: 3 weeks of realistic orders (SQLite only)
```

```bash
export STAFF_PASSWORD="pick-a-local-password"
```

```bash
uvicorn app.main:app --reload
```

Then open http://localhost:8000. The Guest view needs no password. Floor
and Manager ask for the `STAFF_PASSWORD` you exported. (On Windows
PowerShell: `$env:STAFF_PASSWORD = "pick-a-local-password"`.) Locally you
can leave `SESSION_SECRET` unset: the app then makes a random one each
time it starts, so a restart signs staff out.

Run the tests with `pytest`. They set their own password, so you don't
need to export one first.

---

## 7. Version 2: the makeover

### New features

**Guest**
- Search, plus Food/Drinks and Spicy/Vegetarian/House favourite filters.
- Dish details with descriptions and labels, and notes for the kitchen
  per dish ("less pepper"). The notes print on the kitchen ticket and
  show on the waiter's checklist.
- A persistent basket (survives a refresh) in a side panel on desktop
  and a bottom drawer on phones.
- "Goes well with your order" suggestions in the basket, with the reason
  shown ("Often ordered with Suya Platter").
- "Popular" badges on the three best sellers of the last 30 days.
- Live order tracking: a five-step progress bar and a countdown to the
  predicted ready time, which flags plainly when it's running late.
- Table requests: call a waiter, bring the bill, water, cutlery. Repeat
  taps don't create duplicate alerts, and the guest sees who is coming.
- Payment with a method (card, transfer, cash), tips (preset or custom)
  and a bill split calculator. All still pretend.
- Order again, and replies from the manager on complaints.
- A toast when a waiter picks up your order, and when it's served.

**Floor (waiters)**
- Table request alerts with *On my way* and *Done*.
- Filters (all active, mine, new, cooking, to pay) with counts.
- Per-ticket timers against the promised time, flagged when late.
- A single sideways-scrolling kitchen rail, oldest order on the left.
- Payment can be taken from the floor with the same tip/method screen.
- Complaints can be resolved on the ticket, with a reply the guest sees.
- New orders and requests trigger a notice, and the tab title shows a
  count, so a waiter can tell at a glance from another tab.

**Manager (new view)**
- Key figures for today, 7 or 30 days: revenue, orders, average bill,
  tips, rating, average time to serve, open complaints.
- Charts: revenue by day, busiest hours, best sellers, rating spread,
  each with hover details and a "see the numbers" table.
- Team performance: orders, time to serve, rating, tips and complaints
  per waiter, and items made per chef and bartender.
- Complaints inbox with replies.
- Menu editor: add dishes (new ones get an adire tile until a photo
  exists), edit price, prep time, description and labels, and mark dishes
  sold out. Shows the learned real prep time next to the menu's.
- CSV export of orders, and the table QR sheet (restyled, with print
  and "add more tables" buttons).

### The data-driven parts (`app/insights.py`)

Three small models, chosen to be explainable rather than clever. Each
one degrades gracefully when there's little or no history.

1. **Learned wait times (shrinkage estimation).** Every completed item
   records when it was finished, so the app knows how long each dish
   *really* takes from order to ready. The estimate blends the menu's
   nominal time (the *prior*) with the observed average:

   `estimate = (k × nominal + n × observed_mean) / (k + n)`, with `k = 5`

   With 2 observations the estimate barely moves from the menu time;
   with 200 it is almost entirely data. This is the same idea as a
   Bayesian posterior mean, or the regularisation in empirical Bayes,
   and it stops one slow night from swinging the estimate. On top of
   that sits a queue term: each dish waiting ahead of you at the same
   station (kitchen or bar) adds 1.5 minutes, divided by the number of
   people working that station. The original `estimated_waiting_time`
   (slowest nominal item) is unchanged; the new figure is returned
   separately as `predicted_wait_minutes`.

2. **"Goes well with" (item-to-item co-occurrence).** The classic "people
   who ordered X also ordered Y". For a candidate dish *c* and a basket
   item *a*, the score is P(c | a), estimated from past orders with
   additive smoothing towards overall popularity, so it works from the
   first order onwards. A dish that completes the meal (a drink for a
   food-only basket, or the other way round) gets a boost. The UI only
   says "Often ordered with ..." when the pairing has **lift ≥ 1.3**
   (bought together more often than chance) across at least 3 orders.
   Otherwise it gives a plainer reason, so it never invents a pattern.

3. **Popularity and analytics.** Plain aggregations, zero-filled so
   charts never have gaps, with hours bucketed in the viewer's own
   timezone.

`python -m app.demo` generates three weeks of orders with structure
deliberately built in: suya pairs with lager, jollof with chapman, and
peppered snails really take about 45% longer than the menu says. Run it
and you can watch all three models recover those patterns.

### Data model changes

All additive. Nothing in the original model was renamed or removed.

| Change | Why |
|---|---|
| `MenuItem.tags` | Spicy / vegetarian / house favourite labels and filters (`description` already existed and is now filled in and shown) |
| `OrderItem.notes` | Special requests per dish |
| `Payment.tip_amount`, `Payment.payment_method` now set | Tips are kept apart from `amount` (the bill) so revenue and tips are reported separately |
| `Complaint.resolution_note`, `resolved_at` | The existing `ComplaintStatus.resolved` is now actually used, with a reply the guest sees |
| New `ServiceRequest` table | Call a waiter / bill / water / cutlery: table, kind, status (open, acknowledged, resolved), and which waiter took it |
| `Order.guest_token` | A random secret per order, so a diner can prove an order is theirs without signing in (see "Your own orders" below) |

`app/migrate.py` adds these columns to an existing database on startup
(SQLAlchemy's `create_all` only creates missing tables, not columns), so
the live Neon database upgrades in place on the next deploy.

### Stricter rules in the API

While rebuilding, a few gaps where the API relied on the UI were closed:
- Sold-out dishes can't be ordered (they used to be accepted).
- An order can only be paid once served, and can't be reassigned once
  served, paid or cancelled.
- Preparation can only be recorded after a waiter picks up the order.
- Ratings are only accepted once the order is served.
- All timestamps are sent with an explicit UTC offset. Before this,
  browsers read the server's UTC times as local time, which would have
  broken the live countdowns.

### Design

The v1 look (warm cream, a classic serif, marigold accent) was polished,
but it sat close to a very common template. Version 2 takes its identity
from the restaurant's own context, Lagos **adire** indigo resist-dyed
cloth:
- **Palette:** the six brand colours of the 2026 redesign, all in
  `app/static/css/tokens.css`: Adire Indigo `#1D3264`, Natural Ivory
  `#F6F1E7` (the page), Clay Orange `#D8784F` (actions, with charcoal
  text on it), Warm Ochre `#D8B66A` (highlights and ratings), Heritage
  Green `#718675` and Charcoal `#292B30` (text). Four darker shades keep
  small text readable: clay `#A9512D`, green `#566B5A`, ochre `#7A5C17`
  and brick `#9C3B2E` for anything that needs care. Components use role
  tokens (`--color-action`, `--color-danger`, ...), never raw colours.
  Dark mode is "Indigo Night": ivory text on deep indigo.
- Earlier palettes (a dark navy, then a bright blue with kola orange)
  were replaced; see the git history.
- **Type:** one family, Bricolage Grotesque, using its width axis:
  condensed and heavy for headlines, normal width for reading, tabular
  figures for prices and timers.
- **The one bold move:** a generated SVG adire tile (concentric
  "moons", dot fields, ladders, stitched grid). It's used on the guest
  hero, on every ticket stub (coloured by status), and on QR cards.
  Everything else stays quiet.
- Kept from v1 on purpose: real dish photography, ticket cards, the
  kitchen rail, and dark mode (its own colours, not an inversion).
- Chart colours were checked for colour-blind separation and contrast in
  both themes.
- Accessibility: keyboard focus is always visible, dialogs trap focus
  and close with Escape, reduced-motion is respected, and there's a
  skip link.
- Every click is handled in one place (`data-action`), and each part of
  a view re-renders on its own. That structurally fixes the v1 class of
  bug where the background refresh wiped half-typed ratings and
  complaints.

### Staff sign-in
Diners never sign in. Staff share one password, set with the
`STAFF_PASSWORD` environment variable. Signing in on the Floor or Manager
view exchanges it for a signed, HttpOnly session cookie that lasts 12
hours (`app/auth.py`, standard library only). Every staff-only API route
checks that cookie and answers **401** without it.

| Open to guests (no sign-in) | Staff only |
|---|---|
| The page itself, `GET /api/menu`, `GET /api/recommendations` | `POST /api/menu`, `PATCH /api/menu/{id}`, `POST /api/menu/{id}/toggle-availability` |
| `POST /api/orders`, and with your order's token: `GET /api/orders/{id}`, `GET /api/orders?ids=...&tokens=...` | `GET /api/orders` with no `ids` (every order) |
| With your order's token: `POST /api/orders/{id}/cancel`, `/pay`, `/rating`, `/complaint` | `POST /api/orders/{id}/assign`, `/items/{item}/prepare`, `/serve` |
| `POST /api/service-requests`, `GET /api/service-requests?table_number=N` | `GET /api/service-requests` for every table, `/acknowledge`, `/resolve` |
| `GET /api/auth/me`, `POST /api/auth/login`, `POST /api/auth/logout` | `POST /api/complaints/{id}/resolve` |
| | `GET /api/staff`, `/api/stats/today`, `/api/analytics`, `/api/orders/export.csv` |
| | `GET /qr` (the printable sheet) and `GET /api/qr/{table}` |

`tests/test_auth.py` lists every route on one side or the other, and
fails if a new route is added without a decision.

Payment stays open to guests, because paying from your phone is part of
the guest flow. Staff use the same route from Floor.

### Your own orders
Order ids are sequential, so an id alone proves nothing. When a diner
places an order, the response includes a `guest_token`
(`secrets.token_urlsafe(16)`, stored on the order). It is the only
response that ever carries it. The browser keeps `{id, token}` in
localStorage (`chowly_my_orders`) and sends the token back:
- in the `X-Order-Token` header for `GET /api/orders/{id}` and
  `POST /api/orders/{id}/cancel`, `/pay`, `/rating`, `/complaint`;
- as `tokens=a,b,c` next to `ids=1,2,3` (same order) to load "your
  orders" in one request.

A missing or wrong token gets the same **404 Order not found** as an order
that doesn't exist, and on the `ids=` list that order is simply left out,
so guessing ids tells you nothing, not even that the order exists.
Signed-in staff skip the check and use the same routes from Floor.
`tests/test_order_tokens.py` covers the guest with and without the token,
and staff without it.

Orders placed before tokens existed have none, so only staff can see or
change them. Old browsers that stored bare ids drop them on the next load.

### Known limits
- One shared staff password, no individual accounts: the app can't tell
  which staff member signed in (the waiter still picks who they are on
  Floor). There's no limit on sign-in attempts yet, which is why the
  password should be a long passphrase.
- A diner's orders live with the token in that browser's localStorage.
  Clearing site data, or switching to another phone, loses access to
  them (staff can still see and run them from Floor). Anyone who gets
  hold of the token (say, by reading the phone) can act on that order.
- Service requests are still identified by table number only, so anyone
  can see which requests are open for a table, or ask for water for
  another table. They carry no names or order details.
- Payments are pretend.
- The UI no longer uses the two background photos in `images/bg/`. They
  are kept in the repo in case you want them back.

