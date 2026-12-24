// End-to-end order flow across Guest, Floor and Manager. The guest uses
// its own browser context and never signs in; staff sign in through the
// form on the Floor view.
//
//   node qa/flow.js [--shots qa/out/flow]
//
// Exits non-zero if any step fails or the page logs an error. Run it against
// a fresh demo server (qa/serve-demo.sh): it expects the seeded menu and staff.
const fs = require('fs');
const { chromium } = require('playwright');
const { BASE, appUrl, arg, STAFF_PASSWORD, watchErrors } = require('./lib');

const shots = arg('shots', null);
if (shots) fs.mkdirSync(shots, { recursive: true });
const snap = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const viewport = { viewport: { width: 1440, height: 900 } };
  const guest = await (await browser.newContext(viewport)).newPage();
  const floor = await (await browser.newContext(viewport)).newPage();
  watchErrors(guest, 'guest', errors);
  watchErrors(floor, 'floor', errors);
  for (const p of [guest, floor]) p.on('dialog', (d) => d.accept());
  const step = (s) => console.log('OK', s);
  const check = (cond, msg) => { if (!cond) throw new Error(msg); };

  // ---- guest builds an order with a note ----
  await guest.goto(appUrl('', '?table=9'));
  await guest.fill('#guest-name', 'Flow Tester');
  await guest.click('.dish-photo-btn[data-id="4"]');
  await guest.fill('#item-note', 'Go easy on the pepper');
  await guest.click('[data-action=modal-qty][data-delta="1"]');
  await guest.click('#item-confirm');
  await guest.waitForSelector('.cart-line');
  step('dish modal adds a dish with a note: ' + (await guest.textContent('.cart-note')).trim());
  await guest.waitForSelector('.rec');
  const recName = (await guest.textContent('.rec .rec-name')).trim();
  await guest.click('.rec .add-btn');
  step('added suggestion: ' + recName);
  await guest.fill('#menu-search', 'zobo');
  const found = await guest.$$eval('.dish-name', (els) => els.map((e) => e.textContent.trim()));
  check(found.length && found.every((n) => /zobo/i.test(n)), 'search for zobo returned ' + found.join(', '));
  step('search zobo -> ' + found.join(', '));
  await guest.fill('#menu-search', '');
  await guest.click('[data-action=place-order]');
  await guest.waitForSelector('#my-orders .ticket');
  const orderTitle = await guest.textContent('#my-orders .ticket-title');
  const orderId = orderTitle.match(/\d+/)[0];
  step(`placed ${orderTitle.trim()}; eta: ${(await guest.textContent('#my-orders .eta')).trim()}`);
  const stranger = await browser.newContext();
  const peek = await stranger.request.get(`${BASE}/api/orders/${orderId}`);
  check(peek.status() === 404, `another phone could open order ${orderId}: ${peek.status()}`);
  await stranger.close();
  step(`another phone gets 404 for order ${orderId} without its token`);
  await guest.click('[data-action=service][data-kind=water]');
  await guest.waitForSelector('.service-btn.is-pending');
  step('water requested');

  // ---- staff views are locked for the guest ----
  check(await guest.isVisible('.role-btn[data-role=floor].is-locked .role-lock'), 'Floor tab not shown as locked to a guest');
  await guest.click('.role-btn[data-role=floor]');
  await guest.waitForSelector('#signin-form');
  const guestApi = await guest.evaluate(async () => (await fetch('/api/orders')).status);
  check(guestApi === 401, 'guest could list all orders: ' + guestApi);
  await guest.click('[data-action=go-guest]');
  await guest.waitForSelector('#my-orders .ticket');
  step('guest sees Floor locked and gets 401 from the staff API');

  // ---- floor signs in and runs it ----
  await floor.goto(appUrl('#floor'));
  await floor.fill('#staff-password', 'not-the-password');
  await floor.click('#signin-submit');
  await floor.waitForSelector('#signin-error:not(:empty)');
  step('wrong password refused: ' + (await floor.textContent('#signin-error')).trim());
  await floor.fill('#staff-password', STAFF_PASSWORD);
  await floor.click('#signin-submit');
  await floor.waitForSelector('[data-action=whoami]');
  step('staff signed in');
  await floor.click('[data-action=whoami][data-id="2"]');
  await floor.waitForSelector('.alert:has-text("Table 9")');
  await floor.click('.alert:has-text("Table 9") [data-action=ack]');
  await floor.waitForSelector('.alert.is-acknowledged:has-text("Table 9")');
  step('floor acknowledged the water request');
  await floor.click(`[data-action=assign][data-order="${orderId}"]`);
  await floor.waitForSelector(`[data-action=prepared][data-order="${orderId}"]`);
  const count = (await floor.$$(`[data-action=prepared][data-order="${orderId}"]`)).length;
  step(`picked up; ${count} prep rows`);
  for (let i = 0; i < count; i++) {
    const btn = await floor.$(`[data-action=prepared][data-order="${orderId}"]`);
    const item = await btn.getAttribute('data-item');
    await floor.selectOption(`#prep-${item}`, { index: 1 });
    await btn.click();
    await floor.waitForSelector(`#prep-${item}`, { state: 'detached' });
  }
  await floor.click(`[data-action=serve][data-order="${orderId}"]`);
  await floor.waitForSelector(`[data-action=pay][data-order="${orderId}"]`);
  step('every item recorded, order served');
  await snap(floor, 'floor-served');

  // ---- guest pays with tip + split, rates, complains ----
  await guest.reload();
  await guest.waitForSelector(`[data-action=pay][data-order="${orderId}"]`);
  await guest.click(`[data-action=pay][data-order="${orderId}"]`);
  await guest.click('[data-action=pay-method][data-value=transfer]');
  await guest.click('[data-action=pay-tip][data-value=custom]');
  await guest.fill('#custom-tip', '1000');
  await guest.click('[data-action=pay-split][data-delta="1"]');
  await guest.click('[data-action=pay-split][data-delta="1"]');
  step('pay modal: ' + (await guest.textContent('#bill-lines')).split(/\s+/).join(' ').trim());
  await snap(guest, 'pay-modal');
  await guest.click('#pay-confirm');
  await guest.waitForSelector('details[data-toggle=past]');
  await guest.click('details[data-toggle=past] summary');
  const sel = `.ticket[aria-label="Order ${orderId}"]`;
  step('paid: ' + (await guest.textContent(`${sel} .ticket-paid-line`)).trim());
  await guest.click(`${sel} [data-action=star][data-value="4"]`);
  await guest.fill(`textarea[data-draft=comment][data-order="${orderId}"]`, 'Lovely');
  await guest.click(`[data-action=rate][data-order="${orderId}"]`);
  await guest.waitForSelector(`${sel} .ticket-note--rating`);
  step('rated');
  await guest.click(`[data-action=open-complaint][data-order="${orderId}"]`);
  await guest.fill(`textarea[data-draft=complaint][data-order="${orderId}"]`, 'Zobo was warm');
  await guest.click(`[data-action=complain][data-order="${orderId}"]`);
  await guest.waitForSelector(`${sel} .ticket-note--complaint`);
  step('complaint filed');

  // ---- manager resolves it; guest sees the reply on the next poll ----
  await floor.goto(appUrl('#manager'));
  await floor.waitForSelector('.complaint-card');
  const card = floor.locator(`.complaint-card:has-text("order ${orderId},")`);
  await card.locator('input').fill('Swapped for a cold one, on the house');
  await card.locator('[data-action=resolve-complaint]').click();
  await floor.waitForSelector(`.complaint-card:has-text("order ${orderId},") .ticket-note--resolved`);
  step('manager resolved the complaint');
  await guest.waitForSelector(`${sel} .ticket-note--resolved`, { timeout: 15000 });
  step('guest sees the reply: ' + (await guest.textContent(`${sel} .ticket-note--resolved`)).trim());

  // ---- order again ----
  await guest.click(`[data-action=reorder][data-order="${orderId}"]`);
  const lines = (await guest.$$('.cart-line')).length;
  check(lines > 0, 'order again added nothing');
  step('order again -> cart lines: ' + lines);

  // ---- manager adds a dish; guest sees it ----
  const dish = `QA Moi Moi ${Date.now() % 10000}`;
  await floor.click('[data-action=dish-new]');
  await floor.fill('[data-dish=item_name]', dish);
  await floor.fill('[data-dish=price]', '1500');
  await floor.fill('[data-dish=prep_time_minutes]', '12');
  await floor.fill('[data-dish=description]', 'Steamed bean pudding with egg.');
  await floor.click('[data-action=dish-tag][data-value=vegetarian]');
  await floor.click('[data-action=dish-save]');
  await floor.waitForSelector(`.menu-editor td:has-text("${dish}")`);
  await guest.waitForSelector(`.dish-name:has-text("${dish}")`, { timeout: 15000 });
  step('guest menu shows the new dish');

  // ---- sign out locks the staff views again ----
  await floor.click('[data-action=sign-out]');
  await floor.waitForSelector('#signin-form');
  const after = await floor.evaluate(async () => (await fetch('/api/analytics')).status);
  check(after === 401, 'still signed in after sign-out: ' + after);
  step('signed out; Manager is locked again');

  await browser.close();
  // The browser logs every 401 as a console error. Three are deliberate: the
  // guest's probe of /api/orders, the wrong password, and the probe after
  // sign-out. Any other 401 is a real failure.
  const is401 = (e) => e.includes('status of 401');
  const expected401 = { guest: 1, floor: 2 };
  for (const [who, n] of Object.entries(expected401)) {
    const got = errors.filter((e) => e.startsWith(`${who}:`) && is401(e)).length;
    if (got !== n) errors.push(`${who}: expected ${n} deliberate 401s, saw ${got}`);
  }
  errors.splice(0, errors.length, ...errors.filter((e) => !is401(e)));
  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exit(1); }
  console.log('Flow passed with no page errors');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
