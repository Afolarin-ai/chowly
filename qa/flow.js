// End-to-end order flow across Guest, Floor and Manager.
//
//   node qa/flow.js [--shots qa/out/flow] [--phone] [--dark] [--axe]
//
// --dark runs it in the Indigo Night theme.
// --axe runs axe-core at the states only a real order reaches (the Floor's
// prep rows, the pay dialog, the rating and complaint forms) and fails the
// run on any problem.
//
// --phone runs the whole flow on a 390x844 touch screen, where the order
// panel is a drawer that has to be opened from the order bar.
//
// Exits non-zero if any step fails or the page logs an error. Run it against
// a fresh demo server (qa/serve-demo.sh): it expects the seeded menu and staff.
const fs = require('fs');
const { chromium } = require('playwright');
const { appUrl, arg, flag, watchErrors, axeCheck } = require('./lib');

const shots = arg('shots', null);
const phone = flag('phone');
const axe = flag('axe');
const dark = flag('dark');
const axeProblems = [];
const axeAt = async (page, label) => {
  if (!axe) return;
  await page.waitForTimeout(500); // let toasts and dialogs finish fading in, so colours are measured at rest
  const found = await axeCheck(page);
  for (const v of found) axeProblems.push(`${label}: ${v.impact} ${v.rule}: ${v.help}\n    ${v.targets.join('\n    ')}`);
  console.log(found.length ? `AXE  ${label}: ${found.length} problem(s)` : `AXE  ${label}: clean`);
};
if (shots) fs.mkdirSync(shots, { recursive: true });
const snap = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }
    : { viewport: { width: 1440, height: 900 } });
  if (dark) await ctx.addInitScript(() => localStorage.setItem('chowly_theme', 'dark'));
  const guest = await ctx.newPage();
  const floor = await ctx.newPage();
  watchErrors(guest, 'guest', errors);
  watchErrors(floor, 'floor', errors);
  for (const p of [guest, floor]) p.on('dialog', (d) => d.accept());
  const step = (s) => console.log('OK', s);
  const check = (cond, msg) => { if (!cond) throw new Error(msg); };
  // On a phone the order panel is a drawer: open it from the order bar, close it to reach the menu.
  const openOrder = async () => {
    if (!phone) return;
    await guest.click('#cart-fab');
    await guest.waitForSelector('.order-panel.is-open');
    await guest.waitForTimeout(350);
  };
  const closeOrder = async () => {
    if (!phone) return;
    await guest.click('.order-panel .drawer-close');
    await guest.waitForSelector('.order-panel.is-open', { state: 'detached' });
  };

  // ---- guest builds an order with a note ----
  await guest.goto(appUrl('', '?table=9'));
  await guest.fill('#guest-name', 'Flow Tester');
  await guest.click('.dish-photo-btn[data-id="4"]');
  await guest.fill('#item-note', 'Go easy on the pepper');
  await guest.click('[data-action=modal-qty][data-delta="1"]');
  await guest.click('#item-confirm');
  await openOrder();
  await guest.waitForSelector('.cart-line');
  step('dish modal adds a dish with a note: ' + (await guest.textContent('.cart-note')).trim());
  await guest.waitForSelector('.rec');
  const recName = (await guest.textContent('.rec .rec-name')).trim();
  await guest.click('.rec .add-btn');
  step('added suggestion: ' + recName);
  await closeOrder();
  await guest.fill('#menu-search', 'zobo');
  const found = await guest.$$eval('.dish-name', (els) => els.map((e) => e.textContent.trim()));
  check(found.length && found.every((n) => /zobo/i.test(n)), 'search for zobo returned ' + found.join(', '));
  step('search zobo -> ' + found.join(', '));
  await guest.fill('#menu-search', '');
  if (phone) {
    const bar = (await guest.textContent('#cart-fab')).replace(/\s+/g, ' ').trim();
    check(/View order/.test(bar), 'order bar says ' + bar);
    step('order bar: ' + bar);
  }
  await openOrder();
  await guest.click('[data-action=place-order]');
  await guest.waitForSelector('#my-orders .ticket');
  const orderTitle = await guest.textContent('#my-orders .ticket-title');
  const orderId = orderTitle.match(/\d+/)[0];
  step(`placed ${orderTitle.trim()}; eta: ${(await guest.textContent('#my-orders .eta')).trim()}`);
  await guest.click('[data-action=service][data-kind=water]');
  await guest.waitForSelector('.service-btn.is-pending');
  step('water requested');

  // ---- floor runs it ----
  await floor.goto(appUrl('#floor'));
  await floor.click('[data-action=whoami][data-id="2"]');
  await floor.waitForSelector('.alert:has-text("Table 9")');
  await floor.click('.alert:has-text("Table 9") [data-action=ack]');
  await floor.waitForSelector('.alert.is-acknowledged:has-text("Table 9")');
  step('floor acknowledged the water request');
  await floor.click(`[data-action=assign][data-order="${orderId}"]`);
  await floor.waitForSelector(`[data-action=prepared][data-order="${orderId}"]`);
  const count = (await floor.$$(`[data-action=prepared][data-order="${orderId}"]`)).length;
  step(`picked up; ${count} prep rows`);
  await axeAt(floor, 'floor with prep rows');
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
  await axeAt(guest, 'pay dialog');
  await guest.click('#pay-confirm');
  await guest.waitForSelector('details[data-toggle=past]');
  await guest.click('details[data-toggle=past] summary');
  const sel = `.ticket[aria-label="Order ${orderId}"]`;
  step('paid: ' + (await guest.textContent(`${sel} .ticket-paid-line`)).trim());
  await axeAt(guest, 'guest tracking with rating form');
  await guest.click(`${sel} [data-action=star][data-value="4"]`);
  await guest.fill(`textarea[data-draft=comment][data-order="${orderId}"]`, 'Lovely');
  await guest.click(`[data-action=rate][data-order="${orderId}"]`);
  await guest.waitForSelector(`${sel} .ticket-note--rating`);
  step('rated');
  await guest.click(`[data-action=open-complaint][data-order="${orderId}"]`);
  await axeAt(guest, 'guest complaint form');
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

  await browser.close();
  if (axeProblems.length) { console.error('AXE PROBLEMS:\n' + axeProblems.join('\n')); process.exit(1); }
  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exit(1); }
  console.log('Flow passed with no page errors');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
