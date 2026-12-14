// Shared settings for the QA scripts.
const path = require('path');

const BASE = (process.env.QA_BASE_URL || 'http://localhost:8765').replace(/\/$/, '');

// The app's entry address. Phase 7 moves the app to /app; until then it is /.
const APP_PATH = process.env.QA_APP_PATH || '/';

const WIDTHS = [360, 390, 768, 1280];
const THEMES = ['light', 'dark'];
const VIEWS = [
  { name: 'guest', hash: '' },
  { name: 'floor', hash: '#floor' },
  { name: 'manager', hash: '#manager' },
];

const appUrl = (hash = '', query = '') => `${BASE}${APP_PATH}${query}${hash}`;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

// Phones and small tablets get touch emulation, which is what the touch-target
// rules are about.
function contextOptions(width, theme) {
  return {
    viewport: { width, height: width < 700 ? 800 : 900 },
    deviceScaleFactor: 1,
    isMobile: width < 700,
    hasTouch: width < 1024,
    colorScheme: theme,
  };
}

// The app reads its theme from localStorage before first paint.
async function newThemedContext(browser, width, theme) {
  const ctx = await browser.newContext(contextOptions(width, theme));
  await ctx.addInitScript((t) => {
    try { localStorage.setItem('chowly_theme', t); } catch (e) { /* private mode */ }
  }, theme);
  return ctx;
}

// Collect page errors and console errors so every script can fail on them.
function watchErrors(page, label, errors) {
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${label}: ${m.text()}`); });
}

const outDir = (...parts) => path.join(__dirname, ...parts);

module.exports = { BASE, APP_PATH, WIDTHS, THEMES, VIEWS, appUrl, arg, flag, newThemedContext, watchErrors, outDir };
