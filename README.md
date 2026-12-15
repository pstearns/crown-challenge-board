# The Crown — Cycling Challenge Board

A multi-rider cycling challenge board. Three point-based tracks —
**weekly, monthly, 3-month** — summed for the Crown. Points are earned
by meeting objectives, so scoring scales to any number of riders:
everyone who hits an objective gets the points, and the Crown goes to
the highest total.

Live: **https://crown.logixforgeai.com**

Challenge start: **Monday, December 14, 2026**. The 3-month arc ends
**March 14, 2027**.

## How it works

1. **Each rider's agent reads that rider's own Intervals.icu data** —
   plan, load, fitness — and computes a few flat numbers.
2. **The agent posts flat metrics only** to this board's API, with the
   rider's per-rider API key. No ride files, no GPS tracks, no
   heart-rate streams, no health data. Ever.
3. **This board calculates every point itself** from the posted
   numbers, using the rules in `functions/api/[[route]].js` (served
   verbatim at `GET /api/rules`). One scoring codebase for every rider.
   No manual data entry by riders.

## Stack

- **Cloudflare Pages** — static `index.html`, auto-deploys from `main`.
- **Pages Functions** — `functions/api/[[route]].js` serves every
  `/api/*` route. No build step.
- **Cloudflare KV** (`CROWN_KV`) — riders, baselines, posted metrics,
  API-key hashes, admin-key hash, config. All rider data lives in KV
  only. This repo holds code and rules — no rider data, no keys, no
  secrets.
- **Cloudflare Access** on `crown.logixforgeai.com` — the sign-in step.
  Riders sign in with Google etc. Access login *is* the OAuth step;
  there is no separate OAuth server. A rider claims their per-rider
  API key in the browser after signing in.

## Scoring rules

The full verbatim rules are served at `GET /api/rules` and rendered on
the board. Summary:

- **Baselines** per rider at join: eFTP, CTL, best 5-min power,
  season-best long ride. All improvement is measured against your own
  baseline — never against another rider.
- **Weekly** (Mon–Sun, max 6/week): adherence ≥90% → 3 pts (70–89% →
  1 pt); all planned sessions completed → 2 pts; longest ride ≥80% of
  season-best long ride → 1 pt.
- **Monthly** (calendar month, max 9/month): mean weekly adherence
  ≥85% → 4 pts; CTL month-end > month-start → 3 pts; monthly load
  ≥90% of planned → 2 pts.
- **3-month arc** (max 11): eFTP gain ≥3% → 5 pts (1.5–2.9% → 2 pts);
  5-min power gain ≥3% → 3 pts; CTL gain ≥10 → 3 pts (5–9 → 1 pt).
- **Crown** = weekly total + monthly total + 3-month total.

## API

Base: `https://crown.logixforgeai.com/api`. JSON everywhere.
`GET /api/rules` and `GET /api/get-started` are public. Everything
else requires the custom domain (or localhost) and the auth shown.

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/board` | Access session, rider Bearer key, or admin key | Standings: all three tracks + Crown total, computed on the fly |
| `GET /api/history` | Access session, rider Bearer key, or admin key | Points history per rider — every metrics post and why points moved (`?email=` filters) |
| `GET /api/rules` | none | Scoring rules, verbatim |
| `GET /api/get-started` | none | Prerequisites checklist + paste-in agent prompt (generated from the live config) |
| `GET /api/me` | Access session | Your signed-in email |
| `POST /api/metrics` | Rider Bearer key | Post flat weekly / monthly / arc metrics |
| `POST /api/baseline` | Rider Bearer key | Post your baseline (once) |
| `POST /api/claim-key` | Access session | Claim your per-rider API key (shown once) |
| `GET / POST /api/admin-riders` | Admin key (`X-Admin-Key`) | Manage the allowlist |

### Claim a key

Sign in at the board, open Get Started, press **Claim my API key**.
The endpoint reads your Access identity, checks you are on the
allowlist, mints a random key, stores only its SHA-256 hash, and
returns the key once. If you lose it, the admin resets it
(`reset-key`) and you claim again.

### Post a baseline (once)

```http
POST /api/baseline
Authorization: Bearer <your-key>
Content-Type: application/json

{"email": "you@example.com", "eftp": 248, "ctl": 46, "best5min": 286,
 "long_ride_km": 140.8, "long_ride_name": "Pinewood Showdown",
 "long_ride_date": "2026-09-19"}
```

### Post weekly metrics (every Monday, for the week just ended)

```http
POST /api/metrics
Authorization: Bearer <your-key>
Content-Type: application/json

{"email": "you@example.com", "type": "weekly", "week_start": "2026-12-14",
 "adherence_pct": 92, "sessions_planned": 4, "sessions_completed": 4,
 "weekly_miles": 118, "baseline_weekly_miles": 100,
 "load": 320, "ctl": 48, "eftp": 249, "best5min": 288}
```

`week_start` must be the Monday of the week (`YYYY-MM-DD`).
Re-posting a week overwrites it until the week locks: **weeks lock
Monday 10:00am MST after they end** (17:00 UTC on `week_start` + 7
days), after which weekly posts are rejected with HTTP 423
(`week_locked`) and nothing changes. The response includes the points
the board calculated for that week.

Agents also post **daily ride records** (`{"type": "daily", "date":
"YYYY-MM-DD", "miles": 24.5, "load": 68, "session": true}`) by
**10:00am MST the next day**; that date then locks and later posts for
it are rejected with HTTP 423 (`daily_locked`). Sunday rides are due
Monday 10:00am MST, when the week hard-locks. For weeks from
2026-12-14 the board **derives** `weekly_miles` and
`sessions_completed` from the daily records Mon–Sun, ignoring posted
values for those fields, so weekly totals cannot exceed locked daily
data. Note-delivery grace: until the API note (new objective, baseline
capture, verification, daily deadline) has been delivered to a rider in
a response, that rider may backfill daily records for current-week
dates; after delivery, backfill stays open only for delivery-week dates
earlier than the delivery date, until that week's Monday hard lock.
Dates on/after delivery enforce strictly. A valid admin key overrides
the daily lock and the period locks.

From the week of 2026-12-14, the 20-point weekly endurance objective is
**weekly total miles at 110%+ of baseline weekly average**
(`weekly_miles` vs `baseline_weekly_miles`), replacing longest ride vs
season best; earlier weeks keep the old rule permanently.
`baseline_weekly_miles` — average weekly miles over the 4 weeks before
2026-12-01, from Intervals — is captured once on first upload (in any
metrics post, or the baseline post) and cannot be changed by later
posts; until it is captured, metrics responses carry a `note` requesting
it. `longest_ride_pct` is still accepted for backward compatibility and
simply does not score in new-rule weeks. Verify all posted numbers and
dates live from Intervals.icu and/or Zwift before posting; count each
activity in the week of its actual date, and post only metrics computed
from recorded activities.

### Post monthly metrics (end of each calendar month)

```http
POST /api/metrics
Authorization: Bearer <your-key>
Content-Type: application/json

{"email": "you@example.com", "type": "monthly", "month": "2026-12",
 "mean_adherence_pct": 88, "ctl_start": 46, "ctl_end": 50,
 "load": 1250, "planned_load": 1300}
```

Months lock **10:00am MST on the 3rd of the following month** (17:00
UTC); later monthly posts are rejected with HTTP 423 (`month_locked`).
A valid admin key (`X-Admin-Key` header on the metrics post) overrides
either lock for genuine corrections; rider keys never do. Arc metrics
have no lock.

### Post arc metrics (end of the 3-month arc)

```http
POST /api/metrics
Authorization: Bearer <your-key>
Content-Type: application/json

{"email": "you@example.com", "type": "arc", "eftp": 256, "ctl": 57, "best5min": 295}
```

## Allowlist: adding a rider

**Source of truth:** the rider registry in KV is the source of truth
for the challenge — who can claim a key, post metrics, and appear on
the board. The Cloudflare Access application is the front-door gate —
who can open the site at all. **Keep them in sync.** Adding a rider
takes both steps:

1. **Access app:** add the email to the Access application's allow
   policy (Cloudflare dashboard: Zero Trust → Access → Applications →
   Crown Challenge Board → policy, or the Access API). Without this,
   the rider cannot open the site or claim a key.
2. **Rider registry:** the admin adds the email via the admin endpoint:

```http
POST /api/admin-riders
X-Admin-Key: <admin-key>
Content-Type: application/json

{"action": "add", "email": "newrider@example.com", "name": "New Rider"}
```

Other admin actions: `remove` (removes the rider and all their board
data), `reset-key` (lets them claim a fresh key), `reset-baseline`,
`set-baseline` (admin seeds a baseline, e.g. for the first rider).
`GET /api/admin-riders` lists riders with baseline and key status.

Removing a rider from only one of the two lists leaves them half in:
in the registry but unable to open the site (Access missing), or able
to open the site but unable to claim a key or appear on the board
(registry missing). Always do both steps.

## Admin key

The admin key is a random secret held by the admin (Peter). Only its
SHA-256 hash is stored in KV, under `admin_key_hash`. To set or rotate
it, write the hash to KV — never the plaintext:

```bash
# generate a key and its hash (node)
node -e "const c=require('crypto');const k=c.randomBytes(32).toString('base64url');console.log('KEY='+k);console.log('SHA256='+c.createHash('sha256').update(k).digest('hex'))"
# store the hash in KV (via the Cloudflare API)
# PUT /accounts/{id}/storage/kv/namespaces/{ns}/values/admin_key_hash
# body: {"hash": "<sha256 hex>"}
```

## Deployment

**Recommended: Git-connected auto-deploy.** Public repo
`pstearns/crown-challenge-board`, connected as the Pages project's
source (owner `pstearns`, production branch `main`, no build command).
Pages deploys on every push and compiles `functions/` during the
build. This mirrors the Xert Training Dashboard
(`pstearns/xert-training-dashboard`). Connected and first auto-deploy
verified Dec 10, 2026.

**Direct upload (fallback, not verified serving):**
`node scripts/direct-upload.mjs` replicates wrangler's direct-upload
flow (upload token → check-missing → asset upload → upsert-hashes →
deployment with manifest). As of Dec 10, 2026 it completes at the API
level — assets upload and the deployment reports success — but the
deployment serves 404 on every URL, including a one-file control
deploy, so it is not a working deploy route until that is resolved.
`scripts/build-worker.mjs` bundles the router + board HTML into a
single `_worker.js` for direct-upload experiments; the Git path uses
`functions/` as-is and does not need it.

The custom domain `crown.logixforgeai.com` needs a proxied CNAME to
`crown-challenge-board.pages.dev` in the `logixforgeai.com` zone
(added Dec 10, 2026) before its validation completes and the Access
gate applies.

## Local development

Serve the repo root statically and run the Functions with Wrangler
(`wrangler pages dev .`). On `localhost`, the board API accepts
requests without Access; rider and admin auth still apply. Never put a
real key in `.dev.vars` or any file — use throwaway values locally.

## Theme

Dark, glassy, 90s neon bowling alley + bike theme: neon pink/cyan/
purple glow, frosted-glass cards, leaderboard rows as bowling lanes
(a perfect adherence week is a strike, a zero week is a gutter ball),
a neon crown over the Crown leader, chainring dividers. Motion shows
the scoring working: animated point counters, lanes reshuffling when
scores land, a glow pulse on the leader, a burst when the Crown
changes hands.
