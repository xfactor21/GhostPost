# PWA Verification — GhostPost (round 4 base `2c1668a5`)

Date: Dec 2, 2026 (work done Dec 1–2). Work copy: `~/workspace/ghostpost-audit/repo-pwa/`.
**Do NOT push, do NOT deploy from here** — this lands as the next build after round 5,
which owns the push/deploy lane. The round-5 clone (`repo/`) was not touched.

## What was built

- `public/manifest.webmanifest` — name/short_name "GhostPost", `display: "fullscreen"`
  (+ `display_override` fullscreen → standalone → browser), `start_url`/`scope` `/`,
  `theme_color`/`background_color` `#100b18`, categories, honest description.
  Icons are SVG only (see below).
- `public/sw.js` — versioned caches; cache-first `/_next/static`, network-first
  for ALL API/auth/sync (never stale Buffer data), network-first navigations with
  cached-shell fallback. `skipWaiting` + claim; old caches cleared on activate.
- `app/layout.tsx` — manifest link, `appleWebApp` (capable/title/status-bar-style),
  `apple-mobile-web-app-capable` via `metadata.other` (Next 16 does not emit it
  from `appleWebApp`), `viewportFit: "cover"`, `themeColor: "#100b18"`.
- `src/main.ts` — service-worker registration (production only, reload-once on
  update), `beforeinstallprompt` held for the real Settings Install button, iOS
  Share → Add to Home Screen instructions when no prompt exists, in-app back
  button + history layers for dialogs/guide (system back closes the top layer
  first, then walks views → home, exits only at home with nothing open),
  theme-color meta synced live with the theme (created if missing).
- `src/styles.css` — back button + safe-area insets so the fullscreen app never
  traps the user without navigation.
- `next.config.ts` — no-cache header for `/sw.js`.
- `public/icon.svg`, `public/icon-maskable.svg` — generated from the mascot art
  (flat-front webp, D with white X's, white body, pink outline).
- `public/icon-192.png`, `public/icon-512.png`, `public/icon-180.png` — rendered
  from the SVG. Present in this work copy but **not referenced anywhere**
  (see "The one remaining gap").

## Verification (all run in this work copy)

- Typecheck: `tsc --noEmit` — PASS.
- Production build: `next build` — PASS, 6/6 pages.
- Full test suite: **77 tests, 76 pass, 0 fail, 1 skip**. The skip is the
  pre-existing live-Postgres test ("real Postgres: add collisions…"), unchanged.
  UI suite is 34 tests: 7 new PWA tests added on the round-4 base (27) — 4
  back-button (walks home, closes the prepare dialog first, system back
  closes the guide first, in-app back closes the guide), 2 install (real
  prompt offered, honest without a prompt), 1 theme-color meta.
- Playwright + headless Chromium against the production build
  (`next start`, mobile emulation): **41/41 checks passed** — manifest fetches
  and parses with every required field; all icons resolve (SVG + PNGs); service
  worker registers, activates and controls the page; offline reload renders
  the app shell; installability criteria met (manifest + SW + secure context);
  Settings install panel is honest without a prompt (no fake button); in-app
  back appears off home and walks home; system back closes the guide first and
  stays on the view; a second system back leaves the view; in-app back closes
  the guide; viewport-fit=cover + theme-color present.
- One 500 in the sandbox server log is the `neon-auth` get-session proxy
  error (no Neon env in the sandbox); the shell renders regardless. It is a
  sandbox-environment artifact, not a PWA issue.

## Bugs found and fixed during verification

- Layer history used one boolean to swallow programmatic back-steps; several
  queued closes meant only the first popstate was swallowed and the rest were
  misread as real back presses, closing whatever layer was open. Now a counter
  (`programmaticBacks`), one swallow per queued step.
- `syncThemeColor()` only updated the theme-color meta if present; it now
  creates it if missing.
- The history stub in `tests/ui.test.mjs` now models a real browser (assigning
  `location.hash` records a view entry; `back()` steps without recording),
  and history-sensitive tests drain pending back-steps first (`settle()`).

## Installability verdict

**Installable on Chromium/Android**: manifest + service worker + icons + HTTPS
(or localhost) + start_url all verified live. **iOS: installable via
Add to Home Screen with the manifest's fullscreen display, but the home-screen
icon will be a page screenshot, not the ghost** — see the gap below.

## The one remaining gap — iOS home-screen PNG

`public/icon-180.png` (apple-touch-icon) exists in this work copy but is NOT
linked in the layout and NOT referenced in the manifest, deliberately: **no
route from this sandbox can push a binary PNG to the repo**.

- Snapshot push (`push_files`): UTF-8 files only — "without … binary contents";
  non-UTF-8 content rejects the whole snapshot
  (`/opt/hatch/connectors/github/references/snapshot-push.md`).
- `create_or_update_file` (live tool catalog, checked Dec 2): `content` is
  "exactly as it should appear once written. Do not base64-encode it" — a
  PNG's raw bytes cannot ride a JSON string field.

**To close the gap**: commit `public/icon-180.png`, `public/icon-192.png`
and `public/icon-512.png` from a machine with git access (or upload them via
the GitHub web UI), then link the apple-touch-icon in `app/layout.tsx` and
add the PNGs to the manifest icons. Until then, do not link them — a link to
a file that never lands on the server would be a broken icon.

## What could NOT be verified from the sandbox

- A real on-device install prompt / Add to Home Screen flow on Chris's phone.
- Real iOS home-screen standalone launch behaviour.
- Install on the production domain (ghostpost.planet-x.co) — verified on
  localhost only; the manifest/SW are domain-relative so they carry over.

## To ship (after round 5)

1. Round 5 lands and deploys first (it owns the push/deploy lane).
2. Rebase this work onto the new main; re-run typecheck + tests + build.
3. Close the PNG gap above (git-capable machine or GitHub web upload), then
   link the apple-touch-icon + manifest PNG icons.
4. Push + deploy (owner-authorized), then verify on a real phone: install
   prompt, fullscreen launch, back button, offline shell.

## Merged onto round 5 and shipped (Dec 2)

- Merge: three-way against the round-4 base (`2c1668a5`) into the round-5
  clone (main @ `2988f51b`). `app/layout.tsx` + `next.config.ts` applied
  cleanly (untouched since round 3). `src/styles.css` + `tests/ui.test.mjs`
  merged with zero conflicts. `src/main.ts` had 3 conflicts, all resolved
  keeping BOTH sides: (1) state declarations — round 5's `guideHintVisible`
  plus the PWA install/layer state; (2) render — PWA's in-app back button
  plus round 5's `${guideHintPanel()}`; (3) hashchange — round 5's removal
  of the `showCoach()` auto-open (guide rule wins) plus the PWA layer
  bookkeeping. The three PNGs were NOT copied (no route can push binary);
  the manifest ships SVG icons only.
- One real bug found by the merge probe and FIXED in this build: a system
  back-step to a hash-less URL (the entry before the first in-app view)
  left the view stuck on the previous page with a stale back button —
  the hashchange handler ignored an empty hash while boot defaulted it to
  "today". The handler now treats an empty hash as "today", with a
  regression test ("system back to a hash-less URL returns to the home
  view"). Pre-existing in the round-4 base, not introduced by the PWA.
- Merged verification: typecheck PASS; production build PASS (6/6 pages);
  full suite **81 tests, 80 pass, 0 fail, 1 pre-existing live-Postgres
  skip** (70 round-4 base + 7 PWA + 3 round-5 + 1 hashchange regression);
  Playwright probe **26/26 checks PASS** (manifest, SVG icons, SW
  register/activate/control, offline shell, installability, guide rule,
  in-app + system back, theme-color sync, no page errors); hex audit 0
  outside variable definitions; contrast dark text 16.62 / muted 6.29 /
  pink 7.16, light text 14.61 / muted 5.34 / pink 5.09 — all ≥ 4.5:1.
- The iOS home-screen PNG gap is unchanged: link the PNGs only after they
  land on the repo from a git-capable machine or the GitHub web UI.
