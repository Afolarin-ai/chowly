"use strict";

/* =====================================================================
   Chowly frontend
   Three views over one API: Guest (order from the table), Floor (waiters
   run the room), Manager (numbers, complaints, the menu).

   Rendering: each view is split into regions that re-render on their own,
   and every click goes through one delegated handler keyed on
   `data-action`. That way a background refresh never wipes what someone is
   typing, and no listener is ever re-attached by hand.
   ===================================================================== */

// ---------------------------------------------------------------------
// Storage & state
// ---------------------------------------------------------------------
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`chowly_${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(`chowly_${key}`, JSON.stringify(value)); } catch { /* private mode */ }
  },
};

// Older versions stored these as raw strings; read them leniently.
function legacyString(key) {
  const raw = localStorage.getItem(`chowly_${key}`);
  if (raw === null) return "";
  try { return String(JSON.parse(raw)); } catch { return raw; }
}

// Orders placed from this device, as { id, token }. The token comes back
// only when the order is placed, and the server asks for it before showing
// or changing the order: order ids are guessable, the token isn't. Older
// versions stored bare ids. Those orders were placed before tokens existed,
// so the server won't show them to a guest any more: drop them.
function loadMyOrderRefs() {
  const saved = store.get("my_orders", []);
  const list = Array.isArray(saved) ? saved : [];
  const refs = list.filter((r) => r && Number.isInteger(r.id) && typeof r.token === "string" && r.token);
  if (refs.length !== list.length) store.set("my_orders", refs);
  return refs;
}

const ROLES = ["guest", "floor", "manager"];
const STAFF_ROLES = ["floor", "manager"];

const state = {
  role: ROLES.includes(location.hash.slice(1)) ? location.hash.slice(1) : "guest",
  menu: [],
  staff: { waiters: [], chefs: [], bartenders: [] },

  // staff sign-in (the cookie itself is HttpOnly; this mirrors /api/auth/me)
  isStaff: false,
  authConfigured: true,

  // guest
  tableNumber: legacyString("table"),
  customerName: legacyString("customer_name"),
  cart: store.get("cart", {}),            // menu_item_id -> { qty, notes }
  myOrderRefs: loadMyOrderRefs(),         // [{ id, token }], see loadMyOrderRefs
  myOrders: [],
  myRequests: [],
  filter: { category: "all", query: "", tags: [] },
  recs: [],
  recsKey: "",
  drawerOpen: false,
  pastOpen: false,
  feedbackOpen: {},                        // orderId -> "complaint"
  drafts: {},                              // orderId -> { rating, comment, complaint }

  // floor
  actingWaiterId: legacyString("waiter_id"),
  floor: { orders: [], requests: [], stats: null, tab: "active", open: {} },
  seenOrderIds: null,
  seenRequestIds: null,
  prepDrafts: {},                          // orderItemId -> staff id
  resolveDrafts: {},                       // complaintId -> note
  justDone: new Set(),

  // manager
  manager: { days: 7, data: null },

  // modals
  modal: null,
};

const app = document.getElementById("app");
const modalRoot = document.getElementById("modal-root");
const toastEl = document.getElementById("toast");
const tipEl = document.getElementById("chart-tip");

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------
async function api(path, opts = {}) {
  const { headers, ...rest } = opts;
  const res = await fetch(`/api${path}`, {
    ...rest,
    headers: { "Content-Type": "application/json", ...headers },
  });
  if (res.status === 401 && state.isStaff && !path.startsWith("/auth/")) {
    // The staff session ended (expired, or the password was changed).
    setSignedIn(false);
    if (STAFF_ROLES.includes(state.role)) renderSignIn();
    throw new Error("Your staff session has ended. Sign in again.");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: res.statusText }));
    let msg = body.detail || "Something went wrong";
    if (Array.isArray(msg)) msg = msg.map((d) => d.msg).join(". ");
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

const post = (path, body, headers) =>
  api(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers });

// Guest actions on an order prove it's ours with its token. Staff on the
// Floor view don't have one and don't need it: their sign-in cookie does.
function orderTokenHeader(orderId) {
  const ref = state.myOrderRefs.find((r) => r.id === orderId);
  return ref ? { "X-Order-Token": ref.token } : {};
}
const postOrder = (orderId, action, body) => post(`/orders/${orderId}/${action}`, body, orderTokenHeader(orderId));

let toastTimer;
function toast(message, kind = "info") {
  toastEl.textContent = message;
  toastEl.classList.toggle("is-error", kind === "error");
  toastEl.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("is-visible"), 3200);
}
const fail = (err) => toast(err.message || String(err), "error");

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function money(n) {
  return "\u20a6" + Math.round(Number(n) || 0).toLocaleString("en-NG");
}

function plural(n, word, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}

function parseTime(iso) {
  if (!iso) return null;
  // Older API responses had no timezone; they were always UTC.
  return new Date(/[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`);
}

function clock(iso) {
  const d = parseTime(iso);
  return d ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
}

function minutesSince(iso) {
  const d = parseTime(iso);
  return d ? Math.max(0, (Date.now() - d.getTime()) / 60000) : 0;
}

function ago(iso) {
  const m = Math.floor(minutesSince(iso));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ${m % 60} min ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

function isTyping() {
  const el = document.activeElement;
  return !!el && (el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el.tagName === "INPUT" && el.type !== "button"));
}

function splitName(fullName) {
  const trimmed = fullName.trim().replace(/\s+/g, " ");
  const idx = trimmed.indexOf(" ");
  if (idx === -1) return { first_name: trimmed, last_name: "-" };
  return { first_name: trimmed.slice(0, idx), last_name: trimmed.slice(idx + 1) };
}

function shortName(person) {
  if (!person) return "";
  const last = person.last_name && person.last_name !== "-" ? ` ${person.last_name[0]}.` : "";
  return `${person.first_name}${last}`;
}

const menuById = (id) => state.menu.find((m) => m.id === Number(id));

// ---------------------------------------------------------------------
// Icons (inline, stroke-based, inherit currentColor)
// ---------------------------------------------------------------------
const svg = (body, sw = 1.8) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICON = {
  plus: svg('<path d="M12 5v14M5 12h14"/>', 2.4),
  minus: svg('<path d="M5 12h14"/>', 2.4),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>', 2.2),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  print: svg('<path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v7H6z"/>'),
  repeat: svg('<path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 014-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 01-4 4H4"/>'),
  bell: svg('<path d="M6 16V11a6 6 0 1112 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 004 0"/>'),
  receipt: svg('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>'),
  water: svg('<path d="M12 3s6 6.5 6 11a6 6 0 01-12 0c0-4.5 6-11 6-11z"/>'),
  cutlery: svg('<path d="M7 3v8M5 3v5a2 2 0 004 0V3M7 11v10"/><path d="M17 3c-2 1.5-3 4-3 7h3v11"/>'),
  flame: svg('<path d="M12 21c-3.9 0-7-2.8-7-6.5 0-3.4 2.5-5.2 3.6-7.9.4 1.8 1.4 2.9 2.4 3.3.2-3.1 1.6-5.8 4-6.9-.6 2.6.4 4.6 1.8 6.3 1.4 1.6 2.2 3.2 2.2 5.2 0 3.7-3.1 6.5-7 6.5z"/>'),
  leaf: svg('<path d="M5 19c0-8 5-13 15-14-1 10-6 15-14 15"/><path d="M5 19l7-7"/>'),
  sparkle: svg('<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>'),
  star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.8l2.8 5.8 6.4.9-4.6 4.5 1.1 6.3L12 17.3l-5.7 3 1.1-6.3L2.8 9.5l6.4-.9z"/></svg>',
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 2.4),
  download: svg('<path d="M12 4v11M7 10l5 5 5-5"/><path d="M4 20h16"/>'),
  qr: svg('<rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18h2M18 14h2"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>'),
  refresh: svg('<path d="M20 11a8 8 0 10-2.3 5.7"/><path d="M20 4v7h-7"/>'),
};

const TAG_META = {
  spicy: { label: "Spicy", icon: ICON.flame },
  vegetarian: { label: "Vegetarian", icon: ICON.leaf },
  signature: { label: "House favourite", icon: ICON.sparkle },
};

const SERVICE_KINDS = {
  waiter: { label: "Call a waiter", icon: ICON.bell, floor: "is calling a waiter" },
  bill: { label: "Bring the bill", icon: ICON.receipt, floor: "wants the bill" },
  water: { label: "Water, please", icon: ICON.water, floor: "would like water" },
  cutlery: { label: "Cutlery", icon: ICON.cutlery, floor: "needs cutlery" },
};

const PAYMENT_LABELS = { card: "card", transfer: "bank transfer", cash: "cash" };

// ---------------------------------------------------------------------
// Photos and avatars
// ---------------------------------------------------------------------
const MENU_PHOTOS = {
  "Jollof Rice & Grilled Chicken": "jollof_rice_and_grilled_chicken.jpg",
  "Suya Platter": "suya_platter.jpg",
  "Pounded Yam & Egusi Soup": "pounded_yam_and_egusi_soup.jpg",
  "Peppered Snails": "peppered_snail.jpg",
  "Plantain & Fish Pepper Soup": "plantain_and_fish_pepper_stew.jpg",
  "Chapman": "chapman.jpg",
  "Zobo": "zobo.jpg",
  "Palm Wine": "palm_wine.jpg",
  "Chilled Star Lager": "star_lager.jpg",
  "Fresh Pineapple Juice": "pineapple_juice.jpg",
};

function photoHtml(item, cls) {
  const file = MENU_PHOTOS[item.item_name];
  if (file) {
    return `<img class="${cls}" src="/static/images/food/${file}" alt="" loading="lazy">`;
  }
  // New dishes added from the manager view get an adire tile until a photo exists.
  return `<div class="${cls} dish-photo--blank" aria-hidden="true">${esc(item.item_name.trim()[0] || "?")}</div>`;
}

// Brand indigo plus the derived ink shades: white initials pass AA on each (5.4:1 or more).
const AVATAR_COLORS = ["#1D3264", "#A9512D", "#566B5A", "#9C3B2E", "#2B4A8C", "#7A5C17"];
function avatar(person, size = "") {
  if (!person) return "";
  const name = `${person.first_name} ${person.last_name}`;
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  const initials = `${person.first_name[0] || ""}${(person.last_name || "")[0] || ""}`.toUpperCase();
  return `<span class="avatar${size ? ` avatar--${size}` : ""}" style="background:${AVATAR_COLORS[hash % AVATAR_COLORS.length]}" aria-hidden="true">${esc(initials)}</span>`;
}

function tagsHtml(item, withPopular = true) {
  const tags = item.tags
    .filter((t) => TAG_META[t])
    .map((t) => `<span class="tag tag--${t}">${TAG_META[t].icon}${TAG_META[t].label}</span>`);
  if (withPopular && item.is_popular) tags.unshift(`<span class="tag tag--popular">Popular</span>`);
  return tags.join("");
}

// ---------------------------------------------------------------------
// Theme & role switching
// ---------------------------------------------------------------------
function syncThemeButton() {
  const dark = document.documentElement.dataset.theme === "dark";
  const btn = document.getElementById("theme-toggle");
  btn.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
  document.querySelector('meta[name="theme-color"]').content = dark ? "#0F1830" : "#1D3264";
}

document.getElementById("theme-toggle").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme === "dark";
  if (dark) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = "dark";
  localStorage.setItem("chowly_theme", dark ? "light" : "dark");
  syncThemeButton();
});

function setRole(role, { fromHash = false } = {}) {
  if (!ROLES.includes(role)) role = "guest";
  state.role = role;
  document.querySelectorAll(".role-btn").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.role === role)));
  if (!fromHash && location.hash.slice(1) !== role) history.replaceState(null, "", role === "guest" ? location.pathname + location.search : `#${role}`);
  closeModal();
  state.drawerOpen = false;
  app.innerHTML = `<div class="page"><p class="empty" style="margin-top:40px">Loading\u2026</p></div>`;
  refresh(true).then(() => window.scrollTo({ top: 0 }));
}

document.querySelectorAll(".role-btn").forEach((btn) => btn.addEventListener("click", () => setRole(btn.dataset.role)));
window.addEventListener("hashchange", () => setRole(location.hash.slice(1) || "guest", { fromHash: true }));

// ---------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------
async function loadMenu() {
  state.menu = await api("/menu");
}

async function loadMyOrders() {
  if (!state.myOrderRefs.length) {
    state.myOrders = [];
    return;
  }
  const previous = new Map(state.myOrders.map((o) => [o.id, o.status]));
  const recent = state.myOrderRefs.slice(-50);
  const ids = recent.map((r) => r.id).join(",");
  const tokens = recent.map((r) => encodeURIComponent(r.token)).join(",");
  const orders = await api(`/orders?ids=${ids}&tokens=${tokens}`);
  state.myOrders = orders.sort((a, b) => b.id - a.id);
  // Let the guest know when something changes while they're looking elsewhere.
  for (const o of state.myOrders) {
    const before = previous.get(o.id);
    if (!before || before === o.status) continue;
    if (o.status === "assigned" && o.waiter) toast(`${o.waiter.first_name} has picked up order ${o.id}`);
    if (o.status === "served") toast(`Order ${o.id} is on its way to your table`);
  }
}

async function loadMyRequests() {
  const t = Number(state.tableNumber);
  state.myRequests = t > 0 ? await api(`/service-requests?table_number=${t}`).catch(() => []) : [];
}

async function loadFloor() {
  const [orders, requests, stats] = await Promise.all([
    api("/orders"),
    api("/service-requests"),
    api("/stats/today").catch(() => null),
  ]);
  // Announce anything new since the last refresh (but not on first load).
  if (state.seenOrderIds) {
    const fresh = orders.filter((o) => o.status === "placed" && !state.seenOrderIds.has(o.id));
    if (fresh.length) toast(fresh.length === 1 ? `New order from table ${fresh[0].table_number}` : `${fresh.length} new orders`);
  }
  if (state.seenRequestIds) {
    const freshReq = requests.filter((r) => !state.seenRequestIds.has(r.id));
    if (freshReq.length) toast(`Table ${freshReq[0].table_number} ${SERVICE_KINDS[freshReq[0].kind].floor}`);
  }
  state.seenOrderIds = new Set(orders.map((o) => o.id));
  state.seenRequestIds = new Set(requests.map((r) => r.id));
  Object.assign(state.floor, { orders, requests, stats });
}

async function loadManager() {
  state.manager.data = await api(`/analytics?days=${state.manager.days}&tz_offset=${new Date().getTimezoneOffset()}`);
}

async function refresh(full = false) {
  try {
    if (STAFF_ROLES.includes(state.role) && !state.isStaff) {
      renderSignIn();
      return;
    }
    if (state.role === "guest") {
      await Promise.all([loadMenu(), loadMyOrders(), loadMyRequests()]);
      pruneCart();
      if (full) renderGuest();
      else {
        renderHeroService();
        renderMyOrders();
        renderMenuSections();
        renderOrderPanel();
      }
    } else if (state.role === "floor") {
      await Promise.all([loadMenu(), loadFloor()]);
      renderFloor();
    } else {
      await Promise.all([loadMenu(), loadManager()]);
      renderManager();
    }
    tickTimers();
  } catch (err) {
    fail(err);
  }
}

// =====================================================================
// STAFF SIGN-IN (Floor and Manager are locked until then)
// =====================================================================
function setSignedIn(signedIn) {
  state.isStaff = signedIn;
  if (!signedIn) {
    state.staff = { waiters: [], chefs: [], bartenders: [] };
    Object.assign(state.floor, { orders: [], requests: [], stats: null });
    state.manager.data = null;
    state.seenOrderIds = null;
    state.seenRequestIds = null;
  }
  document.querySelectorAll(".role-btn").forEach((b) => {
    const locked = STAFF_ROLES.includes(b.dataset.role) && !signedIn;
    b.classList.toggle("is-locked", locked);
    if (locked) b.setAttribute("aria-label", `${b.textContent.trim()}, staff sign-in needed`);
    else b.removeAttribute("aria-label");
  });
}

function renderSignIn() {
  const view = state.role === "manager" ? "Manager" : "Floor";
  document.title = "Staff sign-in, Chowly";
  closeModal();
  app.innerHTML = `
    <div class="page">
      <section class="panel signin">
        <span class="signin-icon">${ICON.lock}</span>
        <h1 class="page-title">Staff sign-in</h1>
        ${
          state.authConfigured
            ? `<p class="page-lede">${view} is for restaurant staff. Enter the staff password to continue.</p>
               <form id="signin-form" class="signin-form" novalidate>
                 <label class="field"><span class="field-label">Staff password</span>
                   <input class="input" id="staff-password" name="password" type="password" autocomplete="current-password" required></label>
                 <p class="signin-error" id="signin-error" role="alert"></p>
                 <button class="btn btn-primary btn-block" type="submit" id="signin-submit">Sign in</button>
               </form>`
            : `<p class="page-lede">Staff sign-in isn't set up on this server yet. Set the <code>STAFF_PASSWORD</code> environment variable and restart the app.</p>`
        }
        <button type="button" class="btn btn-quiet btn-block" data-action="go-guest">Back to the menu</button>
      </section>
    </div>`;
  document.getElementById("staff-password")?.focus();
}

async function signIn(form) {
  const input = form.querySelector("#staff-password");
  const error = form.querySelector("#signin-error");
  const button = form.querySelector("#signin-submit");
  if (!input.value) {
    error.textContent = "Enter the staff password.";
    input.focus();
    return;
  }
  button.disabled = true;
  error.textContent = "";
  try {
    await post("/auth/login", { password: input.value });
    setSignedIn(true);
    state.staff = await api("/staff");
    toast("Signed in");
    app.innerHTML = `<div class="page"><p class="empty" style="margin-top:40px">Loading\u2026</p></div>`;
    await refresh(true);
  } catch (err) {
    error.textContent = err.message;
    button.disabled = false;
    input.select();
  }
}

async function signOut() {
  try {
    await post("/auth/logout");
  } catch (err) {
    fail(err);
    return;
  }
  setSignedIn(false);
  toast("Signed out");
  renderSignIn();
}

document.addEventListener("submit", (e) => {
  if (e.target.id !== "signin-form") return;
  e.preventDefault();
  signIn(e.target);
});

// =====================================================================
// GUEST
// =====================================================================
function renderGuest() {
  app.innerHTML = `
    <section class="hero" aria-labelledby="hero-title">
      <div class="hero-inner">
        <div>
          <h1 id="hero-title">${heroHeadline()}</h1>
          <p class="hero-lede">Order from your seat. It goes straight to the kitchen and bar, and you can follow it here until it reaches your table.</p>
          <div class="hero-form">
            <label class="field">
              <span class="field-label">Your name</span>
              <input class="input" id="guest-name" data-bind="customerName" type="text" autocomplete="name" value="${esc(state.customerName)}" placeholder="Daniel Adeyemi">
            </label>
            <label class="field">
              <span class="field-label">Table</span>
              <input class="input num" id="guest-table" data-bind="tableNumber" type="number" inputmode="numeric" min="1" value="${esc(state.tableNumber)}" placeholder="5">
            </label>
          </div>
        </div>
        <div class="service" id="hero-service"></div>
      </div>
    </section>

    <div class="page">
      <div id="my-orders"></div>
      <div class="guest-layout">
        <div class="menu-col">
          <div class="menu-toolbar" role="search">
            <div class="segmented" role="group" aria-label="Show">
              ${[["all", "Everything"], ["food", "Food"], ["drink", "Drinks"]]
                .map(([v, l]) => `<button type="button" data-action="filter-category" data-value="${v}" aria-pressed="${state.filter.category === v}">${l}</button>`)
                .join("")}
            </div>
            <label class="search">
              <span class="visually-hidden">Search the menu</span>
              ${ICON.search}
              <input class="input" id="menu-search" type="search" placeholder="Search dishes and drinks" value="${esc(state.filter.query)}">
            </label>
            <div class="filter-chips" role="group" aria-label="Filter">
              ${Object.entries(TAG_META)
                .map(([t, m]) => `<button type="button" class="filter-chip" data-action="filter-tag" data-value="${t}" aria-pressed="${state.filter.tags.includes(t)}">${m.icon}${m.label}</button>`)
                .join("")}
            </div>
          </div>
          <div id="menu-sections"></div>
          <div id="past-orders"></div>
        </div>
        <aside class="order-panel${state.drawerOpen ? " is-open" : ""}" id="order-panel" aria-label="Your order"></aside>
      </div>
    </div>
    <button type="button" class="cart-fab" id="cart-fab" data-action="open-drawer"></button>
    ${state.drawerOpen ? '<div class="drawer-scrim" data-action="close-drawer"></div>' : ""}
  `;
  renderHeroService();
  renderMyOrders();
  renderMenuSections();
  renderOrderPanel();
}

function heroHeadline() {
  const t = Number(state.tableNumber);
  return t > 0 ? `Table ${t}, what are we eating tonight?` : "What are we eating tonight?";
}

function renderHeroService() {
  const el = document.getElementById("hero-service");
  if (!el) return;
  const pending = new Map(state.myRequests.map((r) => [r.kind, r]));
  el.innerHTML = `
    <h2>Need something?</h2>
    <p>${Number(state.tableNumber) > 0 ? "Tap once and a waiter sees it on the floor." : "Add your table number and a waiter will come to you."}</p>
    <div class="service-grid">
      ${Object.entries(SERVICE_KINDS)
        .map(([kind, meta]) => {
          const req = pending.get(kind);
          const sub = !req
            ? ""
            : req.status === "acknowledged" && req.waiter
            ? `<small>${esc(req.waiter.first_name)} is on the way</small>`
            : `<small>Asked ${ago(req.created_at)}</small>`;
          return `<button type="button" class="service-btn${req ? " is-pending" : ""}" data-action="service" data-kind="${kind}">${meta.icon}<span>${meta.label}${sub}</span></button>`;
        })
        .join("")}
    </div>`;
}

// ----- menu -----
function visibleMenu() {
  const q = state.filter.query.trim().toLowerCase();
  return state.menu.filter((item) => {
    if (item.availability_status === "sold_out") return false;
    if (state.filter.category !== "all" && item.item_type !== state.filter.category) return false;
    if (state.filter.tags.length && !state.filter.tags.every((t) => item.tags.includes(t))) return false;
    if (q && !`${item.item_name} ${item.description || ""}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderMenuSections() {
  const el = document.getElementById("menu-sections");
  if (!el) return;
  const items = visibleMenu();
  const groups = [
    ["food", "Food", "Cooked to order. Bigger plates take a little longer."],
    ["drink", "Drinks", "From the bar, usually with you in a few minutes."],
  ];
  const html = groups
    .map(([type, title, hint]) => {
      const list = items.filter((i) => i.item_type === type);
      if (!list.length) return "";
      return `
        <section class="menu-section" aria-labelledby="menu-${type}">
          <div class="section-head">
            <h2 id="menu-${type}">${title}</h2>
            <p>${hint}</p>
          </div>
          <div class="menu-grid">${list.map(dishCardHtml).join("")}</div>
        </section>`;
    })
    .join("");

  const soldOut = state.menu.filter((m) => m.availability_status === "sold_out");
  el.innerHTML =
    html ||
    `<div class="empty no-results"><strong>Nothing matches that.</strong>Try another word, or clear the filters to see the whole menu.
      <div style="margin-top:14px"><button type="button" class="btn btn-quiet btn-small" data-action="clear-filters">Clear filters</button></div></div>`;
  if (soldOut.length && html) {
    el.insertAdjacentHTML(
      "beforeend",
      `<p class="order-hint" style="margin-top:18px">Sold out for now: ${soldOut.map((m) => esc(m.item_name)).join(", ")}.</p>`
    );
  }
}

function dishCardHtml(item) {
  const line = state.cart[item.id];
  const qty = line ? line.qty : 0;
  return `
    <article class="dish${qty ? " is-in-cart" : ""}">
      <button type="button" class="dish-photo-btn" data-action="open-item" data-id="${item.id}" aria-label="${esc(item.item_name)}: details and special requests">
        ${photoHtml(item, "dish-photo")}
      </button>
      ${item.is_popular ? `<div class="dish-badges"><span class="tag tag--popular">Popular</span></div>` : ""}
      ${qty ? `<span class="dish-count" aria-label="${qty} in your order">${qty}</span>` : ""}
      <div class="dish-body">
        <h3 class="dish-name">${esc(item.item_name)}</h3>
        ${item.description ? `<p class="dish-desc">${esc(item.description)}</p>` : ""}
        <div class="dish-tags">${tagsHtml(item, false)}</div>
        <div class="dish-foot">
          <div><span class="dish-price">${money(item.price)}</span><span class="dish-time">About ${item.prep_time_minutes} min</span></div>
          <button type="button" class="add-btn" data-action="add" data-id="${item.id}" aria-label="Add ${esc(item.item_name)} to your order">${ICON.plus}</button>
        </div>
      </div>
    </article>`;
}

// ----- cart -----
function saveCart() {
  store.set("cart", state.cart);
}

function pruneCart() {
  // Drop anything that no longer exists or just sold out.
  let removed = [];
  for (const id of Object.keys(state.cart)) {
    const item = menuById(id);
    if (!item || item.availability_status === "sold_out") {
      if (item) removed.push(item.item_name);
      delete state.cart[id];
    }
  }
  if (removed.length) {
    saveCart();
    toast(`${removed.join(", ")} just sold out and came off your order`);
  }
}

function cartEntries() {
  return Object.entries(state.cart)
    .map(([id, line]) => ({ item: menuById(id), ...line }))
    .filter((l) => l.item);
}

function addToCart(id, qty = 1, notes) {
  const line = state.cart[id] || { qty: 0, notes: "" };
  line.qty += qty;
  if (notes !== undefined) line.notes = notes;
  if (line.qty <= 0) delete state.cart[id];
  else state.cart[id] = line;
  saveCart();
  renderMenuSections();
  renderOrderPanel();
}

function renderOrderPanel() {
  const panel = document.getElementById("order-panel");
  const fab = document.getElementById("cart-fab");
  if (!panel) return;
  const lines = cartEntries();
  const count = lines.reduce((s, l) => s + l.qty, 0);
  const total = lines.reduce((s, l) => s + l.qty * l.item.price, 0);
  const longest = lines.reduce((m, l) => Math.max(m, l.item.prep_time_minutes), 0);

  if (fab) {
    fab.classList.toggle("has-items", count > 0 && !state.drawerOpen);
    fab.innerHTML = `<span>View your order (${count})</span><span class="num">${money(total)}</span>`;
  }

  const body = !lines.length
    ? `<div class="order-panel-empty"><strong>Nothing here yet.</strong>Tap + on anything you fancy. You can add a note for the kitchen before you send it.</div>`
    : lines
        .map(
          (l) => `
      <div class="cart-line">
        ${photoHtml(l.item, "cart-thumb")}
        <div>
          <div class="cart-line-name">${esc(l.item.item_name)}</div>
          <div class="cart-line-price">${money(l.item.price * l.qty)}</div>
          ${l.notes ? `<div class="cart-note">\u201c${esc(l.notes)}\u201d</div>` : ""}
          <button type="button" class="note-btn" data-action="open-item" data-id="${l.item.id}">${l.notes ? "Change note" : "Add a note"}</button>
        </div>
        <div class="stepper" role="group" aria-label="Quantity of ${esc(l.item.item_name)}">
          <button type="button" data-action="dec" data-id="${l.item.id}" aria-label="One less">${ICON.minus}</button>
          <output>${l.qty}</output>
          <button type="button" data-action="add" data-id="${l.item.id}" aria-label="One more">${ICON.plus}</button>
        </div>
      </div>`
        )
        .join("");

  const recs = lines.length ? state.recs.map((r) => ({ ...r, item: menuById(r.menu_item_id) })).filter((r) => r.item && !state.cart[r.item.id] && r.item.availability_status !== "sold_out") : [];
  const recsHtml = recs.length
    ? `<div class="recs">
        <h3>Goes well with your order</h3>
        ${recs
          .map(
            (r) => `
          <div class="rec">
            ${photoHtml(r.item, "cart-thumb")}
            <div><div class="rec-name">${esc(r.item.item_name)} <span class="num" style="font-weight:500">${money(r.item.price)}</span></div><div class="rec-why">${esc(r.reason)}</div></div>
            <button type="button" class="add-btn" data-action="add" data-id="${r.item.id}" aria-label="Add ${esc(r.item.item_name)}">${ICON.plus}</button>
          </div>`
          )
          .join("")}
      </div>`
    : "";

  panel.classList.toggle("is-open", state.drawerOpen);
  panel.innerHTML = `
    <div class="order-panel-head">
      <h2>Your order</h2>
      <span>${count ? plural(count, "item") : ""}</span>
      <button type="button" class="icon-btn drawer-close" data-action="close-drawer" aria-label="Close your order">${ICON.close}</button>
    </div>
    <div class="order-panel-body">${body}${recsHtml}</div>
    ${
      lines.length
        ? `<div class="order-panel-foot">
            <div class="order-sum"><span>Total</span><strong>${money(total)}</strong></div>
            <p class="order-hint">Ready in about ${longest} min once the kitchen starts. You pay at the end, from this page.</p>
            <button type="button" class="btn btn-primary btn-block" data-action="place-order">Send order to the kitchen</button>
          </div>`
        : ""
    }`;
  scheduleRecs();
}

let recsTimer;
function scheduleRecs() {
  const key = Object.keys(state.cart).sort().join(",");
  if (key === state.recsKey) return;
  clearTimeout(recsTimer);
  recsTimer = setTimeout(async () => {
    state.recsKey = key;
    state.recs = key ? await api(`/recommendations?item_ids=${key}&limit=3`).catch(() => []) : [];
    if (state.role === "guest") renderOrderPanel();
  }, 250);
}

async function placeOrder() {
  const table = Number(state.tableNumber);
  if (!state.customerName.trim()) {
    toast("Add your name at the top so the waiter knows whose order it is", "error");
    closeDrawer();
    document.getElementById("guest-name")?.focus();
    return;
  }
  if (!(table > 0)) {
    toast("Add your table number at the top first", "error");
    closeDrawer();
    document.getElementById("guest-table")?.focus();
    return;
  }
  const items = cartEntries().map((l) => ({ menu_item_id: l.item.id, quantity: l.qty, notes: l.notes || null }));
  try {
    const order = await post("/orders", {
      table_number: table,
      customer: { ...splitName(state.customerName), phone_number: null },
      items,
    });
    state.cart = {};
    saveCart();
    state.myOrderRefs.push({ id: order.id, token: order.guest_token });
    store.set("my_orders", state.myOrderRefs);
    state.myOrders.unshift(order);
    state.drawerOpen = false;
    renderGuest();
    toast(`Order ${order.id} sent. Ready in about ${order.predicted_wait_minutes} min`);
    document.getElementById("my-orders")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    fail(err);
    refresh();
  }
}

function openDrawer() {
  state.drawerOpen = true;
  renderGuest();
  document.querySelector(".order-panel .drawer-close")?.focus();
}

function closeDrawer() {
  if (!state.drawerOpen) return;
  state.drawerOpen = false;
  renderGuest();
}

// ----- the guest's own orders -----
function renderMyOrders() {
  const active = state.myOrders.filter((o) => ["placed", "assigned", "served"].includes(o.status));
  const past = state.myOrders.filter((o) => !["placed", "assigned", "served"].includes(o.status));

  const activeEl = document.getElementById("my-orders");
  if (activeEl) {
    activeEl.innerHTML = active.length
      ? `<div class="section-head"><h2>Your orders</h2><p>This page updates by itself.</p></div>
         <div class="ticket-list">${active.map(guestTicketHtml).join("")}</div>`
      : "";
  }
  const pastEl = document.getElementById("past-orders");
  if (pastEl) {
    pastEl.innerHTML = past.length
      ? `<details class="drawer-section" data-toggle="past"${state.pastOpen ? " open" : ""}>
          <summary>Earlier orders <span>${past.length}</span></summary>
          <div class="drawer-body"><div class="ticket-list">${past.map(guestTicketHtml).join("")}</div></div>
        </details>`
      : "";
  }
}

function prepStarted(order) {
  return order.preparations.some((p) => p.status === "completed");
}

function stageIndex(order) {
  switch (order.status) {
    case "placed": return 0;
    case "assigned": return prepStarted(order) ? 2 : 1;
    case "served": return 3;
    case "paid": return 5;
    default: return -1;
  }
}

function progressHtml(order) {
  const stage = stageIndex(order);
  if (stage < 0) return "";
  const steps = ["Sent", "Picked up", "Cooking", "Served", "Paid"];
  return `<ol class="progress" aria-label="Order progress">
    ${steps
      .map((s, i) => `<li class="${i < stage ? "is-done" : i === stage ? "is-current" : ""}"${i === stage ? ' aria-current="step"' : ""}>${s}</li>`)
      .join("")}
  </ol>`;
}

function etaHtml(order) {
  if (order.status === "placed" || order.status === "assigned") {
    const start = parseTime(order.order_time);
    const target = new Date(start.getTime() + order.predicted_wait_minutes * 60000).toISOString();
    return `<div class="eta" data-eta="${target}">${ICON.clock}<span data-eta-text>${etaText(target)}</span></div>`;
  }
  if (order.actual_wait_minutes != null && order.status !== "cancelled") {
    return `<div class="eta">${ICON.check}<span>Served ${Math.max(1, Math.round(order.actual_wait_minutes))} min after you ordered</span></div>`;
  }
  return "";
}

function etaText(targetIso) {
  const left = (parseTime(targetIso).getTime() - Date.now()) / 60000;
  if (left > 0.5) return `Ready in about <strong>${Math.max(1, Math.round(left))} min</strong>, around ${clock(targetIso)}`;
  const late = Math.max(1, Math.round(-left));
  return `Taking <strong>${late} min</strong> longer than we said. Tap Call a waiter if you'd like an update.`;
}

function itemsHtml(order) {
  return `<div class="ticket-items">
    ${order.items
      .map(
        (i) => `<div class="ticket-row">
          <span class="qty">${i.quantity}\u00d7</span>
          <span>${esc(i.menu_item.item_name)}</span>
          <span class="price">${money(i.subtotal)}</span>
          ${i.notes ? `<span class="note">\u201c${esc(i.notes)}\u201d</span>` : ""}
        </div>`
      )
      .join("")}
  </div>
  <div class="ticket-total"><span>Total</span><strong>${money(order.total_amount)}</strong></div>`;
}

function paidLine(order) {
  if (!order.payment) return "";
  const p = order.payment;
  const method = PAYMENT_LABELS[p.payment_method] || "pretend payment";
  const tip = p.tip_amount ? `, plus ${money(p.tip_amount)} tip` : "";
  return `<div class="ticket-paid-line">Paid by ${method}${tip}. Reference ${esc(p.transaction_reference)}</div>`;
}

function guestStatus(order) {
  return {
    placed: ["Waiting for a waiter", "placed"],
    assigned: prepStarted(order) ? ["Being prepared", "assigned"] : [`${order.waiter ? esc(order.waiter.first_name) : "A waiter"} has it`, "assigned"],
    served: ["Served", "served"],
    paid: ["Paid", ""],
    cancelled: ["Cancelled", ""],
  }[order.status];
}

function guestTicketHtml(order) {
  const [label, tone] = guestStatus(order);
  const cancellable = order.status === "placed" || (order.status === "assigned" && !prepStarted(order));
  const actions = [];
  if (order.status === "served") actions.push(`<button type="button" class="btn btn-primary" data-action="pay" data-order="${order.id}">Pay the bill</button>`);
  if (order.status !== "cancelled") actions.push(`<button type="button" class="btn btn-quiet btn-small" data-action="print" data-order="${order.id}">${ICON.print}${order.payment ? "Receipt" : "Print"}</button>`);
  if (["served", "paid", "cancelled"].includes(order.status)) actions.push(`<button type="button" class="btn btn-quiet btn-small" data-action="reorder" data-order="${order.id}">${ICON.repeat}Order again</button>`);
  if (cancellable) actions.push(`<button type="button" class="btn btn-danger btn-small" data-action="cancel" data-order="${order.id}">Cancel order</button>`);

  return `
    <article class="ticket ticket--${order.status}" aria-label="Order ${order.id}">
      <div class="ticket-stub"><small>Table</small><strong>${order.table_number}</strong></div>
      <div class="ticket-main">
        <div class="ticket-head">
          <div><h3 class="ticket-title">Order ${order.id}</h3><div class="ticket-who">Sent at ${clock(order.order_time)}</div></div>
          <span class="status-pill${tone ? ` status-pill--${tone}` : ""}">${label}</span>
        </div>
        ${progressHtml(order)}
        ${etaHtml(order)}
        ${itemsHtml(order)}
        ${paidLine(order)}
        <div class="ticket-actions">${actions.join("")}</div>
        ${guestFeedbackHtml(order)}
      </div>
    </article>`;
}

function guestFeedbackHtml(order) {
  const parts = [];
  if (order.rating) {
    parts.push(`<div class="ticket-note ticket-note--rating"><strong>You rated this ${order.rating.rating_value} out of 5.</strong>${order.rating.comment ? ` \u201c${esc(order.rating.comment)}\u201d` : ""}</div>`);
  }
  if (order.complaint) {
    parts.push(`<div class="ticket-note ticket-note--complaint"><strong>You told us:</strong> \u201c${esc(order.complaint.description)}\u201d</div>`);
    if (order.complaint.status === "resolved") {
      parts.push(`<div class="ticket-note ticket-note--resolved"><strong>The restaurant replied:</strong> ${esc(order.complaint.resolution_note || "Resolved")}</div>`);
    }
  }
  const canFeedback = ["served", "paid"].includes(order.status);
  if (canFeedback && (!order.rating || !order.complaint)) {
    const draft = state.drafts[order.id] || {};
    const block = [];
    if (!order.rating) {
      block.push(`
        <h4>How was it?</h4>
        <div class="stars" role="radiogroup" aria-label="Rating out of 5">
          ${[1, 2, 3, 4, 5]
            .map((n) => `<button type="button" class="star${n <= (draft.rating || 0) ? " is-on" : ""}" role="radio" aria-checked="${n === draft.rating}" aria-label="${n} out of 5" data-action="star" data-order="${order.id}" data-value="${n}">${ICON.star}</button>`)
            .join("")}
        </div>
        <textarea class="textarea" data-draft="comment" data-order="${order.id}" placeholder="Anything you'd like to add? (optional)" rows="2">${esc(draft.comment || "")}</textarea>
        <button type="button" class="btn btn-ink btn-small" style="justify-self:start" data-action="rate" data-order="${order.id}">Send rating</button>`);
    }
    if (!order.complaint) {
      if (state.feedbackOpen[order.id] === "complaint") {
        block.push(`
          <h4>What went wrong?</h4>
          <textarea class="textarea" data-draft="complaint" data-order="${order.id}" placeholder="Tell the manager what happened. They'll reply here.">${esc(draft.complaint || "")}</textarea>
          <button type="button" class="btn btn-quiet btn-small" style="justify-self:start" data-action="complain" data-order="${order.id}">Send to the manager</button>`);
      } else {
        block.push(`<button type="button" class="feedback-toggle" data-action="open-complaint" data-order="${order.id}">Something wrong with this order?</button>`);
      }
    }
    parts.push(`<div class="feedback">${block.join("")}</div>`);
  }
  return parts.join("");
}

async function requestService(kind) {
  const table = Number(state.tableNumber);
  if (!(table > 0)) {
    toast("Add your table number first so we know where to come", "error");
    document.getElementById("guest-table")?.focus();
    return;
  }
  try {
    await post("/service-requests", { table_number: table, kind });
    await loadMyRequests();
    renderHeroService();
    toast(kind === "bill" ? "A waiter is bringing your bill" : "Done. A waiter has been told");
  } catch (err) {
    fail(err);
  }
}

function reorder(orderId) {
  const order = state.myOrders.find((o) => o.id === orderId);
  if (!order) return;
  let added = 0;
  const skipped = [];
  for (const i of order.items) {
    const item = menuById(i.menu_item.id);
    if (!item || item.availability_status === "sold_out") {
      skipped.push(i.menu_item.item_name);
      continue;
    }
    const line = state.cart[item.id] || { qty: 0, notes: i.notes || "" };
    line.qty += i.quantity;
    state.cart[item.id] = line;
    added += i.quantity;
  }
  saveCart();
  renderMenuSections();
  renderOrderPanel();
  if (added) toast(`Added ${plural(added, "item")} to your order${skipped.length ? `. ${skipped.join(", ")} is sold out` : ""}`);
  else toast("Everything from that order is sold out right now", "error");
  if (added && window.matchMedia("(max-width: 1080px)").matches) openDrawer();
}

// =====================================================================
// MODALS: dish details, payment, menu editor
// =====================================================================
function openModal(modal) {
  state.modal = { ...modal, returnFocus: document.activeElement };
  renderModal();
  document.body.style.overflow = "hidden";
  const first = modalRoot.querySelector("[data-autofocus]") || modalRoot.querySelector(".modal button, .modal input");
  if (first) first.focus();
}

function closeModal() {
  if (!state.modal) return;
  const back = state.modal.returnFocus;
  state.modal = null;
  modalRoot.innerHTML = "";
  document.body.style.overflow = "";
  if (back && document.contains(back)) back.focus();
}

function renderModal() {
  const m = state.modal;
  if (!m) return;
  let inner = "";
  if (m.type === "item") inner = itemModalHtml(m);
  if (m.type === "pay") inner = payModalHtml(m);
  if (m.type === "dish") inner = dishEditorHtml(m);
  // Re-render only the contents once the modal is open, so choosing a tip
  // or changing the split doesn't replay the opening animation.
  const existing = modalRoot.querySelector(".modal-content");
  if (existing) {
    existing.innerHTML = inner;
    return;
  }
  modalRoot.innerHTML = `
    <div class="modal-backdrop" data-action="backdrop">
      <div class="modal modal-wrap" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <button type="button" class="icon-btn modal-close" data-action="close-modal" aria-label="Close">${ICON.close}</button>
        <div class="modal-content">${inner}</div>
      </div>
    </div>`;
}

// ----- dish details -----
function itemModalHtml(m) {
  const item = menuById(m.id);
  if (!item) return "";
  return `
    ${photoHtml(item, "modal-photo")}
    <div class="modal-body">
      <div>
        <h2 class="modal-title" id="modal-title">${esc(item.item_name)}</h2>
        <div class="dish-tags" style="margin-top:10px">${tagsHtml(item)}</div>
      </div>
      ${item.description ? `<p class="modal-text">${esc(item.description)}</p>` : ""}
      <p class="modal-text">${money(item.price)} each. Usually about ${item.prep_time_minutes} min.</p>
      <label class="field">
        <span class="field-label">Anything the ${item.item_type === "food" ? "kitchen" : "bar"} should know?</span>
        <textarea class="textarea" id="item-note" maxlength="140" rows="2" placeholder="${item.item_type === "food" ? "Less pepper, no onions, sauce on the side" : "No ice, extra cucumber"}" data-autofocus>${esc(m.notes)}</textarea>
      </label>
      <div class="modal-row">
        <div class="stepper" role="group" aria-label="Quantity">
          <button type="button" data-action="modal-qty" data-delta="-1" aria-label="One less">${ICON.minus}</button>
          <output id="item-qty">${m.qty}</output>
          <button type="button" data-action="modal-qty" data-delta="1" aria-label="One more">${ICON.plus}</button>
        </div>
        <button type="button" class="btn btn-primary" data-action="modal-add" id="item-confirm">${itemConfirmLabel(m, item)}</button>
      </div>
    </div>`;
}

function itemConfirmLabel(m, item) {
  if (m.qty === 0) return "Remove from order";
  return `${m.editing ? "Update order" : "Add to order"}, ${money(item.price * m.qty)}`;
}

function openItem(id) {
  const line = state.cart[id];
  openModal({ type: "item", id: Number(id), qty: line ? line.qty : 1, notes: line ? line.notes : "", editing: !!line });
}

// ----- payment -----
function payModalHtml(m) {
  const order = findOrder(m.orderId);
  if (!order) return "";
  return `
    <div class="modal-body">
      <div>
        <h2 class="modal-title" id="modal-title">Pay for order ${order.id}</h2>
        <p class="modal-text" style="margin-top:6px">This is a pretend payment. Nothing is charged.</p>
      </div>
      <div class="field">
        <span class="field-label">How are you paying?</span>
        <div class="segmented" role="group" aria-label="Payment method">
          ${Object.entries(PAYMENT_LABELS)
            .map(([v, l]) => `<button type="button" data-action="pay-method" data-value="${v}" aria-pressed="${m.method === v}">${l[0].toUpperCase() + l.slice(1)}</button>`)
            .join("")}
        </div>
      </div>
      <div class="field">
        <span class="field-label">Add a tip for the team?</span>
        <div class="segmented" role="group" aria-label="Tip">
          ${[0, 5, 10, 15]
            .map((p) => `<button type="button" data-action="pay-tip" data-value="${p}" aria-pressed="${m.tipPct === p}">${p ? `${p}%` : "No tip"}</button>`)
            .join("")}
          <button type="button" data-action="pay-tip" data-value="custom" aria-pressed="${m.tipPct === "custom"}">Other</button>
        </div>
        ${m.tipPct === "custom" ? `<input class="input num" id="custom-tip" type="number" min="0" step="100" inputmode="numeric" placeholder="Amount in naira" value="${esc(m.customTip)}" style="max-width:220px" data-autofocus>` : ""}
      </div>
      <div class="field">
        <span class="field-label">Splitting the bill?</span>
        <div class="modal-row" style="justify-content:flex-start">
          <div class="stepper" role="group" aria-label="Number of people">
            <button type="button" data-action="pay-split" data-delta="-1" aria-label="Fewer people">${ICON.minus}</button>
            <output>${m.split}</output>
            <button type="button" data-action="pay-split" data-delta="1" aria-label="More people">${ICON.plus}</button>
          </div>
          <span class="modal-text">${m.split === 1 ? "One person pays" : `Split between ${m.split} people`}</span>
        </div>
      </div>
      <div class="bill-lines" id="bill-lines">${billLinesHtml(m, order)}</div>
      <button type="button" class="btn btn-primary btn-block" data-action="pay-confirm" id="pay-confirm">${payConfirmLabel(m, order)}</button>
    </div>`;
}

function tipAmount(m, order) {
  if (m.tipPct === "custom") return Math.max(0, Math.round(Number(m.customTip) || 0));
  return Math.round((order.total_amount * m.tipPct) / 100);
}

function billLinesHtml(m, order) {
  const tip = tipAmount(m, order);
  const total = order.total_amount + tip;
  return `
    <div><span>Bill</span><span>${money(order.total_amount)}</span></div>
    <div><span>Tip</span><span>${money(tip)}</span></div>
    <div class="bill-total"><span>Total</span><span>${money(total)}</span></div>
    ${m.split > 1 ? `<div class="bill-each"><span>Each of ${m.split}</span><span>${money(Math.ceil(total / m.split))}</span></div>` : ""}`;
}

function payConfirmLabel(m, order) {
  return `Pay ${money(order.total_amount + tipAmount(m, order))}`;
}

// After a modal re-render, keep keyboard focus on the equivalent control.
function refocus(el) {
  const sel = `[data-action="${el.dataset.action}"]${el.dataset.value !== undefined ? `[data-value="${el.dataset.value}"]` : ""}${el.dataset.delta !== undefined ? `[data-delta="${el.dataset.delta}"]` : ""}`;
  modalRoot.querySelector(sel)?.focus();
}

function findOrder(id) {
  return state.myOrders.find((o) => o.id === id) || state.floor.orders.find((o) => o.id === id);
}

async function confirmPayment() {
  const m = state.modal;
  const order = findOrder(m.orderId);
  try {
    const updated = await postOrder(order.id, "pay", { payment_method: m.method, tip_amount: tipAmount(m, order) });
    applyOrderUpdate(updated);
    closeModal();
    toast(state.role === "guest" ? "Paid. Thanks for eating with us" : `Order ${order.id} paid`);
    rerender();
  } catch (err) {
    fail(err);
  }
}

// ----- manager dish editor -----
function dishEditorHtml(m) {
  const d = m.draft;
  const isNew = !m.id;
  return `
    <div class="modal-body">
      <h2 class="modal-title" id="modal-title">${isNew ? "Add a dish" : `Edit ${esc(menuById(m.id)?.item_name || "dish")}`}</h2>
      <label class="field"><span class="field-label">Name</span>
        <input class="input" data-dish="item_name" value="${esc(d.item_name)}" maxlength="80" data-autofocus></label>
      ${
        isNew
          ? `<div class="field"><span class="field-label">Made by</span>
              <div class="segmented" role="group" aria-label="Type">
                <button type="button" data-action="dish-type" data-value="food" aria-pressed="${d.item_type === "food"}">The kitchen (food)</button>
                <button type="button" data-action="dish-type" data-value="drink" aria-pressed="${d.item_type === "drink"}">The bar (drink)</button>
              </div></div>`
          : ""
      }
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <label class="field"><span class="field-label">Price in naira</span>
          <input class="input num" type="number" min="1" step="50" data-dish="price" value="${esc(d.price)}"></label>
        <label class="field"><span class="field-label">Usual prep time, minutes</span>
          <input class="input num" type="number" min="1" max="180" data-dish="prep_time_minutes" value="${esc(d.prep_time_minutes)}"></label>
      </div>
      <label class="field"><span class="field-label">Description guests see</span>
        <textarea class="textarea" rows="2" maxlength="240" data-dish="description">${esc(d.description)}</textarea></label>
      <div class="field"><span class="field-label">Labels</span>
        <div class="filter-chips">
          ${Object.entries(TAG_META)
            .map(([t, meta]) => `<button type="button" class="filter-chip" data-action="dish-tag" data-value="${t}" aria-pressed="${d.tags.includes(t)}">${meta.icon}${meta.label}</button>`)
            .join("")}
        </div>
      </div>
      <button type="button" class="btn btn-primary btn-block" data-action="dish-save">${isNew ? "Add to the menu" : "Save changes"}</button>
    </div>`;
}

function openDishEditor(id) {
  const item = id ? menuById(id) : null;
  const draft = item
    ? { item_name: item.item_name, item_type: item.item_type, price: item.price, prep_time_minutes: item.prep_time_minutes, description: item.description || "", tags: [...item.tags] }
    : { item_name: "", item_type: "food", price: "", prep_time_minutes: "", description: "", tags: [] };
  openModal({ type: "dish", id: item ? item.id : null, draft });
}

async function saveDish() {
  const m = state.modal;
  const d = m.draft;
  const payload = {
    item_name: d.item_name.trim(),
    price: Number(d.price),
    prep_time_minutes: Number(d.prep_time_minutes),
    description: d.description.trim() || null,
    tags: d.tags,
  };
  if (payload.item_name.length < 2) return toast("Give the dish a name", "error");
  if (!(payload.price > 0)) return toast("Add a price above zero", "error");
  if (!(payload.prep_time_minutes > 0)) return toast("Add a prep time in minutes", "error");
  try {
    if (m.id) await api(`/menu/${m.id}`, { method: "PATCH", body: JSON.stringify(payload) });
    else await post("/menu", { ...payload, item_type: d.item_type });
    closeModal();
    toast(m.id ? "Saved" : `${payload.item_name} is on the menu`);
    await loadMenu();
    renderManager();
  } catch (err) {
    fail(err);
  }
}

// =====================================================================
// FLOOR
// =====================================================================
const FLOOR_TABS = [
  ["active", "All active"],
  ["mine", "Mine"],
  ["placed", "New"],
  ["cooking", "Cooking"],
  ["served", "To pay"],
];

function floorFilter(tab) {
  const me = Number(state.actingWaiterId);
  return {
    active: (o) => ["placed", "assigned", "served"].includes(o.status),
    mine: (o) => ["assigned", "served"].includes(o.status) && o.waiter && o.waiter.id === me,
    placed: (o) => o.status === "placed",
    cooking: (o) => o.status === "assigned",
    served: (o) => o.status === "served",
  }[tab];
}

function isToday(iso) {
  const d = parseTime(iso);
  return d && d.toDateString() === new Date().toDateString();
}

function renderFloor() {
  const { orders, requests, stats } = state.floor;
  const { waiters } = state.staff;
  const me = waiters.find((w) => String(w.id) === String(state.actingWaiterId));
  const shown = orders.filter(floorFilter(state.floor.tab)).sort((a, b) => a.id - b.id);
  const settled = orders.filter((o) => o.status === "paid" && isToday(o.order_time));
  const cancelled = orders.filter((o) => o.status === "cancelled" && isToday(o.order_time));
  const newCount = orders.filter((o) => o.status === "placed").length;
  document.title = newCount + requests.length ? `(${newCount + requests.length}) Floor, Chowly` : "Floor, Chowly";

  const figures = stats
    ? `<dl class="today-figures">
        <div><dt>Taken today</dt><dd class="num">${money(stats.revenue_today)}</dd></div>
        <div><dt>Orders today</dt><dd class="num">${stats.orders_today}</dd></div>
        <div><dt>Top seller, ${stats.top_item_quantity || 0} sold</dt><dd class="is-text">${stats.top_item ? esc(stats.top_item) : "None yet"}</dd></div>
        <div><dt>Rating today</dt><dd class="num">${stats.average_rating != null ? `${stats.average_rating} <small>of 5</small>` : "None yet"}</dd></div>
      </dl>`
    : "";

  const emptyMsg = {
    active: ["The rail is clear.", "New orders appear here the moment a guest sends one."],
    mine: [me ? "Nothing assigned to you." : "Choose who you are first.", me ? "Pick up a new order and it'll show here." : "Then this tab shows only the orders you've picked up."],
    placed: ["No new orders.", "Every order has a waiter."],
    cooking: ["Nothing cooking.", "Orders show here once a waiter picks them up."],
    served: ["No bills waiting.", "Served orders show here until they're paid."],
  }[state.floor.tab];

  app.innerHTML = `
    <div class="page">
      <div class="floor-head">
        <div>
          <div class="section-head" style="margin:0"><h1 class="page-title">Floor</h1>
            <button type="button" class="btn btn-quiet btn-small" data-action="sign-out">${ICON.lock}Sign out</button></div>
          <p class="page-lede">Pick up new orders, record who made each item, and take payment.</p>
          <div class="who-picker" role="group" aria-label="Who are you?">
            ${waiters
              .map((w) => `<button type="button" class="who-chip" data-action="whoami" data-id="${w.id}" aria-pressed="${String(w.id) === String(state.actingWaiterId)}">${avatar(w)}${esc(w.first_name)} ${esc(w.last_name)}</button>`)
              .join("")}
          </div>
        </div>
        ${figures}
      </div>

      ${requests.length ? `<div class="alerts" aria-label="Table requests">${requests.map(alertHtml).join("")}</div>` : ""}

      <div class="floor-tabs segmented" role="group" aria-label="Show orders">
        ${FLOOR_TABS.map(([v, l]) => {
          const n = orders.filter(floorFilter(v)).length;
          return `<button type="button" data-action="floor-tab" data-value="${v}" aria-pressed="${state.floor.tab === v}">${l}<span class="count num">${n}</span></button>`;
        }).join("")}
      </div>

      ${
        shown.length
          ? `<div class="rail"><div class="ticket-list">${shown.map((o) => floorTicketHtml(o)).join("")}</div></div>
             ${shown.length > 3 ? `<p class="rail-hint">Oldest on the left. Scroll the rail sideways to see all ${shown.length}.</p>` : ""}`
          : `<div class="empty" style="margin-top:24px"><strong>${emptyMsg[0]}</strong>${emptyMsg[1]}</div>`
      }

      ${floorDrawer("avail", "Sold-out dishes", soldOutLabel(), `
        <p class="page-lede" style="margin:0 0 14px">Mark a dish sold out and it disappears from guests' menus straight away.</p>
        <div class="availability">
          ${state.menu
            .map((m) => {
              const out = m.availability_status === "sold_out";
              return `<span class="avail-chip${out ? " is-out" : ""}">${esc(m.item_name)}<button type="button" data-action="toggle-avail" data-id="${m.id}">${out ? "Back on" : "Sold out"}</button></span>`;
            })
            .join("")}
        </div>`)}
      ${settled.length ? floorDrawer("settled", "Paid today", settled.length, `<div class="ticket-list">${settled.sort((a, b) => b.id - a.id).map((o) => floorTicketHtml(o)).join("")}</div>`) : ""}
      ${cancelled.length ? floorDrawer("cancelled", "Cancelled today", cancelled.length, `<div class="ticket-list">${cancelled.map((o) => floorTicketHtml(o)).join("")}</div>`) : ""}
    </div>`;
}

function soldOutLabel() {
  const n = state.menu.filter((m) => m.availability_status === "sold_out").length;
  return n ? `${n} sold out` : "Everything available";
}

function floorDrawer(key, title, count, body) {
  return `<details class="drawer-section" data-toggle="floor-${key}"${state.floor.open[key] ? " open" : ""}>
    <summary>${title} <span>${count}</span></summary>
    <div class="drawer-body">${body}</div>
  </details>`;
}

function alertHtml(r) {
  const meta = SERVICE_KINDS[r.kind];
  const acked = r.status === "acknowledged";
  return `
    <div class="alert${acked ? " is-acknowledged" : ""}">
      ${meta.icon}
      <div class="alert-text">
        <strong>Table ${r.table_number} ${meta.floor}</strong>
        <span>${acked && r.waiter ? `${esc(r.waiter.first_name)} is on it, ` : ""}${ago(r.created_at)}</span>
      </div>
      ${acked ? "" : `<button type="button" class="btn btn-ink btn-small" data-action="ack" data-id="${r.id}">On my way</button>`}
      <button type="button" class="btn btn-quiet btn-small" data-action="resolve-request" data-id="${r.id}">Done</button>
    </div>`;
}

function floorStatus(order) {
  if (order.status === "placed") return ["New", "placed"];
  if (order.status === "assigned") {
    const who = order.waiter ? esc(order.waiter.first_name) : "A waiter";
    return prepStarted(order) ? [`Cooking, ${who}`, "assigned"] : [`${who} has it`, "assigned"];
  }
  if (order.status === "served") return ["Served, to pay", "served"];
  if (order.status === "paid") return ["Paid", ""];
  return ["Cancelled by guest", ""];
}

function floorTicketHtml(order) {
  const [label, tone] = floorStatus(order);
  const active = ["placed", "assigned"].includes(order.status);
  const late = active && minutesSince(order.order_time) > order.predicted_wait_minutes;
  const customer = `${esc(shortName(order.customer))}, ${plural(order.items.reduce((s, i) => s + i.quantity, 0), "item")}`;

  let action = "";
  if (order.status === "placed") {
    action = `<div class="ticket-actions"><button type="button" class="btn btn-primary" data-action="assign" data-order="${order.id}">Pick up order</button></div>`;
  } else if (order.status === "assigned") {
    const allDone = order.preparations.every((p) => p.status === "completed");
    action = `<div class="prep-list">${order.preparations.map((p) => prepRowHtml(order, p)).join("")}</div>
      ${allDone ? `<div class="ticket-actions"><button type="button" class="btn btn-primary" data-action="serve" data-order="${order.id}">Mark served</button></div>` : ""}`;
  } else if (order.status === "served") {
    action = `<div class="ticket-actions"><button type="button" class="btn btn-primary" data-action="pay" data-order="${order.id}">Take payment</button></div>`;
  }

  return `
    <article class="ticket ticket--${order.status}" aria-label="Order ${order.id}, table ${order.table_number}">
      <div class="ticket-stub"><small>Table</small><strong>${order.table_number}</strong></div>
      <div class="ticket-main">
        <div class="ticket-head">
          <div>
            <h3 class="ticket-title">Order ${order.id}</h3>
            <div class="ticket-who">${customer}</div>
          </div>
          <span class="status-pill${late ? " status-pill--late" : tone ? ` status-pill--${tone}` : ""}">${late ? "Running late" : label}</span>
        </div>
        ${
          active
            ? `<span class="age${late ? " is-late" : ""}" data-age="${esc(order.order_time)}" data-late-after="${order.predicted_wait_minutes}">${ICON.clock}<span data-age-text>${ageText(order.order_time, order.predicted_wait_minutes)}</span></span>`
            : ""
        }
        ${order.status === "assigned" ? "" : itemsHtml(order)}
        ${order.status === "assigned" ? `<div class="ticket-total"><span>Total</span><strong>${money(order.total_amount)}</strong></div>` : ""}
        ${paidLine(order)}
        ${floorFeedbackHtml(order)}
        ${action}
        ${order.status !== "cancelled" ? `<div class="ticket-actions"><button type="button" class="btn btn-quiet btn-small" data-action="print" data-order="${order.id}">${ICON.print}${order.payment ? "Receipt" : "Kitchen ticket"}</button></div>` : ""}
      </div>
    </article>`;
}

function ageText(iso, promised) {
  const m = Math.floor(minutesSince(iso));
  return `${m} min since ordered, promised ${promised}`;
}

function floorFeedbackHtml(order) {
  const parts = [];
  if (order.rating) {
    parts.push(`<div class="ticket-note ticket-note--rating"><strong>Rated ${order.rating.rating_value} of 5.</strong>${order.rating.comment ? ` \u201c${esc(order.rating.comment)}\u201d` : ""}</div>`);
  }
  if (order.complaint) {
    const c = order.complaint;
    parts.push(`<div class="ticket-note ticket-note--complaint"><strong>Complaint:</strong> \u201c${esc(c.description)}\u201d</div>`);
    if (c.status === "resolved") {
      parts.push(`<div class="ticket-note ticket-note--resolved"><strong>Resolved:</strong> ${esc(c.resolution_note || "")}</div>`);
    } else {
      parts.push(resolveFormHtml(c.id));
    }
  }
  return parts.join("");
}

function resolveFormHtml(complaintId) {
  return `<div class="resolve-form">
    <label class="visually-hidden" for="resolve-${complaintId}">What did you do about it?</label>
    <input class="input" id="resolve-${complaintId}" data-resolve="${complaintId}" placeholder="What did you do? The guest sees this." value="${esc(state.resolveDrafts[complaintId] || "")}" maxlength="500">
    <button type="button" class="btn btn-quiet btn-small" style="justify-self:start" data-action="resolve-complaint" data-id="${complaintId}">Mark resolved</button>
  </div>`;
}

function prepRowHtml(order, prep) {
  const orderItem = order.items.find((i) => i.id === prep.order_item_id);
  const qty = orderItem ? orderItem.quantity : 1;
  const note = orderItem && orderItem.notes ? `<small>\u201c${esc(orderItem.notes)}\u201d</small>` : "";
  const name = `<div class="prep-row-name">${qty}\u00d7 ${esc(prep.menu_item.item_name)}${note}</div>`;

  if (prep.status === "completed") {
    const person = prep.chef || prep.bartender;
    const pop = state.justDone.has(prep.order_item_id) ? " just-done" : "";
    return `<div class="prep-row is-done${pop}">${name}<span class="prep-done-who">${ICON.check.replace("<svg", '<svg width="16" height="16"')}${avatar(person, "sm")}${esc(person.first_name)}</span></div>`;
  }
  const isFood = prep.menu_item.item_type === "food";
  const people = isFood ? state.staff.chefs : state.staff.bartenders;
  const chosen = state.prepDrafts[prep.order_item_id] || "";
  return `
    <div class="prep-row">
      ${name}
      <div class="prep-controls">
        <label class="visually-hidden" for="prep-${prep.order_item_id}">Who made ${esc(prep.menu_item.item_name)}?</label>
        <select class="select" id="prep-${prep.order_item_id}" data-prep="${prep.order_item_id}">
          <option value="">${isFood ? "Which chef?" : "Which bartender?"}</option>
          ${people.map((p) => `<option value="${p.id}"${String(p.id) === String(chosen) ? " selected" : ""}>${esc(p.first_name)} ${esc(p.last_name)}</option>`).join("")}
        </select>
        <button type="button" class="btn btn-ink btn-small" data-action="prepared" data-order="${order.id}" data-item="${prep.order_item_id}" data-type="${prep.menu_item.item_type}">Done</button>
      </div>
    </div>`;
}

// =====================================================================
// MANAGER
// =====================================================================
function renderManager() {
  const data = state.manager.data;
  if (!data) return;
  const k = data.kpis;
  const days = state.manager.days;
  const rangeLabel = days === 1 ? "today" : `in the last ${days} days`;

  const kpis = [
    ["Revenue", money(k.revenue), `${plural(k.paid_orders, "paid bill")}`],
    ["Orders", k.orders, k.cancelled_orders ? `${k.cancelled_orders} cancelled` : "None cancelled"],
    ["Average bill", k.average_ticket != null ? money(k.average_ticket) : "None yet", "per paid order"],
    ["Tips", money(k.tips), k.revenue ? `${Math.round((k.tips / k.revenue) * 100)}% of revenue` : "for the team"],
    ["Rating", k.average_rating != null ? `${k.average_rating} of 5` : "None yet", plural(k.ratings_count, "rating")],
    ["Time to serve", k.average_serve_minutes != null ? `${Math.round(k.average_serve_minutes)} min` : "None yet", "order to table, on average"],
    ["Open complaints", k.open_complaints, `${k.complaints} in total`, k.open_complaints > 0],
  ];

  app.innerHTML = `
    <div class="page">
      <div class="mgr-head">
        <div>
          <h1 class="page-title">Manager</h1>
          <p class="page-lede">How the restaurant is doing ${rangeLabel}, what guests are saying, and the menu they see.</p>
        </div>
        <div class="mgr-tools">
          <div class="segmented" role="group" aria-label="Date range">
            ${[[1, "Today"], [7, "7 days"], [30, "30 days"]]
              .map(([d, l]) => `<button type="button" data-action="mgr-range" data-value="${d}" aria-pressed="${days === d}">${l}</button>`)
              .join("")}
          </div>
          <button type="button" class="btn btn-quiet btn-small" data-action="mgr-refresh">${ICON.refresh}Refresh</button>
          <a class="btn btn-quiet btn-small" href="/api/orders/export.csv?days=${Math.max(days, 1)}" download>${ICON.download}Download orders (CSV)</a>
          <a class="btn btn-quiet btn-small" href="/qr" target="_blank" rel="noopener">${ICON.qr}Table QR codes</a>
          <button type="button" class="btn btn-quiet btn-small" data-action="sign-out">${ICON.lock}Sign out</button>
        </div>
      </div>

      <dl class="kpis">
        ${kpis.map(([label, value, sub, alert]) => `<div class="kpi${alert ? " kpi--alert" : ""}"><dt>${label}</dt><dd>${value}<small>${sub}</small></dd></div>`).join("")}
      </dl>

      <div class="mgr-grid">
        ${days > 1 ? `<section class="panel"><h2>Revenue by day</h2><p class="panel-sub">Paid bills, not counting tips.</p>${revenueChart(data.by_day)}</section>` : ""}
        <section class="panel${days > 1 ? "" : " panel--wide"}"><h2>Busiest hours</h2><p class="panel-sub">Orders placed, by hour of the day.</p>${hoursChart(data.by_hour)}</section>
        <section class="panel"><h2>Best sellers</h2><p class="panel-sub">Portions ordered ${rangeLabel}.</p>${topItemsChart(data.top_items)}</section>
        <section class="panel"><h2>Ratings</h2><p class="panel-sub">${k.ratings_count ? `${plural(k.ratings_count, "guest")} rated their order.` : "No ratings yet."}</p>${ratingsChart(data.rating_distribution)}</section>
        <section class="panel panel--wide"><h2>Complaints</h2><p class="panel-sub">Your reply is shown to the guest on their order.</p>${complaintsHtml(data.complaints)}</section>
        <section class="panel panel--wide"><h2>Team</h2><p class="panel-sub">Who served and who cooked ${rangeLabel}.</p>${staffHtml(data)}</section>
        <section class="panel panel--wide">
          <div class="section-head" style="margin:0 0 4px"><h2 style="font-size:22px;font-stretch:100%">Menu</h2>
            <button type="button" class="btn btn-primary btn-small" data-action="dish-new">${ICON.plus}Add a dish</button></div>
          <p class="panel-sub">Changes show on guests' phones within a few seconds.</p>
          ${menuEditorHtml()}
        </section>
      </div>
    </div>`;
}

// ----- charts (inline SVG; one series each, so one hue and no legend) -----
function niceScale(max, ticks = 4) {
  if (max <= 0) return { max: ticks, step: 1 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  return { max: step * ticks, step };
}

function compact(n) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}m`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function barPath(x, y, w, h, base) {
  if (h <= 0) return "";
  const r = Math.min(4, w / 2, h);
  return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${base}Z`;
}

function columnChart({ values, labels, tips, accentIndex, format, labelEvery = 1, height = 220 }) {
  const W = 640;
  const pad = { l: 44, r: 8, t: 22, b: 28 };
  const max = Math.max(...values, 0);
  const { max: top, step } = niceScale(max);
  const innerW = W - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const base = pad.t + innerH;
  const slot = innerW / values.length;
  const gap = Math.max(2, slot * 0.28);
  const bw = slot - gap;
  const y = (v) => base - (v / top) * innerH;

  let grid = "";
  for (let v = 0; v <= top + 1e-9; v += step) {
    grid += `<line class="${v === 0 ? "baseline" : "grid-line"}" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>`;
    grid += `<text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${format(v, true)}</text>`;
  }
  let bars = "";
  values.forEach((v, i) => {
    const x = pad.l + i * slot + gap / 2;
    const accent = i === accentIndex && v > 0;
    bars += `<rect class="hit" x="${pad.l + i * slot}" y="${pad.t}" width="${slot}" height="${innerH}" data-tip="${esc(tips[i])}"/>`;
    bars += `<path class="bar${accent ? " is-accent" : ""}" d="${barPath(x, y(v), bw, base - y(v), base)}"/>`;
    if (accent) bars += `<text class="value-label" x="${x + bw / 2}" y="${y(v) - 6}" text-anchor="middle">${format(v)}</text>`;
    if (i % labelEvery === 0) bars += `<text x="${x + bw / 2}" y="${height - 8}" text-anchor="middle">${labels[i]}</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${height}" role="img" aria-label="${esc(tips.filter((_, i) => values[i] > 0).join("; ") || "No data")}">${grid}${bars}</svg>`;
}

function tableView(rows, headers) {
  return `<details style="margin-top:10px"><summary class="feedback-toggle" style="cursor:pointer">See the numbers</summary>
    <div class="table-wrap"><table class="data-table" style="margin-top:8px">
      <thead><tr>${headers.map((h, i) => `<th${i ? ' class="num-col"' : ""}>${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${i ? ' class="num-col"' : ""}>${c}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div></details>`;
}

function revenueChart(byDay) {
  if (!byDay.some((d) => d.revenue > 0)) return `<div class="empty">No paid bills in this range yet.</div>`;
  const fmtDay = (iso, long) => {
    const d = new Date(`${iso}T12:00:00`);
    return long ? d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }) : d.toLocaleDateString([], byDay.length > 10 ? { day: "numeric" } : { weekday: "short" });
  };
  const values = byDay.map((d) => d.revenue);
  const best = values.indexOf(Math.max(...values));
  return (
    columnChart({
      values,
      labels: byDay.map((d) => fmtDay(d.date)),
      tips: byDay.map((d) => `${fmtDay(d.date, true)}: ${money(d.revenue)} from ${plural(d.orders, "order")}`),
      accentIndex: best,
      format: (v, axis) => (axis ? compact(v) : money(v)),
      labelEvery: byDay.length > 10 ? 5 : 1,
    }) + tableView(byDay.map((d) => [fmtDay(d.date, true), money(d.revenue), d.orders]), ["Day", "Revenue", "Orders"])
  );
}

function hoursChart(byHour) {
  const total = byHour.reduce((a, b) => a + b, 0);
  if (!total) return `<div class="empty">No orders in this range yet.</div>`;
  // Show the hours the restaurant is actually busy, at least a 10-hour window.
  let first = byHour.findIndex((v) => v > 0);
  let last = 23 - [...byHour].reverse().findIndex((v) => v > 0);
  while (last - first < 9) {
    if (first > 0) first--;
    if (last - first < 9 && last < 23) last++;
    if (first === 0 && last === 23) break;
  }
  const hours = byHour.slice(first, last + 1);
  const hourLabel = (h) => {
    const d = new Date();
    d.setHours(h, 0, 0, 0);
    return d.toLocaleTimeString([], { hour: "numeric" });
  };
  const peak = hours.indexOf(Math.max(...hours));
  return (
    columnChart({
      values: hours,
      labels: hours.map((_, i) => hourLabel(first + i).replace(/\s?(AM|PM)/i, (m) => m.trim().toLowerCase())),
      tips: hours.map((v, i) => `${hourLabel(first + i)}: ${plural(v, "order")}`),
      accentIndex: peak,
      format: (v) => String(Math.round(v)),
      labelEvery: hours.length > 14 ? 3 : 2,
    }) + tableView(hours.map((v, i) => [hourLabel(first + i), v]), ["Hour", "Orders"])
  );
}

function hbars(rows) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return `<div class="hbars">${rows
    .map(
      (r) => `<div class="hbar" data-tip="${esc(r.tip)}">
        <span class="hbar-label">${r.label}</span>
        <span class="hbar-track"><span class="hbar-fill" style="width:${(r.value / max) * 100}%"></span></span>
        <span class="hbar-value">${r.display}</span>
      </div>`
    )
    .join("")}</div>`;
}

function topItemsChart(items) {
  if (!items.length) return `<div class="empty">Nothing ordered in this range yet.</div>`;
  return hbars(items.map((i) => ({ label: esc(i.name), value: i.quantity, display: i.quantity, tip: `${i.name}: ${i.quantity} ordered, ${money(i.revenue)}` })));
}

function ratingsChart(dist) {
  const rows = [5, 4, 3, 2, 1].map((n) => ({ label: `${n} star${n === 1 ? "" : "s"}`, value: dist[n] || 0, display: dist[n] || 0, tip: `${n} of 5: ${plural(dist[n] || 0, "rating")}` }));
  if (!rows.some((r) => r.value)) return `<div class="empty">Guests can rate an order once it has been served.</div>`;
  return hbars(rows);
}

function complaintsHtml(list) {
  if (!list.length) return `<div class="empty"><strong>No complaints in this range.</strong>When a guest reports a problem it lands here.</div>`;
  return list
    .map(
      (c) => `<div class="complaint-card">
        <div class="complaint-meta">Table ${c.table_number}, order ${c.order_id}, ${ago(c.complaint_date)}</div>
        <p class="complaint-text">\u201c${esc(c.description)}\u201d</p>
        ${c.status === "resolved" ? `<div class="ticket-note ticket-note--resolved"><strong>Resolved:</strong> ${esc(c.resolution_note || "")}</div>` : resolveFormHtml(c.id)}
      </div>`
    )
    .join("");
}

function staffHtml(data) {
  const waiters = data.waiters;
  const fmt = (v, suffix = "") => (v == null ? "\u2013" : `${v}${suffix}`);
  return `<div class="table-wrap"><table class="data-table">
      <thead><tr><th>Waiter</th><th class="num-col">Orders</th><th class="num-col">Avg time to serve</th><th class="num-col">Avg rating</th><th class="num-col">Tips</th><th class="num-col">Complaints</th></tr></thead>
      <tbody>${waiters
        .map((w) => `<tr><td>${esc(w.name)}</td><td class="num-col">${w.orders}</td><td class="num-col">${fmt(w.avg_serve_minutes != null ? Math.round(w.avg_serve_minutes) : null, " min")}</td><td class="num-col">${fmt(w.avg_rating)}</td><td class="num-col">${money(w.tips)}</td><td class="num-col">${w.complaints}</td></tr>`)
        .join("")}</tbody>
    </table></div>
    ${
      data.preparers.length
        ? `<div class="table-wrap" style="margin-top:18px"><table class="data-table">
            <thead><tr><th>Kitchen and bar</th><th>Role</th><th class="num-col">Items made</th></tr></thead>
            <tbody>${data.preparers.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.role}</td><td class="num-col">${p.items}</td></tr>`).join("")}</tbody>
          </table></div>`
        : ""
    }`;
}

function learnedHtml(m) {
  if (m.learned_prep_minutes == null) return "";
  const real = Math.round(m.learned_prep_minutes);
  if (real === m.prep_time_minutes) return "";
  const slow = real - m.prep_time_minutes >= 3;
  return `<span class="learned${slow ? " is-slow" : ""}" title="Estimated from how long it really took to make, blended with the menu time">really ~${real} min</span>`;
}

function menuEditorHtml() {
  return `<div class="table-wrap"><table class="data-table menu-editor">
    <thead><tr><th>Dish</th><th>From</th><th class="num-col">Price</th><th class="num-col">Prep</th><th class="num-col">Sold, 30 days</th><th>Labels</th><th>Status</th><th><span class="visually-hidden">Actions</span></th></tr></thead>
    <tbody>${state.menu
      .map((m) => {
        const out = m.availability_status === "sold_out";
        return `<tr class="${out ? "is-out" : ""}">
          <td><div class="dish-cell">${photoHtml(m, "cart-thumb")}<span>${esc(m.item_name)}</span></div></td>
          <td>${m.item_type === "food" ? "Kitchen" : "Bar"}</td>
          <td class="num-col">${money(m.price)}</td>
          <td class="num-col">${m.prep_time_minutes} min${learnedHtml(m)}</td>
          <td class="num-col">${m.orders_30d}</td>
          <td><div class="dish-tags">${tagsHtml(m, false) || '<span class="order-hint">None</span>'}</div></td>
          <td><button type="button" class="btn btn-quiet btn-small" data-action="toggle-avail" data-id="${m.id}" aria-label="${out ? `Put ${esc(m.item_name)} back on` : `Mark ${esc(m.item_name)} sold out`}">${out ? "Sold out" : "On the menu"}</button></td>
          <td><button type="button" class="btn btn-quiet btn-small" data-action="dish-edit" data-id="${m.id}">${ICON.edit}Edit</button></td>
        </tr>`;
      })
      .join("")}</tbody>
  </table></div>`;
}

// =====================================================================
// Shared order actions
// =====================================================================
function applyOrderUpdate(updated) {
  for (const list of [state.myOrders, state.floor.orders]) {
    const i = list.findIndex((o) => o.id === updated.id);
    if (i >= 0) list[i] = updated;
  }
}

function rerender() {
  if (state.role === "guest") {
    renderMyOrders();
    renderHeroService();
  } else if (state.role === "floor") renderFloor();
  else renderManager();
  tickTimers();
}

async function orderAction(fn, success) {
  try {
    const updated = await fn();
    applyOrderUpdate(updated);
    if (success) toast(typeof success === "function" ? success(updated) : success);
    rerender();
    return updated;
  } catch (err) {
    fail(err);
    return null;
  }
}

function printOrder(orderId) {
  const order = findOrder(orderId);
  if (!order) return toast("Couldn't find that order to print", "error");
  const isReceipt = !!order.payment;
  const rows = order.items
    .map((i) => {
      const prep = order.preparations.find((p) => p.order_item_id === i.id);
      const who = prep && prep.status === "completed" ? prep.chef || prep.bartender : null;
      return `<tr><td>${i.quantity}\u00d7 ${esc(i.menu_item.item_name)}${!isReceipt && who ? ` (${esc(who.first_name)})` : ""}</td><td style="text-align:right">${money(i.subtotal)}</td></tr>
        ${i.notes && !isReceipt ? `<tr><td class="print-note" colspan="2">${esc(i.notes)}</td></tr>` : ""}`;
    })
    .join("");
  const p = order.payment;
  document.getElementById("print-area").innerHTML = `
    <div class="print-ticket">
      <div class="print-tag">${isReceipt ? "RECEIPT" : "KITCHEN TICKET"}</div>
      <h2>The Grand Table, table ${order.table_number}</h2>
      <div>Order ${order.id}, ${parseTime(order.order_time).toLocaleString()}</div>
      <div>${esc(order.customer.first_name)} ${esc(order.customer.last_name === "-" ? "" : order.customer.last_name)}${order.waiter ? `, served by ${esc(order.waiter.first_name)}` : ""}</div>
      <table>${rows}</table>
      <div class="print-total">Bill: ${money(order.total_amount)}</div>
      ${p ? `<div>Tip: ${money(p.tip_amount || 0)}</div><div class="print-total">Paid: ${money(order.total_amount + (p.tip_amount || 0))} by ${PAYMENT_LABELS[p.payment_method] || "pretend payment"}</div><div>Ref ${esc(p.transaction_reference)} (pretend)</div>` : ""}
    </div>`;
  window.print();
}

// =====================================================================
// Event delegation
// =====================================================================
const actions = {
  "sign-out": () => signOut(),
  "go-guest": () => setRole("guest"),
  // guest
  "filter-category": (el) => {
    state.filter.category = el.dataset.value;
    el.parentElement.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
    renderMenuSections();
  },
  "filter-tag": (el) => {
    const t = el.dataset.value;
    const on = state.filter.tags.includes(t);
    state.filter.tags = on ? state.filter.tags.filter((x) => x !== t) : [...state.filter.tags, t];
    el.setAttribute("aria-pressed", String(!on));
    renderMenuSections();
  },
  "clear-filters": () => {
    state.filter = { category: "all", query: "", tags: [] };
    renderGuest();
  },
  add: (el) => addToCart(el.dataset.id, 1),
  dec: (el) => addToCart(el.dataset.id, -1),
  "open-item": (el) => openItem(el.dataset.id),
  "open-drawer": openDrawer,
  "close-drawer": closeDrawer,
  "place-order": placeOrder,
  service: (el) => requestService(el.dataset.kind),
  reorder: (el) => reorder(Number(el.dataset.order)),
  cancel: (el) => {
    const id = Number(el.dataset.order);
    if (!confirm(`Cancel order ${id}? The kitchen hasn't started on it yet.`)) return;
    orderAction(() => postOrder(id, "cancel"), `Order ${id} cancelled`);
  },
  pay: (el) => openModal({ type: "pay", orderId: Number(el.dataset.order), method: "card", tipPct: 10, customTip: "", split: 1 }),
  print: (el) => printOrder(Number(el.dataset.order)),
  star: (el) => {
    const id = Number(el.dataset.order);
    const draft = (state.drafts[id] = state.drafts[id] || {});
    draft.rating = Number(el.dataset.value);
    el.parentElement.querySelectorAll(".star").forEach((s) => {
      const n = Number(s.dataset.value);
      s.classList.toggle("is-on", n <= draft.rating);
      s.setAttribute("aria-checked", String(n === draft.rating));
    });
  },
  rate: async (el) => {
    const id = Number(el.dataset.order);
    const draft = state.drafts[id] || {};
    if (!draft.rating) return toast("Tap a star first", "error");
    const res = await orderAction(
      () => postOrder(id, "rating", { rating_value: draft.rating, comment: (draft.comment || "").trim() || null }),
      "Thanks, the kitchen will see that"
    );
    if (res) {
      delete draft.rating;
      delete draft.comment;
    }
  },
  "open-complaint": (el) => {
    state.feedbackOpen[Number(el.dataset.order)] = "complaint";
    rerender();
    document.querySelector(`textarea[data-draft="complaint"][data-order="${el.dataset.order}"]`)?.focus();
  },
  complain: async (el) => {
    const id = Number(el.dataset.order);
    const text = ((state.drafts[id] || {}).complaint || "").trim();
    if (!text) return toast("Tell us what happened first", "error");
    const res = await orderAction(() => postOrder(id, "complaint", { description: text }), "Sent. The manager will reply on this order");
    if (res) delete state.drafts[id].complaint;
  },

  // modals
  backdrop: (el, e) => { if (e.target === el) closeModal(); },
  "close-modal": closeModal,
  "modal-qty": (el) => {
    const m = state.modal;
    m.qty = Math.max(m.editing ? 0 : 1, Math.min(50, m.qty + Number(el.dataset.delta)));
    document.getElementById("item-qty").textContent = m.qty;
    document.getElementById("item-confirm").textContent = itemConfirmLabel(m, menuById(m.id));
  },
  "modal-add": () => {
    const m = state.modal;
    const notes = document.getElementById("item-note").value.trim();
    if (m.qty === 0) delete state.cart[m.id];
    else state.cart[m.id] = { qty: m.qty, notes };
    saveCart();
    const name = menuById(m.id).item_name;
    closeModal();
    renderMenuSections();
    renderOrderPanel();
    toast(m.qty === 0 ? `Removed ${name}` : m.editing ? "Updated your order" : `Added ${name}`);
  },
  "pay-method": (el) => { state.modal.method = el.dataset.value; renderModal(); refocus(el); },
  "pay-tip": (el) => {
    const v = el.dataset.value;
    state.modal.tipPct = v === "custom" ? "custom" : Number(v);
    renderModal();
    if (v === "custom") document.getElementById("custom-tip")?.focus();
    else refocus(el);
  },
  "pay-split": (el) => {
    state.modal.split = Math.max(1, Math.min(20, state.modal.split + Number(el.dataset.delta)));
    renderModal();
    refocus(el);
  },
  "pay-confirm": confirmPayment,
  "dish-type": (el) => { state.modal.draft.item_type = el.dataset.value; renderModal(); refocus(el); },
  "dish-tag": (el) => {
    const d = state.modal.draft;
    const t = el.dataset.value;
    d.tags = d.tags.includes(t) ? d.tags.filter((x) => x !== t) : [...d.tags, t];
    el.setAttribute("aria-pressed", String(d.tags.includes(t)));
  },
  "dish-save": saveDish,
  "dish-new": () => openDishEditor(null),
  "dish-edit": (el) => openDishEditor(Number(el.dataset.id)),

  // floor
  whoami: (el) => {
    state.actingWaiterId = el.dataset.id;
    localStorage.setItem("chowly_waiter_id", JSON.stringify(state.actingWaiterId));
    renderFloor();
  },
  "floor-tab": (el) => { state.floor.tab = el.dataset.value; renderFloor(); },
  assign: (el) => {
    if (!state.actingWaiterId) return toast("Choose who you are at the top first", "error");
    const id = Number(el.dataset.order);
    orderAction(() => post(`/orders/${id}/assign`, { waiter_id: Number(state.actingWaiterId) }), `Order ${id} is yours`);
  },
  prepared: async (el) => {
    const itemId = Number(el.dataset.item);
    const who = state.prepDrafts[itemId] || document.getElementById(`prep-${itemId}`)?.value;
    if (!who) return toast(`Choose which ${el.dataset.type === "food" ? "chef" : "bartender"} made it`, "error");
    const body = el.dataset.type === "food" ? { chef_id: Number(who) } : { bartender_id: Number(who) };
    state.justDone.add(itemId);
    const res = await orderAction(() => post(`/orders/${el.dataset.order}/items/${itemId}/prepare`, body));
    if (res) delete state.prepDrafts[itemId];
    setTimeout(() => state.justDone.delete(itemId), 700);
  },
  serve: (el) => orderAction(() => post(`/orders/${el.dataset.order}/serve`), `Order ${el.dataset.order} served`),
  ack: async (el) => {
    if (!state.actingWaiterId) return toast("Choose who you are at the top first", "error");
    try {
      await post(`/service-requests/${el.dataset.id}/acknowledge`, { waiter_id: Number(state.actingWaiterId) });
      await loadFloor();
      renderFloor();
    } catch (err) { fail(err); }
  },
  "resolve-request": async (el) => {
    try {
      await post(`/service-requests/${el.dataset.id}/resolve`);
      await loadFloor();
      renderFloor();
    } catch (err) { fail(err); }
  },
  "toggle-avail": async (el) => {
    try {
      const item = await post(`/menu/${el.dataset.id}/toggle-availability`);
      await loadMenu();
      rerender();
      toast(item.availability_status === "sold_out" ? `${item.item_name} marked sold out` : `${item.item_name} is back on`);
    } catch (err) { fail(err); }
  },
  "resolve-complaint": async (el) => {
    const id = Number(el.dataset.id);
    const note = (state.resolveDrafts[id] || "").trim();
    if (!note) return toast("Say what you did about it. The guest will see this", "error");
    try {
      const updated = await post(`/complaints/${id}/resolve`, { resolution_note: note });
      applyOrderUpdate(updated);
      delete state.resolveDrafts[id];
      if (state.role === "manager") await loadManager();
      rerender();
      toast("Marked resolved");
    } catch (err) { fail(err); }
  },

  // manager
  "mgr-range": async (el) => {
    state.manager.days = Number(el.dataset.value);
    await loadManager().catch(fail);
    renderManager();
  },
  "mgr-refresh": async () => {
    await refresh(true);
    toast("Up to date");
  },
};

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el || !actions[el.dataset.action]) return;
  if (el.tagName === "A") return;
  actions[el.dataset.action](el, e);
});

document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.dataset.bind === "customerName") {
    state.customerName = el.value;
    localStorage.setItem("chowly_customer_name", JSON.stringify(el.value));
  } else if (el.dataset.bind === "tableNumber") {
    state.tableNumber = el.value;
    localStorage.setItem("chowly_table", JSON.stringify(el.value));
    const h1 = document.getElementById("hero-title");
    if (h1) h1.textContent = heroHeadline();
    clearTimeout(actions._tableTimer);
    actions._tableTimer = setTimeout(async () => { await loadMyRequests(); renderHeroService(); }, 400);
  } else if (el.id === "menu-search") {
    state.filter.query = el.value;
    renderMenuSections();
  } else if (el.dataset.draft) {
    const id = Number(el.dataset.order);
    (state.drafts[id] = state.drafts[id] || {})[el.dataset.draft] = el.value;
  } else if (el.dataset.resolve) {
    state.resolveDrafts[Number(el.dataset.resolve)] = el.value;
  } else if (el.id === "custom-tip" && state.modal) {
    state.modal.customTip = el.value;
    const order = findOrder(state.modal.orderId);
    document.getElementById("bill-lines").innerHTML = billLinesHtml(state.modal, order);
    document.getElementById("pay-confirm").textContent = payConfirmLabel(state.modal, order);
  } else if (el.dataset.dish && state.modal) {
    state.modal.draft[el.dataset.dish] = el.value;
  }
});

document.addEventListener("change", (e) => {
  const el = e.target;
  if (el.dataset.prep) state.prepDrafts[Number(el.dataset.prep)] = el.value;
});

document.addEventListener("toggle", (e) => {
  const key = e.target.dataset && e.target.dataset.toggle;
  if (!key) return;
  if (key === "past") state.pastOpen = e.target.open;
  else if (key.startsWith("floor-")) state.floor.open[key.slice(6)] = e.target.open;
}, true);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.modal) closeModal();
    else if (state.drawerOpen) closeDrawer();
  }
  if (e.key === "Enter" && e.target.dataset && e.target.dataset.resolve) {
    actions["resolve-complaint"]({ dataset: { id: e.target.dataset.resolve } });
  }
  // keep keyboard focus inside an open modal
  if (e.key === "Tab" && state.modal) {
    const focusable = [...modalRoot.querySelectorAll("button, input, textarea, select")].filter((n) => !n.disabled);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

// Chart and bar tooltips
document.addEventListener("pointerover", (e) => {
  const el = e.target.closest && e.target.closest("[data-tip]");
  if (!el) return;
  tipEl.textContent = el.dataset.tip;
  tipEl.hidden = false;
  const bar = el.nextElementSibling && el.nextElementSibling.classList.contains("bar") ? el.nextElementSibling : null;
  document.querySelectorAll(".bar.is-hover").forEach((b) => b.classList.remove("is-hover"));
  if (bar) bar.classList.add("is-hover");
});
document.addEventListener("pointermove", (e) => {
  if (tipEl.hidden) return;
  tipEl.style.left = `${e.clientX}px`;
  tipEl.style.top = `${e.clientY}px`;
});
document.addEventListener("pointerout", (e) => {
  const el = e.target.closest && e.target.closest("[data-tip]");
  if (!el) return;
  tipEl.hidden = true;
  document.querySelectorAll(".bar.is-hover").forEach((b) => b.classList.remove("is-hover"));
});

// =====================================================================
// Live timers & polling
// =====================================================================
function tickTimers() {
  document.querySelectorAll("[data-eta]").forEach((el) => {
    const late = parseTime(el.dataset.eta).getTime() < Date.now() - 30000;
    el.classList.toggle("is-late", late);
    const text = el.querySelector("[data-eta-text]");
    if (text) text.innerHTML = etaText(el.dataset.eta);
  });
  document.querySelectorAll("[data-age]").forEach((el) => {
    const promised = Number(el.dataset.lateAfter);
    el.classList.toggle("is-late", minutesSince(el.dataset.age) > promised);
    const text = el.querySelector("[data-age-text]");
    if (text) text.textContent = ageText(el.dataset.age, promised);
  });
}

setInterval(tickTimers, 10000);

setInterval(() => {
  if (document.visibilityState !== "visible") return;
  if (state.role === "manager") return; // forms there shouldn't shift under the cursor
  if (STAFF_ROLES.includes(state.role) && !state.isStaff) return; // sign-in form showing
  if (isTyping() || state.modal) return;
  refresh(false);
}, 6000);

async function init() {
  syncThemeButton();
  const params = new URLSearchParams(location.search);
  const tableParam = params.get("table");
  if (tableParam && Number(tableParam) > 0) {
    state.tableNumber = tableParam;
    localStorage.setItem("chowly_table", JSON.stringify(tableParam));
  }
  document.querySelectorAll(".role-btn").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.role === state.role)));
  try {
    const me = await api("/auth/me");
    state.authConfigured = me.configured;
    setSignedIn(me.staff);
    if (me.staff) state.staff = await api("/staff");
  } catch (err) {
    setSignedIn(false);
    fail(err);
  }
  await refresh(true);
}

init();
