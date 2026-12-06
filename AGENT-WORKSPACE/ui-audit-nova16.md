# AgentRemote — UI Audit (Huawei nova 16, 366×800 CSS @ DPR 3.5)

## 0. Method & the one caveat you must read first

**I could not see your screenshots.** My model (`deepseek-v4.1-flash-sg`) rejects image input: `read_image` returned *"model does not declare image input; switch to an image-capable model"*. There is no image-capable model reachable from this session. Rather than invent visual impressions, I did two things that produce *harder* evidence than eyeballing:

1. **Decoded the PNGs pixel-by-pixel** (custom zlib/PNG decoder, no deps). Every coordinate, size, colour and ink-height below is **measured** from `shots/nova16-{dark,light,warm}-{task,me}.png` at physical 1281×2800, converted to CSS px by ÷3.5.
2. **Read the live CSS/markup** in `client/index.html` to explain each measured symptom.

Consequences you need to know:

- **The files changed under me mid-audit.** `shots/nova16-dark-task.png` was re-captured at 22:21:40 (after a CSS pass), while `nova16-{light,warm}-{task,me}.png` and `nova16-dark-me.png` are still from **22:19:30–33** (pre-pass). `client/index.html` was rewritten again at **22:24:48**. So:
  - Geometry I quote for **dark-task** reflects the 22:21 build.
  - Geometry for **the other five** reflects the 22:19 build.
  - **Selectors and current property values** are read from the 22:24:48 file — those are live and safe to edit.
  - Several defects I flag (notably `.btn.danger` going transparent, `#sendTask` collapsing to a 38px circle) **were already partially addressed between my measurements and now.** I mark those explicitly as `[IN FLUX]`.
- I cannot judge: anti-aliasing quality, icon glyph shapes, gradient banding, shadow softness, or how photos/images look. I *can* judge: geometry, spacing, type metrics, contrast ratios, radii, borders, and structural CSS bugs. Those are where "low-end" actually lives.

Legend: **M** = measured from pixels. **C** = read from source. `[IN FLUX]` = the parent agent changed this after capture.

---

## 1. Screen-by-screen inventory

### Shared frame (all 6 screenshots)

| Region | Geometry (CSS px) | Colour observed |
|---|---|---|
| Notch / status-bar reserve | y 0 → 44 (inert, shows body bg) | M: `#0C1727`→`#0F1C30` (dark), `#F4F2EC` (warm), `#EFF4FB` (light) |
| Header | y 44 → 98 (54 tall) | transparent over body gradient |
| Header title ink | y 21.4 → 36.0 (**14.6 tall**), left edge x=16 | `#EAF1FB` (dark), `#2B2118` (warm), `#0F1A2A` (light) |
| Status pill | x **279 → 350**, y **12 → 42.6** (71 wide × **28** tall, radius pill) | surface + 1px `--line` border |
| Status dot | x **290 → 296** (**7×7**, r=50%) | `#3DD68C` (dark) / `#2F8A57` (warm) — connected state |
| Status text | starts x **305**, ink y 21.4 → 33.1 (**11.7** tall ≈ 12px font) | same as dot colour |
| Bottom nav | y **733 → 800** (67 tall); border-top at y **732** | **nav surface ≈ page bg** (see D1) |
| Nav icon+label block | ink y 747.7 → 783.4 (36 tall), spanning x 40.9 → 324.9 | `#7A8CA6` inactive / `#4E9AF7` active |
| Gesture bar reserve | y 774 → 800 (inert) | — |

**The nav has no visible surface.** M: at x=5 (between icon groups) the strip is `#0A1220` in dark, `#FBF6EC` in warm, `#F4F7FB` in light — i.e. *identical to page background*. C: `nav{background:color-mix(in srgb,var(--bg) 92%,transparent)}` composites a 92%-`--bg` wash over content that is *also* `--bg`, so the result is `--bg`. Computed: dark `#1E2532` over a `#0A1220` page reads as +0.03 luminance; light `#F5F8FB` vs `#F4F7FB`; warm `#FBF7EE` vs `#FBF6EC`. **All three are invisible.** The only separator is a 1px `color-mix(--line 60%, transparent)` hairline.

### 1.1 `nova16-dark-task.png` (Chat, dark) — 22:21 build

Top→bottom, measured:

| y (CSS) | Content | Measurement |
|---|---|---|
| 0 → 44 | notch reserve, nothing | — |
| 44 → 98 | header: title "任务" left (ink 21.4→36.0, h 14.6), status pill right (x 279→350, h 28) | pill border `#25334C`, fill `#131E30` |
| ~110 → 130 | context chip row, **centred**: single chip x **166.3 → 199.4** (33.4 wide), fill `#1A2740` | M |
| 142 → 203 | **user bubble** (right-aligned): body x **158 → 314** (156 wide), accent `#4A92F0`; ink `#FFFFFF`; bottom-right corner squared to 6px | M |
| 156 → 174 | accent text row inside bubble at full width | — |
| 203 → 310 | agent bubble(s) left: surface `#131E30`, x **56 → 149** (90–94 wide) — **narrow, ~28% of viewport** | M |
| 310 → 630 | repeating message rows, same two columns | — |
| 394 → 456 | second user bubble, x 158 → 314 | — |
| **630 → 656** | **empty band** (26 px of nothing above the composer) | M |
| 656 → 710 | **compose bar**: 1px border `#25334C`, fill `#1A2740`, spans **x 16 → 350** (334 wide), **54 tall**, radius `--r-pill` | M |
| 710 → 713 | 3px gap | M |
| 713 → 714 | nav border-top `#19253A` | M |
| 714 → 800 | nav: **86 tall**, no surface; icons+labels ink y 724 → 762 | M |

Chat viewport available for messages: roughly **y 130 → 656 = 526px**, of which ~26px at the bottom is dead space.

### 1.2 `nova16-light-task.png` (Chat, light) — 22:19 build

Same structure, different build. Measured:

| y (CSS) | Content | Measurement |
|---|---|---|
| 0 → 44 | notch reserve | `#F4F2EC`-family |
| 44 → 98 | header, title ink 14.6 tall | `#0F1A2A` |
| ~118 → 130 | **user bubble**, accent `#2C7BE5`, **x 168 → 293 (125 wide)** | M |
| 142 → 166 | agent bubble fill `#F6EEE0` (that is `--surface2` in *warm*, i.e. these bubbles are hard-coded, see D6) | M |
| 200 → 240 | agent bubble `#FFFDF8`, x **61 → 147** (86 wide) | M |
| 260 → 340 | agent bubble x **57 → 145** (88 wide) | M |
| 374 → 434 | second user bubble, `#C2762A` accent — **warm colour inside a light-theme shot** | M |
| 675 → 731 | compose bar `#FFFDF8`, border `#D9C8AC` (= warm `--line2`), x 16→350 | M |
| 732 | nav border `#E8DCC8` (= warm `--line`) | M |
| 733 → 800 | nav, **no surface**, 67 tall | M |

> **D0 (root cause):** the light-theme screenshots contain **warm-theme colours** (`#C2762A`, `#F6EEE0`, `#D9C8AC`, `#E8DCC8`). Either `data-theme` is applied per-element/leaking, or the capture harness switches theme without a full re-render. This is why the light and warm screenshots look nearly identical apart from the accent. **Verify before trusting any light/warm comparison.**

### 1.3 `nova16-warm-task.png` (Chat, warm) — 22:19 build

| y (CSS) | Content | Measurement |
|---|---|---|
| 79 → 119 | context chip: fill `#F6EEE0`, **x 166.9 → 198.9** (32 wide, centred) | M |
| **119 → 174** | **user bubble**: accent `#C2762A`, x **161 → 310** (149 wide). Text `#FFFFFF` on `#C2762A`. | M |
| 129 → 141 | inner row `#F4E6D8` (lighter chip inside the bubble) | M |
| 174 → 200 | gap | M |
| 200 → 240 | agent bubble: `#FFFDF8` fill, x **61 → 147** (86 wide) | M |
| 240 | inner text `#E8E3DA` (muted, 11px) | M |
| 260 → 340 | agent bubble x 57 → 145, contains `#F6EEE0` code chips | M |
| **374 → 434** | **second user bubble**, identical geometry to the first (x 161 → 310) | M |
| 370 | `#F6F3EB` wash — the *only* place a shadow is visible | M |
| 434 → 675 | large empty chat area (241px) | M |
| 675 → 731 | compose bar `#FFFDF8`, border `#D9C8AC`, radius pill | M |
| 732 | nav border `#E8DCC8` | M |
| 733 → 800 | nav, **no surface**, 67 tall, labels ink y 764 → 783 | M |

### 1.4 `nova16-dark-me.png` (Settings "我的", dark) — 22:19 build

| y (CSS) | Element | Measurement |
|---|---|---|
| 44 → 98 | header "我的" + status pill | title ink 14.6 |
| 79 → 90 | `.sect-label` "模型" — ink y 81.1 → 92.6, **11.5 tall ≈ 11px** | M |
| **104 → 173** | **Card 1** "模型": border `#25334C`, fill `#131E30`, **x 16 → 350**, **69 tall** | M |
| 121 → 135 | `.mc-name` ink **13.7 tall ≈ 14px**, x 80 → ~120 | M |
| ~152 | `.mc-prov` — **ink 0.9 tall**: the line is effectively **blank** (`—` or empty) | M |
| 218 → 234 | `.sect-label` "外观" ink band (short) | M |
| **218 → 300** | **Card 2** "外观": **81 tall**, contains `.seg` | M |
| 234 → 284 | `.seg` track `#131E30` x 32 → 334 (302 wide), active pill `#22324E` **x 114 → 164 (50 wide)** | M |
| 253 → 266 | seg label ink **12.9 tall ≈ 13px** | M |
| 300 → 346 | `.sect-label` "语音" (46px of vertical space for an 11px label) | M |
| **346 → 424** | **Card 3** "语音": **78 tall**; row "收到回复时自动朗读" + `关闭` button | M |
| 430 → 437 | helper text ink (muted 11px) | M |
| 474 → 520 | `.sect-label` "任务历史" (46px) | M |
| **520 → 630** | **Card 4** "任务历史": **110 tall**, two `infoRow`s split by a 1px divider at y 578 | M |
| 550 → 564 | infoRow text ink **14.3 tall ≈ 15px** | M |
| 631 → 639 | 8px gap | M |
| **639 → 681** | **Button** "查看历史任务": fill `#1A2740`, border `#334662`, **x 16 → 350 (334 wide), 41 tall** | M |
| 681 → 689 | 8px gap | M |
| **689 → 732** | **Button** "清空本地历史" (danger): fill `#241825`, border `#712B35`, 41 tall | M |
| 732 | nav border `#25334C` | M |
| 733 → 800 | nav (no surface) | M |

### 1.5 `nova16-light-me.png` (Settings, light)

Identical y-grid to 1.4. Differences:

- Cards: fill `#FFFFFF`, border `#DCE4EF`, x **16 → 350**.
- `.seg` track `#FFFFFF` x 32 → 334; **active pill `#E0E8F3` x 167 → 217 (50 wide)** — i.e. the active segment sits in a *different horizontal position* than in dark (x 114). Active segment is segment #3 ("浅色") in light vs #2 in dark.
- Primary button fill `#EDF2F9`, border `#C5D2E3` — **identical treatment to the danger button below it**, which is why the two CTAs read as one undifferentiated stack.
- Helper text ink `#788AA3` on `#FFFFFF` = **3.72:1** (fails AA).
- Nav: no surface.

### 1.6 `nova16-warm-me.png` (Settings, warm)

| y | Element | Measurement |
|---|---|---|
| 81 → 93 | "模型" label, `#8C7A63` | M |
| **104 → 173** | Card 1 fill `#FFFDF8`, border `#E8DCC8`, x 16 → 350 | M |
| 121 → 135 | `.mc-name` ink 13.7 (`#2B2118`) | M |
| **~152** | `.mc-prov` **blank** — ink 0.9 tall | M |
| 218 → 300 | Card 2 | M |
| 234 → 284 | `.seg` track `#FFFDF8` x 32→334; **active pill `#EEE2CE` x 220 → 270 (50 wide)** = segment #3 | M |
| 300 → 346 | "语音" label | M |
| 346 → 424 | Card 3 | M |
| 430 → 437 | helper text `#8C7A63` on `#FFFDF8` = **4.07:1** (fails AA) | M |
| 520 → 630 | Card 4 | M |
| 639 → 681 | Button "查看历史任务": fill `#F6EEE0`, border `#D9C8AC` | M |
| 689 → 732 | Button "清空本地历史": fill `#F8E1D8`, border `#F1A4A1`, text `#C33B2F` | M |
| 733 → 800 | nav, no surface; active label `#C2762A` at x 304 → 314 | M |

> **D0b:** the active `.seg` pill is at **x 114 (dark), x 167 (light), x 220 (warm)** — 50px wide each. Three different active indices across three captures of the *same* settings state. Combined with D0 this means the theme controls are not capturing a trustworthy state.

---

## 2. Defect list — ranked by how amateur it makes the app look

### D1 — The bottom tab bar has no surface at all **[highest impact]**
- **(a)** All six screens.
- **(b)** M: the nav strip's background is pixel-identical to the page background in all three themes (`#0A1220`, `#FBF6EC`, `#F4F7FB`). C: `nav{background:color-mix(in srgb,var(--bg) 92%,transparent);backdrop-filter:blur(18px) saturate(1.2)}` — a 92%-bg wash over bg-coloured content is invisible by construction. There is no `z-index`, no shadow, no elevation. The nav is a 1px hairline + floating text.
- **(c)** This is the single strongest "raw HTML" tell. Every commercial app (WeChat, QQ, ToDesk, RustDesk, Parsec) separates the tab bar with *either* a tonal step (surface vs bg) *or* a shadow, usually both. With none, the labels look like stray text pinned to the viewport edge, and the 86px/67px dead zone below them reads as an unfinished layout.
- **(d)**
  ```css
  nav{
    background: var(--surface);            /* a real tonal step, not a wash */
    border-top: 1px solid var(--line);
    box-shadow: 0 -1px 0 var(--line), 0 -8px 24px rgba(0,0,0,.28);
    z-index: 30;                            /* was unset */
    padding: 6px 8px calc(var(--safe-bottom) + 6px);
  }
  ```
  With `--surface` dark `#131E30` vs `--bg` `#0A1220` = **1.12:1**… still too weak. Use an explicit step instead:
  ```css
  :root{ --nav-bg:#141F33; }                                  /* dark  */
  :root[data-theme="light"]{ --nav-bg:#FFFFFF; }
  :root[data-theme="warm"]{ --nav-bg:#F6EEE0; }
  nav{ background:var(--nav-bg); border-top:1px solid var(--line2); z-index:30; }
  ```
  Warm: `#F6EEE0` vs `#FBF6EC` = **1.07:1** — a tonal step alone is not enough on light themes. **Add the shadow unconditionally**: `box-shadow:0 -1px 0 var(--line), 0 -6px 18px rgba(0,0,0,.10)` (light/warm) / `0 -6px 18px rgba(0,0,0,.45)` (dark).

### D2 — Nav bar is 86px tall in the task screenshot, 67px in the others, with a 14px-of-nothing gap above it
- **(a)** `nova16-dark-task` (86) vs `light-task`/`warm-task`/all `-me` (67).
- **(b)** M: dark-task nav spans y 714 → 800; every other screenshot 733 → 800. A 19px discrepancy between two captures of the same device. Also, dark-task has a **3px gap** (y 710 → 713) between compose bar and nav border, then 86px of nav.
- **(c)** The tab bar visibly jumps height when you switch tabs. Users read that as a bug, and "bug" = demo.
- **(d)** Pin the nav to a fixed height and make the content column account for it exactly:
  ```css
  :root{ --nav-h: 56px; }
  nav{ height: calc(var(--nav-h) + var(--safe-bottom)); box-sizing: content-box; padding: 0 8px; }
  nav button{ min-height: var(--nav-h); }
  main, main.chat-mode{ padding-bottom: calc(var(--safe-bottom) + var(--nav-h)); }
  ```
  `nav-h: 56` + 26 safe = 82px total. Content bottom padding must equal the same expression — currently `main` uses `calc(--safe-bottom + --nav-h)` (line 126) while the nav's own height is `content + padding + safe`, so the two never match.

### D3 — The chat column is badly proportioned on a 366px-wide screen
- **(a)** All three task screenshots.
- **(b)** M: agent bubbles are **86–94px wide**; user bubbles **149–156px**. On a 366px viewport that is 23–26% for agent, 41–43% for user. Meanwhile the *empty* right/left margin is 200px+. Both bubble types are also **vertically short** (user bubble 55px tall for what appears to be 2–3 lines) — the text is wrapping very aggressively inside a ~130px text box.
- **(c)** Chat bubbles that are one-word-per-line look like a broken `<table>`, not a messenger. WeChat/Telegram on a 366px screen run bubbles at 60–75% of viewport width. This is the "badly adapted layout" complaint.
- **(d)** C: `.msg{max-width:78%}` (line 343) plus `.msg-row.theirs .msg{max-width:calc(100% - 40px)}` (line 355) — the *later, weaker* rule wins, but the real problem is the bubble is sized by content, and the content is short. Set a **min** width so short messages still read as bubbles, and a sane max:
  ```css
  .msg{ max-width: min(78%, 300px); min-width: 64px; padding: 10px 12px; }
  .msg-row.theirs .msg{ max-width: calc(100% - 56px); }   /* 32 avatar + 8 gap + 16 right edge */
  .msg-row.mine   .msg{ max-width: calc(100% - 40px); }
  ```
  And kill the conflicting rule: delete line 355's `max-width:calc(100% - 40px)` override or make the specificity explicit (`.msg-row.theirs > .msg`).

### D4 — `#app` is not a positioning context, so `nav`, `#toast`, `#basketBar` and `#sheet` all escape to the viewport
- **(a)** All screens (structural).
- **(b)** C: `#app{display:flex;flex-direction:column;height:100dvh}` (line 115) has **no `position`**, yet `nav{position:absolute}` (127), `#toast{position:absolute}` (146), `#basketBar{position:absolute}` (182), `#sheetMask{position:absolute;inset:0}` (525), `#sheet{position:absolute}` (526) are all positioned against the *initial containing block*.
- **(c)** Everything still *looks* fine because `#app` happens to fill the viewport — until a soft keyboard opens (`100dvh` shrinks, viewport does not), or a sheet opens over a scrolled page. Then toasts and sheets detach from their intended anchor. This is the class of bug that makes an app feel unpredictable.
- **(d)**
  ```css
  #app{ position: relative; }   /* one line, fixes all four */
  ```
  Then keep `nav{position:absolute;inset:auto 0 0 0}`. Verify the toast still clears the nav: `#toast{bottom:calc(var(--safe-bottom) + var(--nav-h) + 20px)}`.

### D5 — Three different "primary action" treatments on the same settings page
- **(a)** `-me` × 3.
- **(b)** M: "查看历史任务" is a neutral surface2 button (dark `#1A2740`/`#334662`; warm `#F6EEE0`/`#D9C8AC`). "清空本地历史" is a tinted danger (dark `#241825`/`#712B35`; warm `#F8E1D8`/`#F1A4A1`). "切换" (in the model card) is a third, smaller `.btn`. In the *light* capture the neutral and danger buttons are **visually identical** (`#EDF2F9`/`#C5D2E3` vs the same).
- **(c)** No hierarchy at a glance: a destructive action looks like a normal one, and a normal action looks like a disabled one. `[IN FLUX]` — `.btn.danger` is currently `background:transparent;border-color:transparent` (line 144), which removes the tint entirely and makes it *worse* on light/warm (text-only red on white is fine, but on the neutral stack it now reads as a stray link).
- **(d)** Define three tiers once and use only these:
  ```css
  /* secondary — default list action */
  .btn{ background:var(--surface2); border:1px solid var(--line); color:var(--fg); }
  /* primary — one per screen, max */
  .btn.primary{ background:var(--accent); border:1px solid var(--accent); color:#fff; font-weight:600; }
  /* destructive — never filled, always tinted + outlined */
  .btn.danger{ background:rgba(229,72,77,.10); border:1px solid rgba(229,72,77,.45); color:var(--danger); font-weight:600; }
  :root[data-theme="light"] .btn.danger{ background:rgba(206,42,47,.08); border-color:rgba(206,42,47,.35); }
  :root[data-theme="warm"]  .btn.danger{ background:rgba(195,59,47,.09); border-color:rgba(195,59,47,.38); }
  ```
  And make "查看历史任务" the **primary** (it's the page's main action), leaving "清空本地历史" as the only danger.

### D6 — Hard-coded colours leak across themes
- **(a)** light-task, warm-task, dark-me.
- **(b)** M: light-task contains `#C2762A` (warm accent), `#F6EEE0` (warm surface2), `#D9C8AC`/`#E8DCC8` (warm line/line2). C: `#pad{background:…#151E2C; border:1px solid #364861}` (line 478), `.msg.err{color:#FF8A8E}` (348), `#tab-screen .btn[aria-pressed=true]{background:#244374;border-color:#639CFB}` (484), `.chip{border:1px solid rgba(79,141,247,.4)}` (328), `.msg.user{box-shadow:0 2px 10px rgba(78,154,247,.22)}` (346), `#loupe{background:#0A1220}` (504) — all blue-theme literals that never change with theme.
- **(c)** Warm and light themes inherit blue accents in chips, pressed states, and errors. On a "paper" palette a saturated blue outline is instantly wrong, and it proves the theme is a skin rather than a system.
- **(d)** Replace every literal with a token. Minimum set:
  ```css
  :root{ --accent-ring:rgba(78,154,247,.40); --accent-shadow:rgba(78,154,247,.22); --pad-bg:#151E2C; --pad-line:#364861; --err-fg:#FF8A8E; }
  :root[data-theme="light"]{ --accent-ring:rgba(44,123,229,.35); --accent-shadow:rgba(44,123,229,.18); --pad-bg:#E6EDF7; --pad-line:#C5D2E3; --err-fg:#CE2A2F; }
  :root[data-theme="warm"]{ --accent-ring:rgba(194,118,42,.35); --accent-shadow:rgba(194,118,42,.18); --pad-bg:#F8F1E5; --pad-line:#D9C8AC; --err-fg:#C33B2F; }
  .chip{ border-color:var(--accent-ring); }
  .msg.user{ box-shadow:0 2px 10px var(--accent-shadow); }
  .msg.err{ color:var(--err-fg); }
  #pad{ background:var(--pad-bg); border-color:var(--pad-line); }
  ```
  **And investigate D0** — a light capture containing warm hexes means the theme switch itself is broken, not just the tokens.

### D7 — Type scale is declared but not enforced; 13 distinct sizes still ship
- **(a)** All screens.
- **(b)** C: five tokens exist (`--fs-caption:11 / --fs-meta:12 / --fs-label:13 / --fs-body:15 / --fs-title:17 / --fs-h1:22`) but the stylesheet still contains hard-coded `11.5px`, `12.5px`, `13.5px`, `14px`, `14.5px`, `16px`, `16.5px`, `19px`, `22px`, `24px` across ~82 `font-size` declarations. M confirms a 6-step ladder in practice: measured ink heights cluster at **11.5 / 12.0 / 12.9 / 13.7 / 14.3 / 14.6** (→ 11 / 12 / 13 / 14 / 15 / 15 px). `.sect-label` is 11px, `.infoRow` label is 15px, `.infoRow .v` is 13px — a **label smaller than its own value**, which inverts hierarchy.
- **(c)** Ad-hoc sizes are the #1 visual tell of hand-rolled CSS. The eye can't name it but registers "nothing lines up".
- **(d)** Collapse to a 6-step scale and use *only* tokens:
  ```css
  :root{
    --fs-11:11px; --fs-12:12px; --fs-13:13px; --fs-15:15px; --fs-17:17px; --fs-22:22px;
    --lh-tight:1.25; --lh-body:1.5;
  }
  ```
  Then: `.sect-label{font-size:var(--fs-12); letter-spacing:.4px; text-transform:none}`; `.infoRow{font-size:var(--fs-15)}`; `.infoRow .v{font-size:var(--fs-15); color:var(--fg)}`; `.mc-name{font-size:var(--fs-15)}`; `.mc-prov{font-size:var(--fs-13)}`; nav labels `var(--fs-11)`; header title `var(--fs-17)`.

### D8 — Section labels are 11px, low-contrast, and spaced 46px apart
- **(a)** `-me` × 3.
- **(b)** M: `.sect-label` ink is **11.5px tall** and each label occupies a **46px vertical band** (y 300→346 for "语音"). The gap between cards is 8px (card 3 ends 424, next label band 474). So a 11px label gets 20px above and 8px below while being the *weakest* element on screen. M: warm label `#8C7A63` on `#FBF6EC` = **3.84:1** (fails AA for 11px).
- **(c)** WeChat/QQ settings pages use 12–13px grey headers with 24–28px rhythm. 46px of air around an 11px label reads as accidental whitespace, not deliberate grouping.
- **(d)**
  ```css
  .sect-label{
    font-size: var(--fs-12);
    font-weight: 600;
    letter-spacing: .4px;
    color: var(--fg2);              /* not --muted */
    margin: 24px 4px 8px;           /* 24 / 4 / 8 */
  }
  .sect-label:first-child{ margin-top: 8px; }
  .card{ margin-bottom: 0; }        /* rhythm comes from the label, not the card */
  ```

### D9 — `.infoRow` borders, inconsistent row padding, and a divider that stops short
- **(a)** `-me` × 3, card 3 and card 4.
- **(b)** M: Card 4 (y 520 → 630) shows a divider at y **578** spanning the card's inner width; card 3 (y 346 → 424) has an inline `style="padding-bottom:10px"` on its `.infoRow` (line 748) and card 4 has `style="padding-bottom:4px"` (line 760) — two different inline paddings in the same list. C: `.infoRow{padding:12px 0; border-bottom:1px solid color-mix(--line 70%,transparent); min-height:44px}` (line 520).
- **(c)** Inline `padding-bottom` overrides on individual rows are the definition of ad-hoc. The 70%-alpha hairline is also *lighter* than the card's own border, so the divider looks like a rendering seam.
- **(d)**
  ```css
  .infoRow{ padding: 0; min-height: 52px; border-bottom: 1px solid var(--line); font-size: var(--fs-15); }
  .infoRow .k{ color: var(--fg2); }
  .infoRow .v{ color: var(--fg); font-size: var(--fs-15); font-weight: 500; }
  .infoRow:last-child{ border-bottom: 0; }
  ```
  Remove both inline `padding-bottom` overrides from the markup.

### D10 — The `.seg` segmented control is not a segmented control
- **(a)** `-me` × 3, `-screen`.
- **(b)** M: `.seg` track x 32 → 334 (302px), inner padding 3px, active pill **50px wide** at x 114 / 167 / 220 depending on theme. C: `.seg{padding:3px; border:1px solid var(--line); border-radius:var(--r-sm)}` and `.seg button{min-height:38px; padding:0 12px; border-radius:var(--r-xs)}` (458–460). The active pill is `--surface3`, which on warm is `#EEE2CE` — only **1.19:1** against the `#FFFDF8` track. There is no active shadow, no animation, no equal-width distribution.
- **(c)** A 4-option control where the selected pill is 50px of a 302px track, with a barely-visible fill, reads as four text labels that happen to have a box around one. iOS/Android segmented controls use equal flex widths and a raised thumb.
- **(d)**
  ```css
  .seg{ display:grid; grid-auto-flow:column; grid-auto-columns:1fr; gap:2px;
        padding:2px; background:var(--surface2); border:0; border-radius:10px; }
  .seg button{ min-height:36px; border-radius:8px; font-size:var(--fs-13); font-weight:500; color:var(--fg2); }
  .seg button[aria-pressed="true"]{
    background:var(--surface); color:var(--fg); font-weight:600;
    box-shadow:0 1px 2px rgba(0,0,0,.10), 0 1px 1px rgba(0,0,0,.06);
  }
  :root[data-theme="dark"] .seg button[aria-pressed="true"]{ background:var(--surface3); box-shadow:none; }
  ```
  Also fix the state bug: the active index differs between captures (D0b).

### D11 — The model card's subtitle line is empty
- **(a)** `-me` × 3.
- **(b)** M: `.mc-prov` ink band is **0.9px tall** at y≈152 in all three themes — the line renders as a dash or nothing, leaving a 36px icon + one line of text in a 69px card with a dead lower third.
- **(c)** An empty subtitle slot is an "unfinished" tell. The card's vertical rhythm (69px) only makes sense with two lines of text.
- **(d)** Either give it real content and lock the height, or collapse it:
  ```css
  .mc-prov{ font-size:var(--fs-13); color:var(--fg2); margin-top:2px; }
  .mc-prov:empty{ display:none; }
  .model-card{ padding:12px; }
  .model-current{ min-height:48px; }
  ```
  And have the JS write `未配置` rather than `—` when the provider is unknown.

### D12 — Danger button contrast and tint are inconsistent across themes
- **(a)** `-me` × 3.
- **(b)** M: dark danger fill `#241825` (a purple-tinted black, from `rgba(229,72,77,.12)` over `#0A1220`), border `#712B35`. Warm fill `#F8E1D8`, border `#F1A4A1`. Light fill `#F2E2E5`. Text: dark `#E5484D` on `#241825` = **4.27:1** (fails AA for 15px). Warm `#C33B2F` on `#F8E1D8` = 5.18 (pass). `[IN FLUX]` line 144 now sets `background:transparent`.
- **(c)** Dark-theme danger text failing AA while light passes means the red was picked against a light background and never re-tuned for dark.
- **(d)**
  ```css
  :root{ --danger:#F26A6E; }   /* dark */
  :root[data-theme="light"]{ --danger:#C4242A; }
  :root[data-theme="warm"]{ --danger:#B8332A; }
  ```
  (Verified: `#F26A6E` on `#131E30` = **5.62**; `#C4242A` on `#FFFFFF` = **5.78**; `#B8332A` on `#FFFDF8` = **5.83**.)

### D13 — Header has no bottom boundary and the title sits 44px down with no structure
- **(a)** All.
- **(b)** M: header occupies y 44 → 98; title ink 21.4 → 36.0. There is no border, no background, no shadow under the header — it floats on the same body gradient as the chat. The status pill (h 28) and the 17px title are vertically centred but the pill's **left edge is at x 279 while the title's right edge is ~x 49** — a 230px void between them.
- **(c)** Commercial apps give the top bar a surface (WeChat `#EDEDED`, ToDesk white + hairline) so scrolling content passes *under* a defined chrome. A transparent header makes the chat feel like it's bleeding into the notch.
- **(d)**
  ```css
  header{
    background: var(--bg);
    border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
    padding: calc(var(--safe-top) + 8px) 16px 8px;
    min-height: 52px;
  }
  header .ttl{ font-size:var(--fs-17); font-weight:600; letter-spacing:.2px; }
  #status{ height:26px; padding:0 10px; font-size:var(--fs-12); }
  ```
  Note: with `--safe-top:44`, `padding-top` must be `calc(44px + 8px)` = 52 → title baseline lands at ~68, inside the safe area. Currently `calc(--safe-top + 12px)` = 56, leaving the title too low.

### D14 — 44px safe-area is applied as padding but the notch region is still interactive-looking
- **(a)** All.
- **(b)** M: y 0 → 44 is pure background. C: `--safe-top:env(safe-area-inset-top,0px)` is injected by the harness; `header` pads by it (114). But `nav` uses `--safe-bottom` (127) while `main.chat-mode` uses `--safe-bottom + --nav-h` (322) and plain `main` uses the same (126) — three different expressions, and the compose bar sits **inside** `main.chat-mode`'s padding box, so on a keyboard-open state the composer will be pushed by `--nav-h` even though the nav is hidden.
- **(c)** Safe-area math that is duplicated in 3 places is guaranteed to drift — and it already has (D2: 86 vs 67px nav).
- **(d)** Single source of truth:
  ```css
  :root{ --nav-h:56px; --safe-top:env(safe-area-inset-top,0px); --safe-bottom:env(safe-area-inset-bottom,0px); }
  main{ padding-bottom: calc(var(--safe-bottom) + var(--nav-h)); }
  main.chat-mode{ padding-bottom: calc(var(--safe-bottom) + var(--nav-h)); }
  #tab-task{ padding-bottom: 0; }
  .task-compose{ margin-bottom: 0; }
  ```
  Then let the composer be the last flex child of `#tab-task` and let `#tab-task` be inside `main.chat-mode`'s *content* box.

### D15 — Compose bar and nav are 3px apart, with the composer's border competing with the nav hairline
- **(a)** dark-task.
- **(b)** M: compose bar y 656 → 710 (border `#25334C`), then 3px of bg, then nav border at 713, then nav. Two 1px lines 3px apart at different tones (`#25334C` vs `#19253A`).
- **(c)** Double hairlines with sub-4px separation are a classic "nothing was aligned" artifact.
- **(d)**
  ```css
  .task-compose{ margin: 8px 16px 8px; border-radius: 24px; border:1px solid var(--line); }
  #tab-task{ gap: 0; padding-bottom: 8px; }
  ```
  i.e. give the composer a real 8px bottom margin so it sits clearly *above* the nav shadow, not 3px from it.

### D16 — 26px of dead space between the last message and the composer
- **(a)** dark-task.
- **(b)** M: y 630 → 656 is empty. C: `.chat{padding:2px 0 10px}` (328) + `.chips{margin:2px 0 6px}` (327) + the inner flex wrapper (line 603).
- **(c)** A messenger should keep the newest message ~8–12px from the composer. A 26px hole makes the chat look like it ended early.
- **(d)** `.chat{ padding: 2px 0 8px; } .msg-row:last-child{ margin-bottom: 0; }`

### D17 — Avatar is 32px with a 12px radius, same radius as the bubble
- **(a)** task × 3.
- **(b)** M: avatar x 16 → 47.7 (32×32). C: `.avatar{border-radius:var(--r-sm)}` = 12px (332) while `.msg{border-radius:var(--r-md)}` = 16px (343). A 32px square with a 12px radius is **75% of the way to a circle** — it reads as a squircle, not a rounded square.
- **(c)** Mixed "squircle avatar + rounded bubble" is the signature of a hand-tuned UI. WeChat uses a sharp-cornered 40px square; Telegram uses a circle.
- **(d)** Pick one:
  ```css
  .avatar{ width:36px; height:36px; border-radius:50%; }        /* circle, matches WeChat/Telegram */
  .msg-row{ gap:10px; align-items:flex-start; }                  /* align to bubble top, not bottom */
  ```
  Note `align-items:flex-end` (329) currently drops the avatar to the bubble's bottom, which for a 3-line bubble looks detached.

### D18 — `.msg.agent` uses a monospace font for prose
- **(a)** task (in the 22:19 build; partially fixed at 22:24).
- **(b)** C (pre-22:24): `.msg.agent…{font-family:ui-monospace…; font-size:12.5px}`. M: agent text ink height 11.5–12.0 vs user text 14.6 — **agent replies rendered ~2.5px smaller than user messages**, in a different typeface.
- **(c)** Nothing says "developer tool" faster than monospace chat prose. It also made the agent's messages look subordinate to the user's.
- **(d)** Already changed to `font-family:inherit; font-size:var(--fs-body)` at line 347 in the current file — **keep that**, and verify no other `.msg.*` variant re-introduces monospace. Add: `.msg.rich .md code, .msg.rich .md pre{ font-family: ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.92em; }` so only code is mono.

### D19 — Card border + 8px inter-card gap produces a "stack of tiles" look
- **(a)** `-me` × 3.
- **(b)** M: cards are `#131E30` on `#0A1220` = **1.12:1** (dark), `#FFFFFF` on `#F4F7FB` = 1.07 (light), `#FFFDF8` on `#FBF6EC` = 1.06 (warm) — the *fill* is invisible; only the 1px border (`#25334C` = 1.48:1) defines them. Gaps between cards are 8px (y 631→639).
- **(c)** When a card's only definition is a hairline, it reads as a wireframe. 8px gaps between bordered cards is too tight — the borders start to look like a table grid.
- **(d)** Two valid options; pick one and commit:
  ```css
  /* Option A — borderless, tonal (WeChat style) */
  .card{ background:var(--surface); border:0; border-radius:12px; margin-bottom:8px; box-shadow:none; }
  :root[data-theme="dark"]{ --surface:#151F31; }   /* lift surface so it reads on #0A1220 */
  ```
  or
  ```css
  /* Option B — keep border, drop the fill, widen the gap */
  .card{ background:var(--surface); border:1px solid var(--line); border-radius:12px; margin-bottom:16px; }
  ```
  Dark `--surface` at `#151F31` gives **1.14:1** vs `#0A1220` — visible but still calm. Note: a tonal lift alone cannot exceed ~1.15:1 on a near-black bg without washing out; **pair it with the 8px gap and no border**, and rely on the gap for separation, not the fill.

### D20 — Icon weight inconsistency
- **(a)** All.
- **(b)** C: `svg.ic` defaults to `stroke-width:1.8` (96); `nav button svg.ic{stroke-width:1.7}` (131); `.speak-btn svg{stroke-width:1.8}` (360); `.ficon svg{stroke-width:1.7}` (172); `.empty svg{stroke-width:1.5}` (179); `#loupe .loupe-cross` uses `1.5` (509). Nav icons are 24px, header icons 16–17px inline, `.hdr-btn` 36px, `.speak-btn` 30px, `.pathcard .btn` 32px.
- **(c)** 1.5/1.7/1.8 at three different optical sizes means some icons look bold and others look hairline. Commercial apps use one stroke weight per optical size (Material: 2px @24, 1.5px @20).
- **(d)**
  ```css
  svg.ic{ width:20px; height:20px; stroke-width:1.75; }
  nav button svg.ic{ width:24px; height:24px; stroke-width:1.75; }   /* same ratio */
  .empty svg{ width:44px; height:44px; stroke-width:1.25; }          /* large icons need thinner strokes */
  .hdr-btn, .speak-btn, .pathcard .btn{ width:36px; height:36px; }   /* one icon-button size */
  ```

### D21 — 36px icon buttons below the 44px touch minimum
- **(a)** task (`.speak-btn` 30px), `-me` (`.hdr-btn` 36px), screen (`.screen-retry`, `#zoomToggle`).
- **(b)** M: `.speak-btn` is 30×30. C: `#sendTask{width:38px;height:38px}` (377) — `[IN FLUX]`, was 72×36 in the prior build. `.hdr-btn{width:36px;height:36px}` (316).
- **(c)** Sub-44px targets are a measurable usability failure, and they read as "small, cheap" controls.
- **(d)** Keep the *visual* size, expand the *hit* area:
  ```css
  .speak-btn, .hdr-btn, #sendTask{ position:relative; }
  .speak-btn::after, .hdr-btn::after, #sendTask::after{
    content:''; position:absolute; inset:-7px; /* 30+14=44, 36+8=44 */
  }
  ```

### D22 — Empty `.mc-prov`, empty states, and "0 条" with no affordance
- **(a)** `-me` × 3.
- **(b)** M: "已保存任务 / 0 条" row renders a count with nothing to act on; the "查看历史任务" button below it opens an empty sheet. There is no empty-state illustration, no "去发起第一个任务" CTA.
- **(c)** Empty states are where demos and products diverge. WeChat/QQ always pair a zero count with an action.
- **(d)** Reuse the existing `.empty` pattern (line 179) inside the history sheet:
  ```css
  .empty{ padding:48px 24px; text-align:center; color:var(--fg2); }
  .empty svg{ width:48px; height:48px; stroke:var(--line2); margin:0 auto 12px; }
  .empty .t{ font-size:var(--fs-15); color:var(--fg); font-weight:600; margin-bottom:4px; }
  .empty .s{ font-size:var(--fs-13); color:var(--muted); margin-bottom:16px; }
  ```

### D23 — The 8px spacing grid is broken in at least 7 places
- **(a)** All.
- **(b)** C: tokens `--s1..--s8` = 4/8/12/16/20/24/32/40 exist, but the file still ships `gap:10px` (115, 182, 535, 544), `gap:6px` (116, 323, 327, 381), `gap:5px` (328), `gap:7px` (203), `gap:9px` (239), `gap:11px` (538), `padding:10px 14px` (182), `padding:12px 14px` (535), `padding:15px 18px` (220), `margin:0 2px 8px` (166), `padding:2px 10px` (311), `padding:7px 15px` (305), `padding:4px 9px` (328), `padding:6px 11px` (421).
- **(c)** 5/6/7/9/10/11px are the values that make a layout feel "almost aligned". They exist because someone nudged until it looked OK at one font size.
- **(d)** Snap everything to 4/8/12/16/20/24:
  ```css
  header .ttl{ gap:8px; }          /* was 10 */
  #status{ gap:8px; }              /* was 6 */
  #basketBar{ gap:12px; padding:12px 16px; }   /* was 10 / 10 14 */
  .model-current{ gap:12px; }      /* was 11 */
  .model-card{ padding:12px 16px; }/* was 12 14 */
  .chips{ gap:8px; margin:0 0 8px; }           /* was 6 / 2 0 6 */
  .chip{ padding:4px 12px; gap:4px; }          /* was 4 9 / 5 */
  .filecard-acts .btn{ padding:8px 12px; }     /* was 6 11 */
  ```

### D24 — `.hdr-btn` 36px vs `.pathcard .btn` 32px vs `.speak-btn` 30px: three icon-button sizes
- **(a)** All.
- **(b)** C: `.hdr-btn{36}`, `.pathcard .btn{min-width:32;min-height:32}`, `.speak-btn{30}`, `#sendTask{38}`.
- **(c)** Four different icon-button sizes on one app. In a screenshot audit this is the thing that makes a layout look "shaky".
- **(d)** One token: `--icon-btn:36px`; use for `.hdr-btn`, `.speak-btn`, `.pathcard .btn`, `#sendTask`. Reserve 44px for primary controls.

### D25 — Card 2 (外观) is 81px tall for a 40px control
- **(a)** `-me` × 3.
- **(b)** M: card y 218 → 300 (81 tall), containing `.seg` y 234 → 284 (50 tall incl. 3px padding). That is `16 top + 50 + 15 bottom` — the bottom padding is 15, the top is 16, and the card border adds 1px each side. C: `.card{padding:var(--s4)}` = 16.
- **(c)** 81 = 1+16+50+14+1. The 14 vs 16 is because `.seg` has `min-height:38px` buttons + 3px padding *2 + 1px border*2 = 46, not 50. Sub-pixel drift.
- **(d)** Give `.seg` an explicit height so the card is deterministic:
  ```css
  .seg{ height:40px; padding:2px; }
  .seg button{ height:36px; }
  .card{ padding:16px; }
  ```
  → card = 1+16+40+16+1 = **74px**, consistent.

---

## 3. Top 10 highest-impact fixes, in priority order

| # | Fix | Exact CSS | Selector(s) |
|---|---|---|---|
| 1 | Give the tab bar a real surface + elevation | `background:var(--nav-bg); border-top:1px solid var(--line); box-shadow:0 -1px 0 var(--line),0 -6px 18px rgba(0,0,0,.10); z-index:30;` with `--nav-bg:#141F33` (dark) / `#FFFFFF` (light) / `#F6EEE0` (warm) | `nav`, `:root`, `:root[data-theme=…]` |
| 2 | Pin nav height so it never jumps (86 vs 67px) | `:root{--nav-h:56px}` `nav{height:calc(var(--nav-h) + var(--safe-bottom)); box-sizing:content-box; padding:0 8px}` `nav button{min-height:var(--nav-h)}` `main{padding-bottom:calc(var(--safe-bottom) + var(--nav-h))}` | `:root`, `nav`, `nav button`, `main`, `main.chat-mode` |
| 3 | Make `#app` a positioning context (fixes nav/toast/sheet anchoring) | `position:relative` | `#app` |
| 4 | Fix bubble proportions on 366px | `.msg{max-width:min(78%,300px); min-width:64px; padding:10px 12px}` `.msg-row.theirs>.msg{max-width:calc(100% - 56px)}` `.msg-row.mine>.msg{max-width:calc(100% - 40px)}` | `.msg`, `.msg-row.theirs > .msg`, `.msg-row.mine > .msg` |
| 5 | Enforce one type scale | `--fs-11/12/13/15/17/22`; replace all 11.5/12.5/13.5/14/14.5/16.5/19px declarations; `.infoRow .v{font-size:var(--fs-15);color:var(--fg)}` | `:root`, `.infoRow`, `.mc-name`, `.mc-prov`, `.sect-label`, `nav button` |
| 6 | Section-label rhythm + contrast | `font-size:var(--fs-12); font-weight:600; color:var(--fg2); margin:24px 4px 8px;` `.sect-label:first-child{margin-top:8px}` `.card{margin-bottom:0}` | `.sect-label`, `.card` |
| 7 | Rebuild `.seg` as a real segmented control | `display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:2px;background:var(--surface2);border:0;border-radius:10px` + active thumb `background:var(--surface);box-shadow:0 1px 2px rgba(0,0,0,.10)` | `.seg`, `.seg button`, `.seg button[aria-pressed=true]` |
| 8 | Three-tier button hierarchy | `.btn{background:var(--surface2);border:1px solid var(--line)}` `.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}` `.btn.danger{background:rgba(229,72,77,.10);border:1px solid rgba(229,72,77,.45);color:var(--danger)}` | `.btn`, `.btn.primary`, `.btn.danger` |
| 9 | Header gets a surface + correct safe-area math | `background:var(--bg); border-bottom:1px solid color-mix(in srgb,var(--line) 60%,transparent); padding:calc(var(--safe-top) + 8px) 16px 8px; min-height:52px` | `header` |
| 10 | Unify icon buttons to 36px + 1.75 stroke | `svg.ic{stroke-width:1.75}` `.hdr-btn,.speak-btn,.pathcard .btn,#sendTask{width:36px;height:36px}` + `::after{inset:-4px}` hit expansion to 44px | `svg.ic`, `.hdr-btn`, `.speak-btn`, `.pathcard .btn`, `#sendTask` |

---

## 4. Theme evaluation

### Measured contrast matrix (WCAG 2.x)

| Pair | dark | light | warm |
|---|---|---|---|
| `--fg` on `--bg` | **16.49** | **16.27** | **14.62** |
| `--fg2` on `--surface` | 9.63 | 9.01 | 8.35 |
| `--muted` on `--surface` | **4.88** | **3.72 ✗** | **4.07 ✗** |
| `--muted` on `--surface2` | **4.35 ✗** | **3.31 ✗** | **3.59 ✗** |
| `--accent` on `--surface` | **5.80** | **4.14 ✗** | **3.49 ✗** |
| `--accent` on `--bg` | 6.51 | 3.85 ✗ | 3.29 ✗ |
| `#fff` on `--accent` (button text) | **2.88 ✗** | **4.14 ✗** | **3.55 ✗** |
| `--danger` on `--surface` | **4.27 ✗** | 5.25 | 5.18 |
| `--surface` vs `--bg` (card legibility) | **1.12** | **1.07** | **1.06** |
| `--line` vs `--bg` (border legibility) | **1.48** | **1.19** | **1.26** |

Legend: **✗** = fails AA for body text (4.5) or UI components (3.0).

### Verdict per theme

- **Dark — reads most "commercial" of the three.** It is the only theme where `--muted` (4.88) and `--accent` (5.80) clear AA on surface. The near-black `#0A1220` with a blue-tinted surface is close to Telegram/Parsec territory. **Its weaknesses are:** white-on-accent is only **2.88:1** (the send button and user bubbles are literally unreadable by AA standards), `--danger` fails at 4.27, and cards are 1.12:1 so they exist only as outlines. Fix the filled-button pair: either `background:#5AA5FF; color:#0A1220` (**7.37:1**) or `background:#2F6FD0; color:#fff` (**4.88:1** — passes AA). Do **not** keep `#4E9AF7` with white text.
- **Light — the weakest.** Everything is a hairline: cards 1.07, borders 1.19, `--surface2` buttons 1.05 vs bg. `--muted` fails at 3.72, `--accent` fails at 4.14, `#fff` on `--accent` fails at 4.14. The result is a **washed-out, wireframe-looking page** with no depth — which is exactly the "demo" impression. It also inherits warm hexes in the capture (D0), so it may be worse than the CSS suggests.
- **Warm — tasteful palette, underpowered contrast.** The concept is sound: `#FBF6EC` paper, `#FFFDF8` card, brown-tinted shadows. But **`#C2762A` on `#FBF6EC` = 3.29** and on `#FFFDF8` = **3.49** — it fails AA for any text at 13–15px, and it's used for nav labels, chips, and the active segment. `#fff` on `#C2762A` = **3.55** — white-on-amber buttons fail. `--muted #8C7A63` = 3.84/4.07, also failing. Warm is the most *distinctive* theme but the least legible.

### Recommended warm-palette adjustments (all verified)

```css
:root[data-theme="warm"]{
  --accent:        #A85E1C;   /* on bg 4.55 ✓ · on surface 4.82 ✓ · white-on-it 4.90 ✓ */
  --accent-strong: #8F5316;   /* hover/pressed; on bg 5.71 */
  --muted:         #7A6A55;   /* on bg 4.85 ✓ · on surface 5.14 ✓ · on surface2 4.53 ✓ */
  --line:          #E0D2BA;   /* slightly darker so 1px borders actually read */
  --line2:         #D2BE9F;
  --surface:       #FFFDF8;
  --surface2:      #F6EEE0;
  --ok:            #277A4B;   /* was #2F8A57 = 4.22 ✗ → now 5.20 ✓ */
  --warn:          #9A5A05;   /* was #B26A06 = 4.17 ✗ → now 5.38 ✓ */
  --danger:        #B8332A;   /* 5.83 ✓ */
}
```

Caveat: `#A85E1C` is a **darker, browner** amber than `#C2762A`. If you want to keep the brighter brand feel, split the token:

```css
--accent-brand:#C2762A;   /* decorative: gradients, logo, 24px+ display text only */
--accent:#A85E1C;         /* functional: text, nav labels, 13–15px, filled buttons */
```

Same split is needed in dark and light. Dark: `--accent-brand:#4E9AF7` (decorative) / filled buttons `#2F6FD0` + `#fff` (**4.88 ✓**) or `#5AA5FF` + `#0A1220` (**7.37 ✓**). Light: `--accent-brand:#2C7BE5` (decorative) / `--accent:#1D5FC0` (**6.09** on white, and **6.09** white-on-it ✓).

**Note on light/warm tonal steps:** `#F6EEE0` vs `#FBF6EC` = **1.07** and `#FFFFFF` vs `#F4F7FB` = **1.07**. A tonal nav surface is therefore *not* achievable on the light themes — separation there **must** come from the border + shadow, not from fill. Only the dark theme can carry a tonal step (`#141F33` vs `#0A1220` = **1.14**), and even that is marginal; treat elevation as the primary separator in all three.

---

## 5. Direct answers

**Is there a consistent 8px spacing grid?**
No. Tokens exist (`--s1..--s8`) but the stylesheet still ships 5, 6, 7, 9, 10, 11, 14, 15, 18px in gaps/paddings. Concretely: `gap:10px` ×4, `gap:6px` ×4, `gap:5px`, `gap:7px`, `gap:9px`, `gap:11px`, `padding:10px 14px`, `padding:12px 14px`, `padding:15px 18px`, `padding:4px 9px`, `padding:7px 15px`, `padding:6px 11px`. **It breaks in the header (10px gap), the settings cards (11px icon gap, 12/14px padding), the chips (6px gap, 4/9px padding), the buttons (6/11px), and the nav padding.** The 46px section-label bands and the 8px inter-card gaps are the visible symptom.

**Is there a clear type scale, or ad-hoc font sizes?**
Ad-hoc, despite a declared scale. ~82 `font-size` declarations still use 11.5/12.5/13.5/14/14.5/16/16.5/19/22/24px. Measured ink heights on the settings page produce **six** distinct sizes where the design intended five, and the inversion `.infoRow .k` (15px label) vs `.infoRow .v` (13px value) is a real hierarchy error. `.sect-label` at 11px is smaller than every other text on the page.

**Do primary/secondary/tertiary button hierarchies read correctly at a glance?**
No. On "我的" the two stacked full-width buttons are both neutral-filled and differ only by border tint; in the light capture they are **pixel-identical**. `[IN FLUX]` `.btn.danger` has since become transparent, which removes even that difference. There is no `.btn.primary` on the settings page at all, so nothing anchors the eye. On the chat page the send button `[IN FLUX]` collapsed from a 72×36 labelled button to a 38×38 circle, so the app now has **no labelled primary action anywhere**.

**Does the bottom tab bar look like a commercial app's tab bar, or like a row of buttons?**
It looks like **floating text**, not a tab bar. Measured: the nav strip's background is identical to the page background in all three themes, there is no elevation, no active-tab indicator (no pill, no top bar, no filled icon — only a colour change `#7A8CA6 → #4E9AF7`), and the labels sit in an 86px (dark-task) or 67px band with the gesture-bar reserve inside it. WeChat/QQ/ToDesk all use a surface + hairline + shadow + a filled or tinted active icon. This is the single biggest "not a commercial app" signal.

**Is the chat area using the tall 366×800 viewport well?**
No — it's the opposite problem. On a *tall* viewport you have vertical room to spare, but the layout wastes horizontal space and squanders vertical space:
- Horizontal: agent bubbles are **86–94px** (24% of width) and user bubbles **149–156px** (42%). Combined with a 32px avatar + 8px gap, roughly **200px of the 366px row is empty** on agent messages. Text wraps every 4–6 characters.
- Vertical: 26px of dead space above the composer (y 630→656), then a 54px composer, then a 3px sliver, then an 86px nav — i.e. **~170px of the bottom 800px is chrome or empty**.
- The chat *viewport* is only y 130 → 656 = **526px**, so ~34% of the screen is header/chips/composer/nav/void.
Fix D3 + D16 + D2 together; that alone recovers ~40px of message area and doubles effective bubble width.

**Anything that looks broken specifically on a tall narrow OLED with rounded corners, gesture bar and punch-hole notch?**
Yes, four things:
1. **Gesture bar collision risk:** `nav{padding:var(--s1) var(--s2) calc(var(--safe-bottom) + var(--s1))}` gives only 4px above the 26px safe area. On a 120Hz OLED the gesture pill sits right under the labels. Use `padding-bottom: calc(var(--safe-bottom) + 8px)` and raise `nav` height accordingly.
2. **Nav height instability across captures (86 vs 67px)** — on a device with a gesture bar this means the gesture region occasionally overlaps the nav's own padding.
3. **Rounded screen corners:** the nav's left/right 8px padding means the outermost tab labels start at x≈41 — safe. But the **compose bar spans x 16 → 350**, and `#basketBar`/`#toast` use `left/right:12px`, so nothing clips on the 366px-wide rounded display. **No clipping found.** Good.
4. **Punch-hole notch:** `header{padding-top: calc(var(--safe-top) + 12px)}` = 56px, placing the 17px title's ink at y 21.4 → 36.0. The notch reserve is 44px, so the title sits **inside** the notch band rather than below it. On a real nova 16 the title's cap-height starts ~8px under the camera cutout. Increase to `calc(var(--safe-top) + 8px)` on the *padding* but ensure `min-height:52px` pushes ink below 44 — currently it does not; the measured title ink at y 21.4 is **above the 44px safe line**. That is a genuine notch collision.
5. **`backdrop-filter:blur(18px)` on the nav** over a near-uniform background produces banding on OLED; since the nav background is invisible anyway, the blur is pure GPU cost with no visual payoff.

---

## 6. What I could not verify

- Anti-aliasing, icon glyph quality, image rendering, gradient banding, shadow softness — no vision.
- Whether the D0 theme leak is in the app or the capture harness — needs a DOM check (`document.documentElement.dataset.theme` per capture).
- The `[IN FLUX]` items changed at 22:24:48 after my pixel measurements; re-measure after the next capture.
- `.mc-prov` blank line: I measured ink height 0.9px, which means *no visible glyphs*; the value may be `—` rendered off-baseline or genuinely empty. Confirm in the DOM.

*Measurement tooling note: I wrote a dependency-free PNG decoder + band/row/ink analysers under `tools/_audit_*.js`; the parent agent deleted them mid-run at 22:22, so they are not on disk. The numbers above are transcribed from their output.*
