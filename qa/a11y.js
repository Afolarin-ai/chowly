// Accessibility check with axe-core: every view, both themes, phone and
// desktop, plus the states that only appear after a tap (the order drawer,
// the dish dialog, the dish editor).
//
//   node qa/a11y.js [--out qa/out/a11y.json]
//
// Exits non-zero if axe finds any WCAG 2.2 A/AA or best-practice problem.
// The pay dialog, rating and complaint forms and Floor prep rows need a real
// order, so `node qa/flow.js --axe` checks those along the way.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { THEMES, appUrl, arg, newThemedContext, watchErrors, axeCheck } = require('./lib');

const out = arg('out', null);

const STATES = [
  { name: 'guest', width: 390, url: appUrl('', '?table=5'), ready: '.dish:not(.skeleton)' },
  { name: 'guest', width: 1280, url: appUrl('', '?table=5'), ready: '.dish:not(.skeleton)' },
  {
    name: 'guest, order drawer open', width: 390, url: appUrl('', '?table=5'), ready: '.dish:not(.skeleton)',
    act: async (p) => { await p.click('.add-btn[data-id="1"]'); await p.click('#cart-fab'); await p.waitForSelector('.order-panel.is-open'); await p.waitForTimeout(350); },
  },
  {
    name: 'guest, dish dialog', width: 1280, url: appUrl('', '?table=5'), ready: '.dish:not(.skeleton)',
    act: async (p) => { await p.click('.dish-photo-btn[data-id="2"]'); await p.waitForSelector('.modal'); await p.waitForTimeout(300); },
  },
  { name: 'floor', width: 390, url: appUrl('#floor'), ready: '.ticket' },
  { name: 'floor', width: 1280, url: appUrl('#floor'), ready: '.ticket' },
  { name: 'manager', width: 768, url: appUrl('#manager'), ready: '.menu-editor' },
  { name: 'manager', width: 1280, url: appUrl('#manager'), ready: '.menu-editor' },
  {
    name: 'manager, dish editor', width: 1280, url: appUrl('#manager'), ready: '.menu-editor',
    act: async (p) => { await p.click('[data-action=dish-edit]'); await p.waitForSelector('.modal'); await p.waitForTimeout(300); },
  },
];

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const report = [];
  let problems = 0;
  for (const theme of THEMES) {
    for (const s of STATES) {
      const ctx = await newThemedContext(browser, s.width, theme);
      const page = await ctx.newPage();
      watchErrors(page, `${s.name} ${s.width} ${theme}`, errors);
      await page.goto(s.url);
      await page.waitForSelector(s.ready);
      await page.waitForTimeout(300);
      if (s.act) await s.act(page);
      const found = await axeCheck(page);
      problems += found.length;
      report.push({ state: s.name, width: s.width, theme, violations: found });
      const label = `${s.name}, ${s.width}px, ${theme}`;
      if (!found.length) console.log(`OK   ${label}`);
      else {
        console.log(`FAIL ${label}`);
        for (const v of found) console.log(`     ${v.impact} ${v.rule} (${v.count}): ${v.help}\n       ${v.targets.join('\n       ')}`);
      }
      await ctx.close();
    }
  }
  await browser.close();
  if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 2)); }
  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exit(1); }
  console.log(problems ? `\n${problems} kinds of problem across ${report.filter((r) => r.violations.length).length} states` : `\nNo axe problems in ${report.length} states`);
  process.exit(problems ? 1 : 0);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
