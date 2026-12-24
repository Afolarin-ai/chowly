// Accessibility and layout audit for every view, width and theme.
//
//   node qa/audit.js                                   # report only
//   node qa/audit.js --out qa/baseline/audit.json      # save the report
//   node qa/audit.js --compare qa/baseline/audit.json  # show change since baseline
//   node qa/audit.js --fail-on contrast,overflow       # exit 1 if these fail
//
// Checks:
//   overflow  the page scrolls sideways (intentional scrollers are allowed)
//   targets   tappable controls smaller than 44px, at widths with touch input
//   text      text set below 13px
//   contrast  text below WCAG AA against the colour actually behind it
//             (4.5:1, or 3:1 for large text). Text over an image, gradient or
//             pattern can't be measured this way and is counted as "unmeasured".
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { BASE, WIDTHS, THEMES, VIEWS, appUrl, arg, newThemedContext, signInStaff, watchErrors } = require('./lib');

const MIN_TARGET = 44;
const MIN_TEXT = 13;
const CHECKS = ['overflow', 'targets', 'text', 'contrast'];
const failOn = (arg('fail-on', '') || '').split(',').filter(Boolean);
for (const c of failOn) if (!CHECKS.includes(c)) { console.error(`Unknown check "${c}". Use: ${CHECKS.join(', ')}`); process.exit(2); }

// Runs inside the page.
function inspect({ minTarget, minText, touch }) {
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[\s,\/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const over = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const hex = ({ r, g, b }) => '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  const key = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
    return el.tagName.toLowerCase() + cls;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    for (let n = el; n && n !== document; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
      if (s.clip === 'rect(0px, 0px, 0px, 0px)' || s.clipPath === 'inset(50%)') return false;
    }
    return true;
  };
  // The colour behind an element: stack semi-transparent backgrounds until an
  // opaque one, starting from the page background. Returns null over images.
  const behind = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== 'none') return null;
      const c = parse(s.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) base = layers[i].a >= 1 ? layers[i] : over(layers[i], base);
    return base;
  };

  const doc = document.documentElement;
  const overflowPx = Math.max(0, doc.scrollWidth - window.innerWidth);
  const overflowElements = [];
  if (overflowPx) {
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= window.innerWidth + 1) continue;
      // Walk the containing-block chain: an absolutely positioned element is
      // clipped by its positioned ancestor, not by its parent, so it can escape
      // a scroll box and widen the page.
      let scroller = false;
      const up = (n) => {
        const pos = getComputedStyle(n).position;
        if (pos === 'fixed') return null;
        return pos === 'absolute' ? n.offsetParent : n.parentElement;
      };
      for (let p = up(el); p && p !== document.body && p !== doc; p = up(p)) {
        if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflowX)) { scroller = true; break; }
      }
      if (!scroller) overflowElements.push(`${key(el)} right edge ${Math.round(r.right)}px`);
    }
  }

  const targets = {};
  if (touch) {
    for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, summary, [role=tab], [role=radio], [tabindex="0"]')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= minTarget && r.height >= minTarget) continue;
      const k = key(el);
      targets[k] = targets[k] || { count: 0, size: `${Math.round(r.width)}x${Math.round(r.height)}` };
      targets[k].count++;
    }
  }

  const text = {};
  const fails = {};
  let checked = 0;
  let unmeasured = 0;
  for (const el of document.querySelectorAll('body *')) {
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
    if (!own || !visible(el)) continue;
    const s = getComputedStyle(el);
    const size = parseFloat(s.fontSize);
    if (size < minText) text[size] = (text[size] || 0) + 1;
    const fg = parse(s.color);
    const bg = behind(el);
    if (!fg) continue;
    if (!bg) { unmeasured++; continue; }
    checked++;
    const shown = fg.a < 1 ? over(fg, bg) : fg;
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    const r = ratio(shown, bg);
    if (r + 1e-6 < need) {
      const k = `${key(el)} ${hex(shown)} on ${hex(bg)}`;
      fails[k] = fails[k] || { element: key(el), fg: hex(shown), bg: hex(bg), ratio: Math.round(r * 100) / 100, need, count: 0, sample: own.slice(0, 40) };
      fails[k].count++;
    }
  }
  return {
    overflowPx,
    overflowElements: [...new Set(overflowElements)].slice(0, 10),
    smallTargets: Object.entries(targets).map(([k, v]) => ({ element: k, ...v })).sort((a, b) => b.count - a.count),
    smallText: text,
    contrast: { checked, unmeasured, failures: Object.values(fails).sort((a, b) => a.ratio - b.ratio) },
  };
}

const total = (results) => ({
  overflow: results.filter((r) => r.overflowPx > 0).length,
  targets: results.reduce((n, r) => n + r.smallTargets.reduce((m, t) => m + t.count, 0), 0),
  text: results.reduce((n, r) => n + Object.values(r.smallText).reduce((m, c) => m + c, 0), 0),
  contrast: results.reduce((n, r) => n + r.contrast.failures.reduce((m, f) => m + f.count, 0), 0),
  unmeasured: results.reduce((n, r) => n + r.contrast.unmeasured, 0),
});

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const results = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const ctx = await newThemedContext(browser, width, theme);
      await signInStaff(ctx);
      const page = await ctx.newPage();
      watchErrors(page, `${theme} ${width}`, errors);
      for (const view of VIEWS) {
        await page.goto(appUrl(view.hash));
        await page.waitForLoadState('networkidle');
        await page.waitForTimeout(600);
        const r = await page.evaluate(inspect, { minTarget: MIN_TARGET, minText: MIN_TEXT, touch: width < 1024 });
        results.push({ view: view.name, width, theme, ...r });
      }
      await ctx.close();
    }
  }
  await browser.close();

  const totals = total(results);
  const report = { generated: new Date().toISOString(), base: BASE, rules: { minTarget: MIN_TARGET, minText: MIN_TEXT, contrast: 'WCAG 2.1 AA' }, totals, results };
  const out = arg('out', null);
  if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 1)); }

  console.log('view      width theme  overflow  targets<44  text<13  contrast  unmeasured');
  for (const r of results) {
    const t = r.smallTargets.reduce((m, x) => m + x.count, 0);
    const s = Object.values(r.smallText).reduce((m, c) => m + c, 0);
    const c = r.contrast.failures.reduce((m, f) => m + f.count, 0);
    console.log(`${r.view.padEnd(9)} ${String(r.width).padEnd(5)} ${r.theme.padEnd(6)} ${String(r.overflowPx ? r.overflowPx + 'px' : '0').padEnd(9)} ${String(t).padEnd(11)} ${String(s).padEnd(8)} ${String(c).padEnd(9)} ${r.contrast.unmeasured}`);
  }
  const fmt = (o) => `overflow ${o.overflow} pages, targets ${o.targets}, small text ${o.text}, contrast ${o.contrast}, unmeasured ${o.unmeasured}`;
  console.log('\nTotals: ' + fmt(totals));
  const cmp = arg('compare', null);
  if (cmp && fs.existsSync(cmp)) console.log('Baseline: ' + fmt(JSON.parse(fs.readFileSync(cmp, 'utf8')).totals));

  const worst = {};
  for (const r of results) for (const f of r.contrast.failures) {
    const k = `${f.element} ${f.fg} on ${f.bg}`;
    worst[k] = worst[k] || { ...f, where: new Set() };
    worst[k].where.add(`${r.view} ${r.theme}`);
  }
  const list = Object.values(worst).sort((a, b) => a.ratio - b.ratio).slice(0, 12);
  if (list.length) {
    console.log('\nLowest contrast (up to 12):');
    for (const f of list) console.log(`  ${f.ratio.toFixed(2)} (needs ${f.need})  ${f.element}  ${f.fg} on ${f.bg}  "${f.sample}"  [${[...f.where].join(', ')}]`);
  }

  if (errors.length) { console.error('\nPAGE ERRORS:\n' + errors.join('\n')); process.exit(1); }
  const failing = failOn.filter((c) => totals[c] > 0);
  if (failing.length) { console.error(`\nFailing checks: ${failing.join(', ')}`); process.exit(1); }
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
