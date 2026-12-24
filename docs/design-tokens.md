# Chowly design tokens

Every colour, size, space and corner in the app comes from
`app/static/css/tokens.css`. This page lists them with what each is for.
If this page and `tokens.css` ever disagree, `tokens.css` is right.

The file has three layers:

1. **Brand palette**: the six Adire colours. These never change.
2. **Derived shades**: darker and lighter steps of the palette, so that
   every text and background pair passes WCAG AA (4.5:1 for text, 3:1
   for marks such as icons, chart bars and stars).
3. **Role tokens** (`--color-*`): what components use. Light values sit on
   `:root`; the dark theme, "Indigo Night", overrides them on
   `[data-theme="dark"]`.

Components use role tokens, never the palette or a raw hex value.
`style.css` still has a few short names from before the redesign
(`--indigo`, `--palm`, `--ink`, `--paper`, `--gold`, `--zobo`, `--leaf`).
They are aliases of the role tokens, declared at the top of `style.css`.

## Brand palette

| Token | Value |
|---|---|
| `--adire-indigo` | `#1D3264` |
| `--natural-ivory` | `#F6F1E7` |
| `--clay-orange` | `#D8784F` |
| `--warm-ochre` | `#D8B66A` |
| `--heritage-green` | `#718675` |
| `--charcoal` | `#292B30` |

## Derived shades

| Token | Value | Note |
|---|---|---|
| `--clay-ink` | `#A9512D` | clay for text: 5.38 on white, 4.78 on ivory |
| `--green-ink` | `#566B5A` | green for text: 5.12 on ivory |
| `--ochre-ink` | `#7A5C17` | ochre for text: 6.23 on white |
| `--brick` | `#9C3B2E` | errors and "late": 6.06 on ivory |
| `--indigo-900` | `#0A1430` |  |
| `--indigo-800` | `#14244A` |  |
| `--indigo-600` | `#2B4A8C` |  |
| `--indigo-500` | `#3556A8` |  |
| `--indigo-300` | `#7C96E6` |  |
| `--indigo-200` | `#9AAEEE` |  |
| `--ivory-sunk` | `#EFE8DA` |  |
| `--stone-600` | `#6B6E76` | neutral stub fill, white text 5.10 |

## Role tokens

| Token | Light | Dark (Indigo Night) | Used for |
|---|---|---|---|
| `--color-bg` | `#F6F1E7` (natural-ivory) | `#0F1830` | Page ground |
| `--color-surface` | `#FFFFFF` | `#172243` | Cards, panels, inputs, dialogs |
| `--color-surface-sunk` | `#EFE8DA` (ivory-sunk) | `#121C38` | Wells inside cards: prep rows, ETA line, skeletons |
| `--color-text` | `#292B30` (charcoal) | `#F6F1E7` (natural-ivory) | Body text and headings |
| `--color-text-muted` | `#5A5C63` | `#B9B3A6` | Secondary text |
| `--color-text-faint` | `#66686E` | `#A29D91` | Labels, hints, axis text (lowest it sits on: sunk, 4.62:1) |
| `--color-border` | `rgba(41, 43, 48, 0.12)` | `rgba(246, 241, 231, 0.1)` | Hairlines and card edges |
| `--color-border-strong` | `rgba(41, 43, 48, 0.24)` | `rgba(246, 241, 231, 0.2)` | Table header rules, drawer and sheet handles |
| `--color-stitch` | `rgba(41, 43, 48, 0.34)` | `rgba(246, 241, 231, 0.3)` | Alabere stitch dividers |
| `--color-brand` | `#1D3264` (adire-indigo) | `#2B4A8C` (indigo-600) | Indigo fields: welcome band, add buttons, selected role, cooking stub |
| `--color-brand-deep` | `#14244A` (indigo-800) | `#0A1430` (indigo-900) | Service panel on the welcome band |
| `--color-brand-hover` | `#2B4A8C` (indigo-600) | `#3556A8` (indigo-500) | Hover on indigo |
| `--color-on-brand` | `#FFFFFF` | `#FFFFFF` | Text on indigo |
| `--color-on-brand-muted` | `#D3D8E4` | `#D3D8E4` | Secondary text on indigo |
| `--color-action` | `#D8784F` (clay-orange) | `#D8784F` (clay-orange) | The one decisive action: send the order, order bar, confirm in dialogs, Floor ticket actions |
| `--color-action-hover` | `#E0895F` | `#E0895F` | Hover on clay |
| `--color-on-action` | `#292B30` (charcoal) | `#292B30` (charcoal) | Text on clay (charcoal, 4.53:1) |
| `--color-action-text` | `#A9512D` (clay-ink) | `#E9966F` | Text links such as "Add a note", the Spicy tag, guest notes on tickets |
| `--color-action-wash` | `#FBEDE6` | `rgba(216, 120, 79, 0.16)` | Spicy tag ground |
| `--color-accent` | `#D8B66A` (warm-ochre) | `#D8B66A` (warm-ochre) | Ochre: new-order stub, waiter-request edge, Popular tag, chosen star fill |
| `--color-on-accent` | `#292B30` (charcoal) | `#292B30` (charcoal) | Text on ochre (7.30:1) |
| `--color-accent-text` | `#7A5C17` (ochre-ink) | `#D8B66A` (warm-ochre) | Ochre text: New pill, request icon, chosen star edge |
| `--color-accent-wash` | `#F4EAD0` | `rgba(216, 182, 106, 0.14)` | New pill ground |
| `--color-success` | `#566B5A` (green-ink) | `#9DB3A1` | Green text: served, done prep rows |
| `--color-success-fill` | `#566B5A` (green-ink) | `#566B5A` (green-ink) | Served stub (white text 5.76:1) |
| `--color-success-wash` | `#E3E9E3` | `rgba(157, 179, 161, 0.14)` | Done prep rows, resolved notes |
| `--color-danger` | `#9C3B2E` (brick) | `#F08A7A` | Brick text: errors, "Running late", slow prep, sold-out chips |
| `--color-danger-fill` | `#9C3B2E` (brick) | `#9C3B2E` (brick) | Error toast |
| `--color-on-danger-fill` | `#FFFFFF` | `#FFFFFF` | Text on brick |
| `--color-danger-wash` | `#F3DEDA` | `rgba(240, 138, 122, 0.14)` | Late pill and ETA ground |
| `--color-info` | `#3556A8` (indigo-500) | `#9AAEEE` (indigo-200) | Indigo text: cooking pill, House favourite tag |
| `--color-info-wash` | `#E4E8F1` | `rgba(124, 150, 230, 0.16)` | Their ground |
| `--color-neutral-fill` | `#6B6E76` (stone-600) | `#6B6E76` (stone-600) | Paid and cancelled stubs |
| `--color-chart-1` | `#3556A8` (indigo-500) | `#7C96E6` (indigo-300) | Chart bars (#1D3264 is too dark to read as a bar) |
| `--color-chart-2` | `#D8784F` (clay-orange) | `#D8784F` (clay-orange) | The highlighted bar (peak day or hour) |
| `--color-chart-grid` | `rgba(41, 43, 48, 0.08)` | `rgba(246, 241, 231, 0.08)` | Grid lines and bar tracks |
| `--color-focus` | `#1D3264` (adire-indigo) | `#D8784F` (clay-orange) | Focus ring (clay in dark, so it shows on indigo) |
| `--color-scrim` | `rgba(20, 22, 28, 0.55)` | `rgba(5, 9, 22, 0.65)` | Behind dialogs and the order drawer |
| `--shadow-card` | `0 0 0 1px var(--color-border)` | `0 0 0 1px var(--color-border)` | Card edge: a hairline, not a shadow |
| `--shadow-float` | `0 18px 50px -18px rgba(10, 20, 48, 0.5)` | `0 18px 50px -18px rgba(0, 0, 0, 0.75)` | Dialogs, drawer, toasts, order bar |

### Rules that go with the colours

- **Clay marks the one decisive action.** Clay buttons carry charcoal
  text. Add buttons are indigo, so a menu never shows a row of orange.
  On the Floor, each ticket has one clay button for its next step.
- **Ticket status lives on the stub:** ochre for new, indigo for cooking,
  green for served, stone once paid or cancelled. "Running late" is brick
  text, never a stub colour.
- **Brick means something needs care** (errors, late, slow prep, sold
  out), so clay never has to mean both "tap here" and "something's wrong".
- **The Adire pattern sits only on indigo**, drawn in ivory at about 20%
  strength, and never behind text or food.
- **Charts** use `--color-chart-1` with `--color-chart-2` for the one bar
  that matters. Checked with a colour-blind simulation (protan, deutan,
  tritan): the two stay clearly apart, and both clear 3:1 against the card
  in both themes.

## Type

One family, **Archivo** (loaded from Google Fonts with its width axis). It
has the naira sign (₦) and tabular figures, which prices and timers use.

| Token | Value | Used for |
|---|---|---|
| `--font-sans` | Archivo, then system sans-serif | Everything, including the printed ticket |
| `--fs-display` | `clamp(34px, 5vw, 44px)` | The guest welcome headline |
| `--fs-title` | `32px` | Page titles, dialog titles, table numbers on stubs |
| `--fs-heading` | `24px` | Section headings, totals; the welcome headline on phones |
| `--fs-item` | `18px` | Dish names, ticket titles |
| `--fs-body` | `16px` | Body text, buttons, inputs |
| `--fs-small` | `14px` | Secondary text, tables |
| `--fs-label` | `13px` | Labels, tags, axis text. Nothing is smaller |
| `--stretch-headline` | `87.5%` | Headlines run slightly narrow; reading text runs at normal width |

## Space, corners and touch

| Token | Value |
|---|---|
| `--s-1` to `--s-8` | `4, 8, 12, 16, 24, 32, 48, 64px` |
| `--r-tag` | `4px`: tags and status pills |
| `--r-control` | `8px`: buttons, inputs, toasts, the order bar |
| `--r-card` | `12px`: cards, dialogs, the order drawer |
| `--r-chip` | `999px`: only filter chips and counts are pills |
| `--target` | `44px`: the smallest tap target, on every control |

## Adire marks (in `style.css`)

| Token | Value | Used for |
|---|---|---|
| `--pattern` | `url(eleko.svg)` | Blank dish tiles |
| `--pattern-band` | `url(eleko-band.svg)` | The strip along the welcome band and the QR sheet |
| `--oniko` | `url(oniko.svg)` | Empty states; turns slowly while loading |
| `--stitch`, `--stitch-v` | CSS dashes | Section dividers and the ticket-stub perforation |
| `--eleko-strip` | `32px` (`24px` on phones) | Height of the Eleko strip |

## Themes, print and system settings

- The app starts in the device's theme (`prefers-color-scheme`) and keeps
  following it until someone picks a theme with the button. That choice
  is saved in `localStorage` as `chowly_theme`.
- `color-scheme` is set per theme, so native controls (select menus,
  scrollbars, autofill) match.
- The kitchen ticket and receipt always print black on white in Archivo,
  whatever the theme.
- With reduced motion on, every animation and transition is cut to an
  instant: the loading pulse, the Oniko turn, and the drawer and dialog
  slides.
