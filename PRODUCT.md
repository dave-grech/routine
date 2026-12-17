# Product

register: product

## Users
Two parents of one daughter, about 12 months old in December 2026. Each has their own phone, with the app added to the Home Screen. They log in two very different situations: holding her with one arm in a bright kitchen during the day, and half asleep in a dark room at 3am. Both of them log, and each needs to see what the other did.

## Product purpose
1. Get her onto a steady day routine (naps, play, meals) and a bedtime that leads to better nights. She currently wakes about every 2 hours.
2. Later, wean her off the breast in gentle steps (that part comes in version 2).

The app keeps a live plan for the day that re-plans as they log what actually happened, plus a sleep diary of nights: wakings, what helped, and how she fell asleep. It's a personal tool, not a product for strangers.

## Tone
Calm and plain. A good friend who knows the research and never lectures. Suggested times are windows, not deadlines. Never red, never a failure state. The parents measure progress against her own first week, never against other babies. Copy is short enough to read at 3am.

## Strategic principles
- Rules of thumb are labelled as rules of thumb, and every one can be edited.
- Clock limits beat wake windows: bedtime stays inside a window.
- How she falls asleep matters more than nap timing, so every sleep asks for it in one tap.
- Logging is one tap now, with details filled in later.
- Night mode is automatic while she's down for the night: dim, amber, big buttons.

## Anti-references
Pastel baby-app cuteness, gamified streaks, red overdue badges, countdown timers, subscription upsells, and dense medical dashboards.

## Stack
`index.html` + `app.js` + `engine.js` on personal GitHub Pages; `worker/` is a Cloudflare Worker with a Durable Object (SQLite) for the shared log. Personal accounts only, never Lizard tooling.
