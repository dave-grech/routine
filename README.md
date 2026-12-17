# Our day

A private web app for two parents: a live day plan for a toddler (naps, meals, play, bedtime) that re-plans as you log what actually happened, plus a sleep diary of nights. Each parent signs in on their own phone with their own link; both see the same log.

- `index.html`, `app.js`: the page (vanilla JS, no build). `engine.js`: the day-plan rules, pure functions.
- `sw.js`: keeps the app opening with no connection; changes queue on the phone and send later.
- `worker/`: Cloudflare Worker + one Durable Object (SQLite) holding the shared log. Each parent has their own key; only its hash is stored.

The plan's numbers are rules of thumb from common schedules for a child about 12 months old, not medical targets. Every one can be changed in Settings.

## Tests

```bash
TZ=Europe/Malta node test/engine.test.cjs
```

```bash
cd worker && npm test
```

## Logins

`ADMIN_KEY` is a Worker secret, also kept in the gitignored `worker/.secrets.local`. To make a login link for a parent and copy it:

```bash
cd worker && npm run invite --silent -- <worker url> <name> | pbcopy
```

`npm run invite -- <worker url> --list` lists the logins, and `npm run invite -- <worker url> --revoke <id>` turns one off. The link holds that parent's key, so send it only to them. On iPhone, open it in Safari and use Share, Add to Home Screen; the link stays in the address so the Home Screen app signs in too.

## Releasing

`scripts/stamp.mjs` writes content hashes into the `?v=` query strings in `index.html`, so phones pick up the new version. Run it before pushing:

```bash
node scripts/stamp.mjs
```
