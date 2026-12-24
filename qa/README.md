# QA: screenshots, audits and the end-to-end flow

These scripts are the safety net for the redesign. They run against a real
Chowly server filled with repeatable demo data, and they change no app code.

## Setup

You need Python with the app's requirements, plus Node 18 or newer with
Playwright:

```bash
pip install -r requirements.txt -r requirements-dev.txt
```

```bash
cd qa && npm install && npx playwright install chromium
```

## Run

Start a server on fresh demo data (seeded the same way every time):

```bash
qa/serve-demo.sh
```

Then, in another terminal:

| Command | What it does |
|---|---|
| `node qa/screens.js` | Full-page screenshots of Guest, Floor and Manager at 360, 390, 768 and 1280px, light and dark, into `qa/out/screens` |
| `node qa/audit.js --compare qa/baseline/audit.json` | Sideways scroll, touch targets under 44px, text under 13px and text contrast, compared with the baseline |
| `node qa/flow.js` | The whole order flow: order with a note, waiter request, pick up, record who cooked each item, serve, pay with tip and split, rate, complain, manager reply, order again, add a dish |
| `node qa/flow.js --phone` | The same flow on a 390x844 touch screen, opening the order drawer from the order bar the way a guest would |
| `node qa/flow.js --dark` | The flow in the Indigo Night theme. Combine with `--phone` |
| `node qa/flow.js --axe` | Also runs axe-core where only a real order gets: the Floor's prep rows, the pay dialog, the rating and complaint forms |
| `node qa/a11y.js` | axe-core (WCAG 2.2 A and AA, plus best practice) on every view at phone and desktop widths, in both themes, with the order drawer, the dish dialog and the dish editor open |
| `python -m pytest` | The API tests |

Run screenshots and audits before `flow.js`, because the flow adds orders to
the demo data. Restart `qa/serve-demo.sh` to start clean again.

`audit.js --fail-on contrast,overflow` exits with an error if those checks
fail. Each redesign phase turns on the checks it is meant to fix.

`QA_BASE_URL` and `QA_APP_PATH` point the scripts at another server or app
path (the app moves to `/app` in phase 7).

## Baseline (phase 0)

`qa/baseline/` holds the app as it was before the redesign:

- `screens/`: 24 screenshots (3 views, 4 widths, 2 themes), saved as JPEG to
  keep the repository small.
- `audit.json`: the audit report.

The baseline audit found:

| Check | Result |
|---|---|
| Sideways scroll | Only Manager at 768px, by 9px. A screen-reader-only label in the menu table escapes its scroll box |
| Touch targets under 44px | 572 across the phone and tablet widths |
| Text under 13px | 696 text elements |
| Text contrast below WCAG AA | 156, all between 3.91 and 4.43 against a 4.5 target |
| Contrast unmeasured | 384 text elements sit on the adire pattern or a photo, which this check can't measure |
