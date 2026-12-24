// Full-page screenshots of every view, at every width, in both themes.
//
//   node qa/screens.js --out qa/out/screens          # PNG, for close review
//   node qa/screens.js --out qa/baseline --jpeg      # smaller files, for the repo
//
// Run against a fresh demo server (qa/serve-demo.sh) so the data matches the
// baseline. Exits non-zero if a page logs an error.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { WIDTHS, THEMES, VIEWS, appUrl, arg, flag, newThemedContext, signInStaff, watchErrors, outDir } = require('./lib');

const out = path.resolve(arg('out', outDir('out', 'screens')));
const jpeg = flag('jpeg');
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const ctx = await newThemedContext(browser, width, theme);
      await signInStaff(ctx);
      const page = await ctx.newPage();
      watchErrors(page, `${theme} ${width}`, errors);
      for (const view of VIEWS) {
        await page.goto(appUrl(view.hash));
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(600); // let charts and timers settle
        const file = path.join(out, `${view.name}-${width}-${theme}.${jpeg ? 'jpg' : 'png'}`);
        await page.screenshot({ path: file, fullPage: true, ...(jpeg ? { type: 'jpeg', quality: 72 } : {}) });
        console.log('saved', path.relative(process.cwd(), file));
      }
      await ctx.close();
    }
  }
  await browser.close();
  if (errors.length) { console.error('PAGE ERRORS:\n' + errors.join('\n')); process.exit(1); }
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
