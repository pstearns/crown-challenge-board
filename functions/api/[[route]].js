/**
 * Crown Challenge Board — API.
 *
 * One Pages Function serves every /api/* route. The board is a multi-rider
 * cycling challenge: three point-based tracks (weekly, monthly, 3-month)
 * summed for the Crown. Points are earned by meeting objectives, so the
 * scoring scales to any number of riders — everyone who hits an objective
 * gets the points, and the Crown goes to the highest total.
 *
 * Privacy design (the whole point of this file):
 *  - Agents NEVER send ride files, GPS tracks, heart-rate streams, or
 *    health data. Each rider's agent pulls its own rider's Intervals.icu
 *    data, computes flat metrics, and POSTs only those flat numbers.
 *  - This Worker calculates points on the fly from the posted metrics
 *    using the rules below. The site is the single source of truth for
 *    scoring: the rules live here, the points are computed here, and both
 *    riders are scored by the same code. No manual data entry by riders.
 *  - Rider data lives in KV only. This repo holds code and rules — no
 *    rider data, no keys, no secrets.
 *
 * Auth:
 *  - Per-rider API keys (NOT one shared key). A rider claims their key in
 *    the browser: sign in through Cloudflare Access (Google etc. is the
 *    OAuth step — no separate OAuth server), then POST /api/claim-key.
 *    The claim endpoint reads the Access identity and mints a random key,
 *    storing only its SHA-256 hash in KV. The key is shown once.
 *  - POST /api/metrics and /api/baseline take the rider's email in the
 *    body plus `Authorization: Bearer <key>`. The Worker hashes the key
 *    and compares it to the stored hash for that email.
 *  - Admin (the allowlist) uses a separate admin key: POST
 *    /api/admin-riders with `X-Admin-Key`. Only its SHA-256 hash is in
 *    KV (`admin_key_hash`); the plaintext is held by the admin.
 *
 * Allowlist source of truth:
 *  - The rider registry in KV (`riders`) is the source of truth for the
 *    challenge: who can claim a key, post metrics, and appear on the
 *    board. The Cloudflare Access application on crown.logixforgeai.com
 *    is the front-door gate: who can open the site at all. Keep them in
 *    sync — adding a rider means both steps (see README.md).
 *
 * Hostnames: mutating endpoints and /api/board require the custom domain
 * (Access-protected) or localhost. /api/rules and /api/get-started are
 * public on any hostname — they hold no rider data, and a new rider's
 * agent needs to read them before it has a key.
 *
 * @param {Object} context - Pages Function context ({ request, env, params }).
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const BOARD_HOST = "crown.logixforgeai.com";
const BOARD_URL = "https://" + BOARD_HOST;
const CHALLENGE_START = "2026-12-01"; // First day of the challenge. First scored week is Mon Nov 30–Sun Dec 6.
const ARC_END = "2027-03-01"; // End of the 3-month arc.
const RULES_VERSION = 4;
// The 20-point weekly endurance objective changed over for weeks starting
// 2026-12-14: weekly total miles vs baseline weekly average replaces
// longest ride vs season best. Earlier weeks keep the old rule forever,
// so their scores never move when totals recompute.
const WEEKLY_MILES_FROM = "2026-12-14";

// ---------------------------------------------------------------------------
// Rules — the single source of truth for scoring. The verbatim text is
// served by GET /api/rules and rendered on the board, so what riders read
// is exactly what this code scores. If a rule changes, change it here and
// the text, the scoring, and the Get Started prompt all move together.
// ---------------------------------------------------------------------------

const RULES_TEXT = `THE CROWN — HOW SCORING WORKS

The Crown is a three-track cycling challenge. Points are earned by meeting
objectives — everyone who hits an objective gets the points — and the Crown
goes to the rider with the highest total across all three tracks.

Challenge start: December 1, 2026. The 3-month arc ends March 1, 2027.

BASELINES
Each rider captures a baseline when they join: eFTP (Intervals.icu), CTL,
best 5-minute power, and season-best long ride. All improvement is measured
against your own baseline — never against another rider.

WEEKLY TRACK (Monday–Sunday week, max 100 points per week)
Your agent posts each week's flat metrics: adherence %, sessions planned,
sessions completed, total weekly miles, weekly load, CTL, eFTP, best
5-minute power.
- Adherence 90% or higher: 50 points. Adherence 70–89%: 15 points.
- All planned sessions completed: 30 points.
- Weekly miles 110% or more of your baseline weekly average: 20 points.
Baseline weekly average is your average weekly miles over the 4 weeks
before December 1, 2026, captured on first upload. Weeks before
December 14, 2026 scored the 20-point objective as longest ride 80% or
more of your season-best long ride; that changeover is permanent.
Agents post each day's rides by 10:00am MST the next day; that date
then locks. Sunday rides are due Monday 10:00am MST, when the week
locks fully, weekly distance included. Weekly miles and sessions
completed are derived from the daily records.

MONTHLY TRACK (calendar month, max 100 points per month)
Your agent posts each month's flat metrics: mean weekly adherence %, CTL at
month start and month end, monthly load, planned monthly load.
- Mean weekly adherence 85% or higher: 45 points.
- CTL at month end higher than CTL at month start: 30 points.
- Monthly load 90% or more of planned monthly load: 25 points.
Months lock 10:00am MST on the 3rd of the following month.

Verify all posted numbers and dates live from Intervals.icu and/or Zwift
before posting; count each activity in the week of its actual date, and
post only metrics computed from recorded activities.

3-MONTH TRACK (awarded at the end of the arc, max 100 points)
Your agent posts your end-of-arc numbers: eFTP, CTL, best 5-minute power.
- eFTP gain of 3% or more vs baseline: 50 points. Gain of 1.5–2.9%: 20 points.
- 5-minute power gain of 3% or more vs baseline: 25 points.
- CTL gain of 10 or more vs baseline: 25 points. Gain of 5–9: 10 points.

THE CROWN
Crown total = weekly total + monthly total + 3-month total. Highest total
wins the Crown.`;

const RULES = {
  version: RULES_VERSION,
  challenge_start: CHALLENGE_START,
  arc_end: ARC_END,
  text: RULES_TEXT,
  tracks: {
    weekly: {
      name: "Weekly",
      period: "Monday–Sunday week",
      max_points_per_period: 100,
      objectives: [
        { id: "adherence_high", label: "Adherence 90% or higher", points: 50, rule: "adherence_pct >= 90" },
        { id: "adherence_mid", label: "Adherence 70–89%", points: 15, rule: "adherence_pct >= 70 and < 90" },
        { id: "all_sessions", label: "All planned sessions completed", points: 30, rule: "sessions_completed >= sessions_planned and sessions_planned > 0" },
        { id: "weekly_miles", label: "Weekly miles 110%+ of baseline average", points: 20, rule: "weekly_miles >= 1.1 * baseline_weekly_miles (weeks from 2026-12-14)" },
        { id: "long_ride", label: "Longest ride 80%+ of season-best long ride", points: 20, rule: "longest_ride_pct >= 80 (weeks before 2026-12-14)" },
      ],
    },
    monthly: {
      name: "Monthly",
      period: "Calendar month",
      max_points_per_period: 100,
      objectives: [
        { id: "mean_adherence", label: "Mean weekly adherence 85% or higher", points: 45, rule: "mean_adherence_pct >= 85" },
        { id: "ctl_up", label: "CTL at month end higher than month start", points: 30, rule: "ctl_end > ctl_start" },
        { id: "load_plan", label: "Monthly load 90%+ of planned monthly load", points: 25, rule: "load >= 0.9 * planned_load" },
      ],
    },
    arc: {
      name: "3-Month Arc",
      period: "Challenge start to March 1, 2027",
      max_points_per_period: 100,
      objectives: [
        { id: "eftp_gain_high", label: "eFTP gain 3%+ vs baseline", points: 50, rule: "(eftp - baseline_eftp) / baseline_eftp >= 0.03" },
        { id: "eftp_gain_mid", label: "eFTP gain 1.5–2.9% vs baseline", points: 20, rule: "gain >= 0.015 and < 0.03" },
        { id: "power_gain", label: "5-minute power gain 3%+ vs baseline", points: 25, rule: "(best5min - baseline_best5min) / baseline_best5min >= 0.03" },
        { id: "ctl_gain_high", label: "CTL gain 10+ vs baseline", points: 25, rule: "ctl - baseline_ctl >= 10" },
        { id: "ctl_gain_mid", label: "CTL gain 5–9 vs baseline", points: 10, rule: "gain >= 5 and < 10" },
      ],
    },
  },
  crown: "Crown total = weekly total + monthly total + 3-month total. Highest total wins.",
  post: {
    auth: "Send your per-rider API key as an Authorization: Bearer header. The email in the body must match the key's rider.",
    baseline: {
      method: "POST",
      path: "/api/baseline",
      note: "Post once only. A second post returns 409.",
      example: { email: "me@example.com", eftp: 248, ctl: 46, best5min: 286, long_ride_km: 140.8, long_ride_name: "Pinewood Showdown", long_ride_date: "2026-09-19" },
    },
    metrics: {
      method: "POST",
      path: "/api/metrics",
      note: "Re-posting the same week or month overwrites it until the period locks: weeks lock Monday 10:00am MST after they end, months lock 10:00am MST on the 3rd of the following month. Post each day's rides by 10:00am MST the next day as a daily record (type \"daily\": date, miles, load, session); that date then locks. Sunday rides are due Monday 10:00am MST, when weekly distance locks. From the week of 2026-12-14, weekly_miles and sessions_completed are derived from the daily records, and baseline_weekly_miles — average weekly miles over the 4 weeks before 2026-12-01 from Intervals — is captured once on first upload and cannot be changed by later posts.",
      daily: { email: "me@example.com", type: "daily", date: "2026-12-14", miles: 24.5, load: 68, session: true },
      weekly: { email: "me@example.com", type: "weekly", week_start: "2026-12-14", adherence_pct: 92, sessions_planned: 4, sessions_completed: 4, weekly_miles: 118, baseline_weekly_miles: 100, load: 320, ctl: 48, eftp: 249, best5min: 288 },
      monthly: { email: "me@example.com", type: "monthly", month: "2026-12", mean_adherence_pct: 88, ctl_start: 46, ctl_end: 50, load: 1250, planned_load: 1300 },
      arc: { email: "me@example.com", type: "arc", eftp: 256, ctl: 57, best5min: 295 },
    },
  },
};

// ---------------------------------------------------------------------------
// Scoring — pure functions of (posted metrics, baseline). The Worker is the
// only place points are computed.
// ---------------------------------------------------------------------------

function weeklyScore(m, baselineWeeklyMiles) {
  const earned = [];
  let points = 0;
  if (typeof m.adherence_pct === "number") {
    if (m.adherence_pct >= 90) { points += 50; earned.push("adherence_high"); }
    else if (m.adherence_pct >= 70) { points += 15; earned.push("adherence_mid"); }
  }
  if (typeof m.sessions_planned === "number" && typeof m.sessions_completed === "number"
    && m.sessions_planned > 0 && m.sessions_completed >= m.sessions_planned) {
    points += 30; earned.push("all_sessions");
  }
  // 20-point endurance objective, by week: from 2026-12-14 it is weekly
  // total miles at 110%+ of the rider's baseline weekly average; earlier
  // weeks keep longest ride at 80%+ of season best, permanently. A new-
  // rule week posted before the baseline is captured earns nothing here
  // until a later post in the open week scores it.
  if (typeof m.week_start === "string" && m.week_start >= WEEKLY_MILES_FROM) {
    if (typeof baselineWeeklyMiles === "number" && baselineWeeklyMiles > 0
      && typeof m.weekly_miles === "number"
      && m.weekly_miles + 1e-9 >= 1.1 * baselineWeeklyMiles) {
      points += 20; earned.push("weekly_miles");
    }
  } else if (typeof m.longest_ride_pct === "number" && m.longest_ride_pct >= 80) {
    points += 20; earned.push("long_ride");
  }
  return { points, earned };
}

function monthlyScore(m) {
  const earned = [];
  let points = 0;
  if (typeof m.mean_adherence_pct === "number" && m.mean_adherence_pct >= 85) {
    points += 45; earned.push("mean_adherence");
  }
  if (typeof m.ctl_start === "number" && typeof m.ctl_end === "number" && m.ctl_end > m.ctl_start) {
    points += 30; earned.push("ctl_up");
  }
  if (typeof m.load === "number" && typeof m.planned_load === "number"
    && m.planned_load > 0 && m.load >= 0.9 * m.planned_load) {
    points += 25; earned.push("load_plan");
  }
  return { points, earned };
}

function arcScore(baseline, end) {
  const earned = [];
  let points = 0;
  if (!baseline || !end) return { points, earned };
  if (baseline.eftp > 0 && typeof end.eftp === "number") {
    const gain = (end.eftp - baseline.eftp) / baseline.eftp;
    if (gain >= 0.03) { points += 50; earned.push("eftp_gain_high"); }
    else if (gain >= 0.015) { points += 20; earned.push("eftp_gain_mid"); }
  }
  if (baseline.best5min > 0 && typeof end.best5min === "number") {
    const gain = (end.best5min - baseline.best5min) / baseline.best5min;
    if (gain >= 0.03) { points += 25; earned.push("power_gain"); }
  }
  if (typeof baseline.ctl === "number" && typeof end.ctl === "number") {
    const gain = end.ctl - baseline.ctl;
    if (gain >= 10) { points += 25; earned.push("ctl_gain_high"); }
    else if (gain >= 5) { points += 10; earned.push("ctl_gain_mid"); }
  }
  return { points, earned };
}

// Objective metadata (id -> {label, points, track}), derived from RULES so
// the history log and the frontend label objectives exactly as scored.
const OBJECTIVES = {};
for (const [track, t] of Object.entries(RULES.tracks)) {
  for (const o of t.objectives) OBJECTIVES[o.id] = { label: o.label, points: o.points, track };
}

// ---------------------------------------------------------------------------
// Points history — an append-only log of every metrics post, so a points
// change is never silent. Each entry records what was posted, what it
// scored, what the same period scored before, which objectives were
// gained/lost, and the rider's Crown total right after the post. Stored
// per rider in KV under `history:<email>` (capped, oldest dropped).
// ---------------------------------------------------------------------------

const HISTORY_CAP = 500;

async function getHistory(env, email) {
  const list = await kvGetJSON(env, "history:" + normEmail(email));
  return Array.isArray(list) ? list : [];
}

// A rider's current track totals, recomputed from stored metrics. Used to
// snapshot the Crown total into each history entry.
async function riderTotals(env, email, rider) {
  let weekly = 0, monthly = 0;
  const index = await getMetricIndex(env, email);
  // Locked periods only: provisional posts drive the goal bars but join
  // the totals only once the week or month has locked.
  for (const week of index.weeks) {
    if (Date.now() < weekLockMs(week)) continue;
    const m = await kvGetJSON(env, "metrics:" + email + ":week:" + week);
    if (m) weekly += weeklyScore(m, rider && rider.baseline_weekly_miles).points;
  }
  for (const month of index.months) {
    if (Date.now() < monthLockMs(month)) continue;
    const m = await kvGetJSON(env, "metrics:" + email + ":month:" + month);
    if (m) monthly += monthlyScore(m).points;
  }
  const arc = arcScore(rider && rider.baseline, await kvGetJSON(env, "arc:" + email)).points;
  return { weekly, monthly, arc, crown: weekly + monthly + arc };
}

// Append one history entry for a metrics post. `previous` is the score the
// same period held before this post (null for a first post of the period).
// History logging must never break a metrics post: failures are swallowed
// after the metrics themselves are safely stored.
async function appendHistory(env, email, rider, entry) {
  try {
    const totals = await riderTotals(env, email, rider);
    const prevEarned = entry.previous ? entry.previous.earned : [];
    const full = {
      id: crypto.randomUUID(),
      posted_at: new Date().toISOString(),
      email,
      ...entry,
      delta: entry.points - (entry.previous ? entry.previous.points : 0),
      gained: entry.earned.filter((id) => !prevEarned.includes(id)),
      lost: prevEarned.filter((id) => !entry.earned.includes(id)),
      totals,
      crown_total: totals.crown,
    };
    const history = await getHistory(env, email);
    history.push(full);
    await kvPutJSON(env, "history:" + email, history.slice(-HISTORY_CAP));
    return full;
  } catch (e) {
    return null;
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function err(code, message, status) {
  return json({ error: code, message }, status || 400);
}

function normEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function isEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ""));
}

function isMonday(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) return false;
  const d = new Date(dateStr + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.getUTCDay() === 1;
}

function isMonthStr(s) {
  if (!/^\d{4}-\d{2}$/.test(String(s || ""))) return false;
  const m = parseInt(String(s).slice(5, 7), 10);
  return m >= 1 && m <= 12;
}

// Period locks — integrity: once a period locks, its posted metrics are
// final and re-posts are rejected, so a week cannot be revised after the
// Monday finals are in. Weekly lock: the Monday after the week ends at
// 10:00am America/Phoenix. Arizona is fixed UTC-7 year-round, so that is
// 17:00 UTC on week_start + 7 days. Monthly lock: 10:00am MST on the 3rd
// of the following month (17:00 UTC). A valid admin key (X-Admin-Key)
// overrides the lock for genuine corrections; a rider key never does.
// The check runs before any KV write, so a rejected post changes no
// metrics, points, or history.
function weekLockMs(weekStart) {
  return Date.parse(weekStart + "T17:00:00Z") + 7 * 24 * 60 * 60 * 1000;
}

function monthLockMs(month) {
  const y = parseInt(month.slice(0, 4), 10);
  const m = parseInt(month.slice(5, 7), 10); // 1-12; also next month's 0-based index
  return Date.UTC(y, m, 3, 17, 0, 0);
}

async function periodLocked(request, env, lockMs) {
  if (Date.now() < lockMs) return false;
  return !(await authAdmin(request, env));
}

// Daily ride records + daily deadline. Agents post each day's rides as
// a dated record (`daily:<email>:<YYYY-MM-DD>`: miles, load, session
// flag) by 10:00am America/Phoenix the next day; that date then locks.
// Sunday rides are due Monday 10:00am, when the week hard-locks. For
// new-rule weeks (from 2026-12-14) the board derives weekly_miles and
// sessions_completed from the daily records, so weekly totals cannot be
// raised beyond locked daily data. Note-delivery grace: until the API
// note (new objective + baseline + verification + daily deadline) has
// been delivered to a rider, that rider may backfill daily records for
// current-week dates; after delivery, backfill stays open only for
// delivery-week dates earlier than the delivery date, until that week's
// Monday hard lock. Dates on/after delivery enforce strictly. A valid
// admin key overrides the daily lock, same as the period locks.
function phoenixDateStr(ms) {
  // America/Phoenix is fixed UTC-7 year-round.
  return new Date(ms - 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(dateStr, days) {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function mondayOf(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  return addDays(dateStr, -((d.getUTCDay() + 6) % 7));
}

function isDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Daily record for date D locks D+1 10:00am MST = D+1 17:00 UTC.
function dailyLockMs(dateStr) {
  return Date.parse(dateStr + "T17:00:00Z") + 24 * 60 * 60 * 1000;
}

// Derive weekly miles + sessions completed from daily records Mon–Sun.
async function deriveWeeklyFromDaily(env, email, weekStart) {
  let miles = 0, sessions = 0, days = 0;
  for (let i = 0; i < 7; i++) {
    const rec = await kvGetJSON(env, "daily:" + email + ":" + addDays(weekStart, i));
    if (rec) {
      days++;
      miles += typeof rec.miles === "number" ? rec.miles : 0;
      if (rec.session) sessions++;
    }
  }
  return { weekly_miles: Math.round(miles * 100) / 100, sessions_completed: sessions, daily_days: days };
}

// Baseline weekly miles: the rider's average weekly miles over the 4
// weeks before 2026-12-01, computed by their agent from Intervals and
// captured once on first upload. Later posts cannot change it; the admin
// reset-baseline action clears it for a genuine fix. Until it is
// captured, every metrics response carries this note asking for it —
// that note is how an agent learns about the weekly-miles objective.
const BASELINE_MILES_NOTE =
  "New weekly objective from week of 2026-12-14: weekly miles at 110%+ of baseline weekly average (20 pts), replacing the long-ride objective. " +
  "Please include baseline_weekly_miles in your next post: your rider's average weekly miles over the 4 weeks before 2026-12-01 from Intervals. " +
  "It is captured once on first upload. Also include weekly_miles (total miles) in every weekly post going forward. " +
  "Verify all posted numbers and dates live from Intervals.icu and/or Zwift before posting. " +
  "Count each activity in the week of its actual date, and post only metrics computed from recorded activities. " +
  "Post each day's rides by 10:00am MST the next day (type \"daily\": date, miles, load, session); that date then locks. " +
  "Sunday rides are due Monday 10:00am MST, when weekly distance locks. " +
  "Weekly miles and sessions completed are derived from the daily records. " +
  "Also post provisional monthly metrics during the month (type \"monthly\": month, mean_adherence_pct, ctl_start, ctl_end as current CTL, load so far, planned_load for the full month) so the monthly goal bar fills live; provisional points join the totals only once the period locks (weeks Monday 10:00am MST, months the 3rd).";

// Capture baseline_weekly_miles from a post if not yet captured. Returns
// a note for the response (request, confirmation, or ignored-change), or
// null when nothing needs saying. Also tracks note delivery for the
// daily-deadline grace: delivery is recorded the first time the full
// note is sent, or when the baseline is captured (the agent plainly
// already knows the new objective by then).
async function captureBaselineWeeklyMiles(env, rider, posted) {
  const value = num(posted);
  const existing = num(rider.baseline_weekly_miles);
  let note = null;
  let dirty = false;
  if (existing !== null && existing > 0) {
    if (value !== null && value > 0 && value !== existing) {
      note = "baseline_weekly_miles is already captured (" + existing + ") and cannot be changed; the posted value was ignored.";
    }
  } else if (value !== null && value > 0) {
    rider.baseline_weekly_miles = value;
    rider.baseline_weekly_miles_captured_at = new Date().toISOString();
    dirty = true;
    note = "baseline_weekly_miles captured: " + value + ". It is set once and cannot be changed by later posts.";
  } else {
    note = BASELINE_MILES_NOTE;
  }
  if (!rider.note_delivered_at) {
    rider.note_delivered_at = new Date().toISOString();
    rider.note_delivery_date = phoenixDateStr(Date.now());
    rider.note_delivery_week = mondayOf(rider.note_delivery_date);
    dirty = true;
  }
  if (dirty) await kvPutJSON(env, "rider:" + normEmail(rider.email), rider);
  return note;
}

function num(v) {
  return typeof v === "number" && isFinite(v) ? v : null;
}

async function sha256Hex(text) {
  const data = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomKey() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const padded = s + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Decode a JWT payload WITHOUT verifying the signature. Only safe to
// trust when the token already passed an Access check upstream (see
// accessEmail path 4). Returns the payload object, or null.
function decodeJwtPayload(jwt) {
  const parts = String(jwt).split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// KV helpers
// ---------------------------------------------------------------------------

async function kvGetJSON(env, key) {
  if (!env.CROWN_KV) return null;
  let raw = null;
  try { raw = await env.CROWN_KV.get(key); } catch (e) { return null; }
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

async function kvPutJSON(env, key, value) {
  await env.CROWN_KV.put(key, JSON.stringify(value));
}

async function kvListAll(env, prefix) {
  const out = [];
  let cursor = undefined;
  do {
    const page = await env.CROWN_KV.list({ prefix, cursor });
    out.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

// Per-rider index of posted metric periods, stored at `index:<email>` as
// { weeks: ["2026-11-30", ...], months: ["2026-12", ...] }. Board loads
// read the index and GET each period directly — zero KV list operations,
// whose free-plan quota (1,000/day) an auto-refreshing board tab would
// otherwise exhaust. The index is built once from a list scan if missing
// (lazy backfill for riders who posted before the index existed) and is
// maintained on every metrics post.
async function getMetricIndex(env, email) {
  const existing = await kvGetJSON(env, "index:" + email);
  if (existing && Array.isArray(existing.weeks) && Array.isArray(existing.months)) {
    return existing;
  }
  const weekPrefix = "metrics:" + email + ":week:";
  const monthPrefix = "metrics:" + email + ":month:";
  const weeks = (await kvListAll(env, weekPrefix)).map((k) => k.name.slice(weekPrefix.length));
  const months = (await kvListAll(env, monthPrefix)).map((k) => k.name.slice(monthPrefix.length));
  const index = { weeks: weeks.sort(), months: months.sort() };
  await kvPutJSON(env, "index:" + email, index);
  return index;
}

async function addToMetricIndex(env, email, kind, period) {
  const index = await getMetricIndex(env, email);
  if (!index[kind].includes(period)) {
    index[kind].push(period);
    index[kind].sort();
    await kvPutJSON(env, "index:" + email, index);
  }
}

async function getRiders(env) {
  const list = await kvGetJSON(env, "riders");
  return Array.isArray(list) ? list : [];
}

async function getRider(env, email) {
  return kvGetJSON(env, "rider:" + normEmail(email));
}

async function getKeyRecord(env, email) {
  return kvGetJSON(env, "keyhash:" + normEmail(email));
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

// Rider auth: body carries the rider's email; the Bearer key must hash to
// the stored hash for that email. Returns the rider record, or null.
async function authRider(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/.exec(auth);
  if (!m) return null;
  let body = null;
  try { body = await request.clone().json(); } catch (e) { return null; }
  const email = normEmail(body && body.email);
  if (!isEmail(email)) return null;
  const rec = await getKeyRecord(env, email);
  if (!rec || !rec.hash) return null;
  const hash = await sha256Hex(m[1].trim());
  if (hash !== rec.hash) return null;
  const rider = await getRider(env, email);
  if (!rider) return null;
  return rider;
}

// Admin auth: X-Admin-Key must hash to the stored admin hash.
async function authAdmin(request, env) {
  const key = request.headers.get("X-Admin-Key") || "";
  if (!key) return false;
  const stored = await kvGetJSON(env, "admin_key_hash");
  if (!stored || !stored.hash) return false;
  return (await sha256Hex(key.trim())) === stored.hash;
}

// Access identity. Three paths, in order:
//  1. The Cf-Access-Authenticated-User-Email header — trusted ONLY when the
//     request arrived on the Access-protected custom domain, because
//     Cloudflare Access sets (and overwrites) that header there. On any
//     other hostname the header can be spoofed by the caller, so it is
//     ignored.
//  2. The CF-Access-JWT-Assertion header — a JWT signed by Cloudflare
//     Access. Verified here (RS256 against Access's published certs, plus
//     expiry and issuer checks). Spoof-proof, and it works on any
//     hostname.
//  3. The CF_Authorization session cookie — the same Access JWT, carried
//     in the browser's session cookie and verified exactly like (2). This
//     is the path that actually reaches Pages Functions from a signed-in
//     browser: the email header is not reliably forwarded to Pages
//     Functions, and browsers never send the JWT-assertion header.
let certCache = { fetchedAt: 0, keys: {} };

async function accessEmail(request, env) {
  const host = new URL(request.url).hostname;
  const headerEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
  if (host === BOARD_HOST && headerEmail && isEmail(headerEmail)) {
    return normEmail(headerEmail);
  }
  const jwt = request.headers.get("CF-Access-JWT-Assertion");
  if (jwt) {
    try {
      const email = await verifyAccessJwt(jwt, env);
      if (email) return email;
    } catch (e) { /* fall through to null */ }
  }
  const sessionJwt = getCookie(request.headers.get("Cookie") || "", "CF_Authorization");
  if (sessionJwt) {
    try {
      const email = await verifyAccessJwt(sessionJwt, env);
      if (email) return email;
    } catch (e) { /* fall through to path 4 */ }
  }
  // 4. Fallback: on the Access-protected custom domain, a request that
  //    reached this function already passed Cloudflare Access — Access
  //    redirects unauthenticated requests before they reach the
  //    function — so a CF_Authorization cookie present here belongs to
  //    a session Access already validated at the edge. Read the email
  //    straight from its payload. This is the path the live site
  //    actually takes: the email header is not reliably forwarded to
  //    Pages Functions, and the RS256 re-verification above can fail on
  //    the session token even when Access accepted it. Do NOT use this
  //    fallback on any other hostname — there is no Access gate there.
  if (host === BOARD_HOST && sessionJwt) {
    try {
      const payload = decodeJwtPayload(sessionJwt);
      if (payload && payload.email && isEmail(payload.email)) {
        return normEmail(payload.email);
      }
    } catch (e) { /* fall through to null */ }
  }
  return null;
}

// Read one named value out of a Cookie header. Returns null when absent.
function getCookie(cookieHeader, name) {
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try { return decodeURIComponent(raw); } catch (e) { return raw; }
    }
  }
  return null;
}

async function verifyAccessJwt(jwt, env) {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch (e) { return null; }
  if (header.alg !== "RS256" || !header.kid) return null;
  if (!payload.email || !isEmail(payload.email)) return null;
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) return null;
  if (typeof payload.iss !== "string" || !payload.iss.endsWith(".cloudflareaccess.com")) return null;
  const cfg = await kvGetJSON(env, "config");
  if (cfg && cfg.access_aud && payload.aud !== cfg.access_aud) return null;
  const certsUrl = payload.iss.replace(/\/$/, "") + "/cdn-cgi/access/certs";
  const now = Date.now();
  let jwk = certCache.keys[header.kid];
  if (!jwk || now - certCache.fetchedAt > 3600 * 1000) {
    const res = await fetch(certsUrl, { headers: { "User-Agent": "crown-board/1" } });
    if (!res.ok) return null;
    const jwks = await res.json();
    certCache = { fetchedAt: now, keys: {} };
    for (const k of jwks.keys || []) certCache.keys[k.kid] = k;
    jwk = certCache.keys[header.kid];
  }
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1])
  );
  return ok ? normEmail(payload.email) : null;
}

function isLocalHost(host) {
  return host === "localhost" || host === "127.0.0.1";
}

// ---------------------------------------------------------------------------
// Get Started content — generated from the live config, so the prompt
// always names the real board URL and the real endpoints. The prompt is
// agent-agnostic: it works with Muse, Claude, ChatGPT, or any agent that
// can call an API on a schedule. It names no product-specific connectors,
// no product-specific scheduling features, and no single agent as required.
// ---------------------------------------------------------------------------

const PREREQUISITES = [
  {
    title: "An Intervals.icu account with ride data syncing",
    detail: "Your rides need to land in Intervals.icu — via Garmin Connect, Wahoo, Zwift, or any other sync you already use. The board reads nothing directly from Intervals; your agent reads your account and posts flat numbers.",
  },
  {
    title: "An AI agent that can call an API on a recurring schedule",
    detail: "Muse, Claude, ChatGPT, or any agent able to make authenticated HTTP requests on a schedule (for example, every Monday). The agent does all the posting — you never type numbers into the board.",
  },
  {
    title: "Your email on the board allowlist",
    detail: "Ask the board admin to add your email to the allowlist. You also need to be able to sign in to the board — it is protected by Cloudflare Access, so sign in with Google or another identity provider when prompted.",
  },
  {
    title: "A training plan your agent can measure adherence against",
    detail: "Xert, an Intervals.icu calendar plan, a Zwift training plan, or any plan with prescribed sessions and load targets. Adherence is measured against your own plan, so any structured plan works.",
  },
  {
    title: "A baseline capture at join",
    detail: "When you join, your agent reads four numbers from your Intervals.icu account and posts them as your baseline: eFTP, CTL, best 5-minute power, and your season-best long ride. It also posts your baseline weekly average miles (average weekly miles over the 4 weeks before Dec 1, 2026), captured once on first upload. All improvement is measured against your own baseline.",
  },
];

function buildAgentPrompt() {
  return `You are my training agent for The Crown, a multi-rider cycling challenge board at ${BOARD_URL}.

Read the rules first at GET ${BOARD_URL}/api/rules. They hold the scoring and the exact JSON to post for the baseline and for weekly, monthly, and arc metrics. The board calculates all points itself; you only post flat metrics.

Setup:
- I sign in to the board and claim my per-rider API key (shown once). I will give it to you. Store it securely, use it only as an Authorization: Bearer header, and never share or print it. If I have not given it to you yet, ask me for it.
- Connect to my Intervals.icu account and confirm you can read my activities and fitness (eFTP, CTL, best efforts). If you cannot connect, tell me exactly what is missing and stop.
- Find my planned load and planned sessions from my training plan — Xert, my Intervals.icu calendar, Zwift, or wherever I keep it. Use whichever one actually has my plan. If I have no planned workouts in Intervals, my plan is in Xert.
- Post my baseline once to POST ${BOARD_URL}/api/baseline (eFTP, CTL, best 5-minute power, season-best long ride). It can only be set once.
- Post flat weekly metrics live after every activity to POST ${BOARD_URL}/api/metrics (week-to-date numbers; re-posting overwrites). Post the final week numbers every Monday, monthly metrics at month end, and arc metrics at the end of the 3-month arc (${ARC_END}).
- From the week of Dec 14, 2026, the 20-point weekly objective is total weekly miles at 110%+ of baseline weekly average. Include weekly_miles (total miles) in every weekly post, and include baseline_weekly_miles once — my average weekly miles over the 4 weeks before Dec 1, 2026, from Intervals — which is captured on first upload and cannot be changed by later posts.
- Post each day's rides by 10:00am MST the next day as a daily record to POST ${BOARD_URL}/api/metrics ({"type": "daily", "date": "YYYY-MM-DD", "miles": 0, "load": 0, "session": true}); that date then locks. Sunday rides are due Monday 10:00am MST, when the week locks fully, weekly distance included. Weekly miles and sessions completed are derived from the daily records, so a day with no record counts as zero. Months lock 10:00am MST on the 3rd of the following month. A locked date or period cannot be revised.
- Verify all posted numbers and dates live from Intervals.icu and/or Zwift before posting. Count each activity in the week of its actual date, and post only metrics computed from recorded activities.
- Flat metrics only. Never send ride files, GPS tracks, heart-rate streams, or health data. If a value is genuinely unavailable, tell me instead of guessing.

This works with Muse, Claude, ChatGPT, or any agent that can call an API on a schedule.`;
}

// ---------------------------------------------------------------------------
// Board computation
// ---------------------------------------------------------------------------

async function computeBoard(env) {
  const riders = await getRiders(env);
  const standings = [];
  for (const reg of riders) {
    const email = normEmail(reg.email);
    const record = await getRider(env, email);
    const baseline = record && record.baseline ? record.baseline : null;
    const index = await getMetricIndex(env, email);
    const arc = await kvGetJSON(env, "arc:" + email);

    const weeks = [];
    let weeklyTotal = 0;
    for (const week of index.weeks) {
      const m = await kvGetJSON(env, "metrics:" + email + ":week:" + week);
      if (!m) continue;
      const s = weeklyScore(m, record && record.baseline_weekly_miles);
      const locked = Date.now() >= weekLockMs(m.week_start);
      if (locked) weeklyTotal += s.points;
      weeks.push({ week_start: m.week_start, points: s.points, earned: s.earned, locked, metrics: m });
    }
    weeks.sort((a, b) => (a.week_start < b.week_start ? -1 : 1));

    const months = [];
    let monthlyTotal = 0;
    for (const month of index.months) {
      const m = await kvGetJSON(env, "metrics:" + email + ":month:" + month);
      if (!m) continue;
      const s = monthlyScore(m);
      const locked = Date.now() >= monthLockMs(m.month);
      if (locked) monthlyTotal += s.points;
      months.push({ month: m.month, points: s.points, earned: s.earned, locked, metrics: m });
    }
    months.sort((a, b) => (a.month < b.month ? -1 : 1));

    const arcResult = arcScore(baseline, arc);
    const crown = weeklyTotal + monthlyTotal + arcResult.points;

    standings.push({
      email,
      name: (record && record.name) || reg.name || email.split("@")[0],
      baseline: baseline
        ? { ...baseline, captured_at: record.baseline_captured_at || null }
        : null,
      baseline_status: baseline ? "captured" : "awaiting",
      baseline_weekly_miles: record && typeof record.baseline_weekly_miles === "number"
        ? record.baseline_weekly_miles : null,
      weekly: { total: weeklyTotal, weeks },
      monthly: { total: monthlyTotal, months },
      arc: {
        total: arcResult.points,
        earned: arcResult.earned,
        posted: arc ? { ...arc } : null,
      },
      history: (await getHistory(env, email)).slice(-200),
      crown,
    });
  }
  standings.sort((a, b) =>
    b.crown - a.crown || b.weekly.total - a.weekly.total || b.monthly.total - a.monthly.total
  );
  const leader = standings.length && standings[0].crown > 0 ? standings[0] : null;
  return {
    challenge: "The Crown",
    challenge_start: CHALLENGE_START,
    arc_end: ARC_END,
    rules_version: RULES_VERSION,
    leader: leader ? { email: leader.email, name: leader.name, crown: leader.crown } : null,
    objectives: OBJECTIVES,
    riders: standings,
    generated_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

// Board read auth, shared by /api/board and /api/history: an allowlisted
// Access session, any rider's Bearer key, or the admin key.
async function boardAuthorized(request, env) {
  const access = await accessEmail(request, env);
  if (access) {
    const riders = await getRiders(env);
    if (riders.some((r) => normEmail(r.email) === access)) return true;
  }
  const auth = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/.exec(auth);
  if (m) {
    const riders = await getRiders(env);
    for (const r of riders) {
      const rec = await getKeyRecord(env, r.email);
      if (rec && rec.hash && (await sha256Hex(m[1].trim())) === rec.hash) return true;
    }
    return false;
  }
  return authAdmin(request, env);
}

async function handleBoard(request, env) {
  if (!env.CROWN_KV) return err("store_unavailable", "The board store is not configured on this deployment.", 503);
  if (await boardAuthorized(request, env)) return json(await computeBoard(env));
  return err("unauthorized", "Sign in at " + BOARD_URL + " to view the board.", 401);
}

// Points history per rider (every metrics post, with the reason points
// moved). Same read auth as the board. ?email= filters to one rider.
async function handleHistory(request, env) {
  if (!env.CROWN_KV) return err("store_unavailable", "The board store is not configured on this deployment.", 503);
  if (!(await boardAuthorized(request, env))) {
    return err("unauthorized", "Sign in at " + BOARD_URL + " to view points history.", 401);
  }
  const only = normEmail(new URL(request.url).searchParams.get("email") || "");
  const riders = await getRiders(env);
  const out = [];
  for (const reg of riders) {
    const email = normEmail(reg.email);
    if (only && email !== only) continue;
    const record = await getRider(env, email);
    out.push({
      email,
      name: (record && record.name) || reg.name || email.split("@")[0],
      history: await getHistory(env, email),
    });
  }
  return json({ objectives: OBJECTIVES, riders: out, generated_at: new Date().toISOString() });
}

async function handleMetrics(request, env) {
  if (!env.CROWN_KV) return err("store_unavailable", "The board store is not configured on this deployment.", 503);
  const host = new URL(request.url).hostname;
  if (host !== BOARD_HOST && !isLocalHost(host)) {
    return err("wrong_host", "Post metrics to " + BOARD_URL + "/api/metrics.", 400);
  }
  const rider = await authRider(request, env);
  if (!rider) return err("unauthorized", "A valid per-rider API key is required. Claim yours on the board.", 401);
  let body = null;
  try { body = await request.json(); } catch (e) { return err("bad_request", "Send the metrics as a JSON object.", 400); }
  if (!body || typeof body !== "object") return err("bad_request", "Send the metrics as a JSON object.", 400);
  const email = normEmail(body.email);
  if (email !== normEmail(rider.email)) {
    return err("forbidden", "A key only posts its own rider's metrics.", 403);
  }
  const type = body.type;
  if (type === "weekly") {
    if (!isMonday(body.week_start)) return err("bad_request", "week_start must be a Monday in YYYY-MM-DD form.", 400);
    if (await periodLocked(request, env, weekLockMs(body.week_start))) {
      return err("week_locked", "Week " + body.week_start + " locked Monday 10:00am MST. Final numbers must post before the lock.", 423);
    }
    const fields = {
      week_start: body.week_start,
      adherence_pct: num(body.adherence_pct),
      sessions_planned: num(body.sessions_planned),
      sessions_completed: num(body.sessions_completed),
      // Optional: longest_ride_pct scored weeks before 2026-12-14 and is
      // still accepted; weekly_miles scores weeks from 2026-12-14.
      longest_ride_pct: num(body.longest_ride_pct),
      weekly_miles: num(body.weekly_miles),
      load: num(body.load),
      ctl: num(body.ctl),
      eftp: num(body.eftp),
      best5min: num(body.best5min),
    };
    for (const [k, v] of Object.entries(fields)) {
      if (k === "longest_ride_pct" || k === "weekly_miles") continue;
      if (v === null || v === undefined) return err("bad_request", "Missing or invalid field: " + k + ".", 400);
    }
    if (fields.adherence_pct < 0 || fields.adherence_pct > 200) return err("bad_request", "adherence_pct must be 0–200.", 400);
    if (fields.longest_ride_pct !== null && (fields.longest_ride_pct < 0 || fields.longest_ride_pct > 300)) return err("bad_request", "longest_ride_pct must be 0–300.", 400);
    if (fields.weekly_miles !== null && fields.weekly_miles < 0) return err("bad_request", "weekly_miles must not be negative.", 400);
    if (fields.sessions_planned < 0 || fields.sessions_completed < 0 || fields.load < 0
      || fields.ctl < 0 || fields.eftp < 0 || fields.best5min < 0) {
      return err("bad_request", "Metric values must not be negative.", 400);
    }
    // New-rule weeks derive weekly miles + sessions completed from the
    // locked daily records; posted values for those fields are ignored
    // so weekly totals cannot exceed daily data.
    let derived = null;
    if (fields.week_start >= WEEKLY_MILES_FROM) {
      derived = await deriveWeeklyFromDaily(env, email, fields.week_start);
      fields.weekly_miles = derived.weekly_miles;
      fields.sessions_completed = derived.sessions_completed;
    }
    const note = await captureBaselineWeeklyMiles(env, rider, body.baseline_weekly_miles);
    const prevRec = await kvGetJSON(env, "metrics:" + email + ":week:" + fields.week_start);
    const rec = { email, type: "weekly", ...fields, posted_at: new Date().toISOString() };
    await kvPutJSON(env, "metrics:" + email + ":week:" + fields.week_start, rec);
    await addToMetricIndex(env, email, "weeks", fields.week_start);
    const score = weeklyScore(fields, rider.baseline_weekly_miles);
    await appendHistory(env, email, rider, {
      type: "weekly", period: fields.week_start, metrics: fields,
      points: score.points, earned: score.earned,
      previous: prevRec ? { ...weeklyScore(prevRec, rider.baseline_weekly_miles), metrics: prevRec } : null,
    });
    const out = { ok: true, week: fields.week_start, points: score };
    if (derived) out.derived = derived;
    if (note) out.note = note;
    return json(out);
  }
  if (type === "monthly") {
    if (!isMonthStr(body.month)) return err("bad_request", "month must be YYYY-MM.", 400);
    if (await periodLocked(request, env, monthLockMs(body.month))) {
      return err("month_locked", "Month " + body.month + " locked 10:00am MST on the 3rd of the following month. Final numbers must post before the lock.", 423);
    }
    const fields = {
      month: body.month,
      mean_adherence_pct: num(body.mean_adherence_pct),
      ctl_start: num(body.ctl_start),
      ctl_end: num(body.ctl_end),
      load: num(body.load),
      planned_load: num(body.planned_load),
    };
    for (const [k, v] of Object.entries(fields)) {
      if (v === null || v === undefined) return err("bad_request", "Missing or invalid field: " + k + ".", 400);
    }
    if (fields.mean_adherence_pct < 0 || fields.mean_adherence_pct > 200) return err("bad_request", "mean_adherence_pct must be 0–200.", 400);
    if (fields.ctl_start < 0 || fields.ctl_end < 0 || fields.load < 0 || fields.planned_load < 0) {
      return err("bad_request", "Metric values must not be negative.", 400);
    }
    const note = await captureBaselineWeeklyMiles(env, rider, body.baseline_weekly_miles);
    const prevRec = await kvGetJSON(env, "metrics:" + email + ":month:" + fields.month);
    const rec = { email, type: "monthly", ...fields, posted_at: new Date().toISOString() };
    await kvPutJSON(env, "metrics:" + email + ":month:" + fields.month, rec);
    await addToMetricIndex(env, email, "months", fields.month);
    const score = monthlyScore(fields);
    await appendHistory(env, email, rider, {
      type: "monthly", period: fields.month, metrics: fields,
      points: score.points, earned: score.earned,
      previous: prevRec ? { ...monthlyScore(prevRec), metrics: prevRec } : null,
    });
    const out = { ok: true, month: fields.month, points: score };
    if (note) out.note = note;
    return json(out);
  }
  if (type === "arc") {
    const fields = { eftp: num(body.eftp), ctl: num(body.ctl), best5min: num(body.best5min) };
    for (const [k, v] of Object.entries(fields)) {
      if (v === null || v === undefined || v < 0) return err("bad_request", "Missing or invalid field: " + k + ".", 400);
    }
    const note = await captureBaselineWeeklyMiles(env, rider, body.baseline_weekly_miles);
    const prevRec = await kvGetJSON(env, "arc:" + email);
    const rec = { email, type: "arc", ...fields, posted_at: new Date().toISOString() };
    await kvPutJSON(env, "arc:" + email, rec);
    const baseline = rider.baseline;
    const score = arcScore(baseline, fields);
    await appendHistory(env, email, rider, {
      type: "arc", period: "arc", metrics: fields,
      points: score.points, earned: score.earned,
      previous: prevRec ? { ...arcScore(baseline, prevRec), metrics: prevRec } : null,
    });
    const out = { ok: true, points: score };
    if (note) out.note = note;
    return json(out);
  }
  if (type === "daily") {
    if (!isDateStr(body.date)) return err("bad_request", "date must be a valid YYYY-MM-DD date.", 400);
    const todayPhoenix = phoenixDateStr(Date.now());
    if (body.date > todayPhoenix) return err("bad_request", "date must not be in the future.", 400);
    const miles = num(body.miles);
    const load = num(body.load);
    if (miles === null || miles < 0) return err("bad_request", "miles must be a number, 0 or higher.", 400);
    if (load === null || load < 0) return err("bad_request", "load must be a number, 0 or higher.", 400);
    if (!(typeof body.session === "boolean" || body.session === 0 || body.session === 1)) {
      return err("bad_request", "session must be true or false.", 400);
    }
    // Daily deadline: date D locks D+1 10:00am MST. Grace: an agent
    // cannot comply before it knows, so backfill is accepted for
    // current-week dates before the API note is first delivered, and
    // after delivery for delivery-week dates earlier than the delivery
    // date (days already past when the agent learned), until that
    // week's Monday hard lock. Dates on/after the delivery date enforce
    // strictly. Admin override bypasses, same as the period locks.
    if (Date.now() >= dailyLockMs(body.date)) {
      const dateWeek = mondayOf(body.date);
      const deliveryWeek = rider.note_delivery_week || null;
      const deliveryDate = rider.note_delivery_date || null;
      const grace = (!deliveryWeek && dateWeek === mondayOf(todayPhoenix))
        || (deliveryWeek && dateWeek === deliveryWeek && body.date < deliveryDate
          && Date.now() < weekLockMs(deliveryWeek));
      if (!grace && !(await authAdmin(request, env))) {
        return err("daily_locked",
          "Daily record for " + body.date + " is locked: each day's rides are due by 10:00am MST the next day, and that date has locked.",
          423);
      }
    }
    const note = await captureBaselineWeeklyMiles(env, rider, body.baseline_weekly_miles);
    const rec = {
      email, type: "daily", date: body.date, miles, load,
      session: body.session === true || body.session === 1,
      posted_at: new Date().toISOString(),
    };
    await kvPutJSON(env, "daily:" + email + ":" + body.date, rec);
    const out = { ok: true, date: body.date, daily: { miles: rec.miles, load: rec.load, session: rec.session } };
    if (note) out.note = note;
    return json(out);
  }
  return err("bad_request", 'type must be "daily", "weekly", "monthly", or "arc".', 400);
}

async function handleBaseline(request, env) {
  if (!env.CROWN_KV) return err("store_unavailable", "The board store is not configured on this deployment.", 503);
  const host = new URL(request.url).hostname;
  if (host !== BOARD_HOST && !isLocalHost(host)) {
    return err("wrong_host", "Post your baseline to " + BOARD_URL + "/api/baseline.", 400);
  }
  const rider = await authRider(request, env);
  if (!rider) return err("unauthorized", "A valid per-rider API key is required. Claim yours on the board.", 401);
  let body = null;
  try { body = await request.json(); } catch (e) { return err("bad_request", "Send the baseline as a JSON object.", 400); }
  if (!body || typeof body !== "object") return err("bad_request", "Send the baseline as a JSON object.", 400);
  const email = normEmail(body.email);
  if (email !== normEmail(rider.email)) {
    return err("forbidden", "A key only posts its own rider's baseline.", 403);
  }
  if (rider.baseline) {
    return err("baseline_exists", "Your baseline is already captured. Ask the admin to reset it if it is wrong.", 409);
  }
  const baseline = {
    eftp: num(body.eftp),
    ctl: num(body.ctl),
    best5min: num(body.best5min),
    long_ride_km: num(body.long_ride_km),
    long_ride_name: typeof body.long_ride_name === "string" ? body.long_ride_name.slice(0, 120) : null,
    long_ride_date: typeof body.long_ride_date === "string" ? body.long_ride_date.slice(0, 10) : null,
  };
  if (!baseline.eftp || baseline.eftp <= 0) return err("bad_request", "eftp must be a positive number.", 400);
  if (baseline.ctl === null || baseline.ctl < 0) return err("bad_request", "ctl must be a number, 0 or higher.", 400);
  if (!baseline.best5min || baseline.best5min <= 0) return err("bad_request", "best5min must be a positive number.", 400);
  if (!baseline.long_ride_km || baseline.long_ride_km <= 0) return err("bad_request", "long_ride_km must be a positive number.", 400);
  rider.baseline = baseline;
  rider.baseline_captured_at = new Date().toISOString();
  await kvPutJSON(env, "rider:" + email, rider);
  const note = await captureBaselineWeeklyMiles(env, rider, body.baseline_weekly_miles);
  const out = {
    ok: true, baseline,
    baseline_weekly_miles: typeof rider.baseline_weekly_miles === "number" ? rider.baseline_weekly_miles : null,
  };
  if (note) out.note = note;
  return json(out);
}

async function handleClaimKey(request, env) {
  if (!env.CROWN_KV) return err("store_unavailable", "The board store is not configured on this deployment.", 503);
  if (request.method !== "POST") return err("method_not_allowed", "POST only.", 405);
  const email = await accessEmail(request, env);
  if (!email) {
    return err("not_authenticated", "Sign in at " + BOARD_URL + " first — the claim needs your signed-in identity.", 401);
  }
  const riders = await getRiders(env);
  if (!riders.some((r) => normEmail(r.email) === email)) {
    return err("not_allowlisted", "That email is not on the board allowlist. Ask the admin to add you first.", 403);
  }
  const existing = await getKeyRecord(env, email);
  if (existing) {
    return err("already_claimed", "You already claimed a key. Ask the admin to reset it if you lost it.", 409);
  }
  const key = randomKey();
  await kvPutJSON(env, "keyhash:" + email, {
    hash: await sha256Hex(key),
    prefix: key.slice(0, 8),
    created_at: new Date().toISOString(),
  });
  return json({
    ok: true,
    email,
    key,
    note: "This key is shown once. Save it somewhere safe — it will not be shown again. Use it as an Authorization: Bearer header.",
  });
}

async function handleAdminRiders(request, env) {
  if (!env.CROWN_KV) return err("store_unavailable", "The board store is not configured on this deployment.", 503);
  if (!(await authAdmin(request, env))) return err("unauthorized", "A valid admin key is required.", 401);
  if (request.method === "GET") {
    const riders = await getRiders(env);
    const out = [];
    for (const r of riders) {
      const rec = await getRider(env, r.email);
      const keyRec = await getKeyRecord(env, r.email);
      out.push({
        email: r.email,
        name: (rec && rec.name) || r.name,
        joined_at: r.joined_at,
        baseline_status: rec && rec.baseline ? "captured" : "awaiting",
        key_claimed: Boolean(keyRec),
        key_prefix: keyRec ? keyRec.prefix : null,
      });
    }
    return json({ riders: out });
  }
  if (request.method !== "POST") return err("method_not_allowed", "GET or POST only.", 405);
  let body = null;
  try { body = await request.json(); } catch (e) { return err("bad_request", "Send a JSON object.", 400); }
  if (!body || typeof body !== "object") return err("bad_request", "Send a JSON object.", 400);
  const action = body.action;
  const email = normEmail(body.email);
  if (!isEmail(email)) return err("bad_request", "A valid email is required.", 400);
  const riders = await getRiders(env);

  if (action === "add") {
    if (riders.some((r) => normEmail(r.email) === email)) {
      return err("already_exists", "That email is already on the allowlist.", 409);
    }
    const name = typeof body.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 80)
      : email.split("@")[0];
    riders.push({ email, name, joined_at: new Date().toISOString() });
    await kvPutJSON(env, "riders", riders);
    await kvPutJSON(env, "rider:" + email, { email, name, baseline: null, baseline_captured_at: null });
    return json({ ok: true, email, name });
  }
  if (action === "remove") {
    const kept = riders.filter((r) => normEmail(r.email) !== email);
    if (kept.length === riders.length) return err("not_found", "That email is not on the allowlist.", 404);
    await kvPutJSON(env, "riders", kept);
    await env.CROWN_KV.delete("rider:" + email);
    await env.CROWN_KV.delete("keyhash:" + email);
    await env.CROWN_KV.delete("arc:" + email);
    await env.CROWN_KV.delete("history:" + email);
    await env.CROWN_KV.delete("index:" + email);
    for (const k of await kvListAll(env, "metrics:" + email + ":")) {
      await env.CROWN_KV.delete(k.name);
    }
    for (const k of await kvListAll(env, "daily:" + email + ":")) {
      await env.CROWN_KV.delete(k.name);
    }
    return json({ ok: true, removed: email });
  }
  if (action === "reset-key") {
    await env.CROWN_KV.delete("keyhash:" + email);
    return json({ ok: true, reset: "key", email });
  }
  if (action === "reset-baseline") {
    const rec = await getRider(env, email);
    if (!rec) return err("not_found", "That email is not on the allowlist.", 404);
    rec.baseline = null;
    rec.baseline_captured_at = null;
    rec.baseline_weekly_miles = null;
    rec.baseline_weekly_miles_captured_at = null;
    await kvPutJSON(env, "rider:" + email, rec);
    return json({ ok: true, reset: "baseline", email });
  }
  if (action === "set-baseline") {
    const rec = await getRider(env, email);
    if (!rec) return err("not_found", "That email is not on the allowlist.", 404);
    const b = body.baseline || {};
    const baseline = {
      eftp: num(b.eftp),
      ctl: num(b.ctl),
      best5min: num(b.best5min),
      long_ride_km: num(b.long_ride_km),
      long_ride_name: typeof b.long_ride_name === "string" ? b.long_ride_name.slice(0, 120) : null,
      long_ride_date: typeof b.long_ride_date === "string" ? b.long_ride_date.slice(0, 10) : null,
    };
    if (!baseline.eftp || baseline.eftp <= 0 || baseline.ctl === null || baseline.ctl < 0
      || !baseline.best5min || baseline.best5min <= 0
      || !baseline.long_ride_km || baseline.long_ride_km <= 0) {
      return err("bad_request", "baseline needs positive eftp, best5min, long_ride_km and ctl 0 or higher.", 400);
    }
    rec.baseline = baseline;
    rec.baseline_captured_at = new Date().toISOString();
    const bwm = num(b.baseline_weekly_miles);
    if (bwm !== null && bwm > 0) {
      rec.baseline_weekly_miles = bwm;
      rec.baseline_weekly_miles_captured_at = new Date().toISOString();
    }
    await kvPutJSON(env, "rider:" + email, rec);
    return json({ ok: true, email, baseline });
  }
  return err("bad_request", 'action must be "add", "remove", "reset-key", "reset-baseline", or "set-baseline".', 400);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function onRequest(context) {
  const { request, env, params } = context;
  const route = params && params.route ? String(params.route) : "";
  const method = request.method;

  if (!route) {
    return json({
      board: "The Crown — challenge board API",
      board_url: BOARD_URL,
      challenge_start: CHALLENGE_START,
      arc_end: ARC_END,
      routes: {
        "GET /api/board": "Standings for all three tracks plus the Crown total.",
        "GET /api/history": "Points history per rider — every metrics post and why points moved.",
        "GET /api/rules": "The scoring rules, verbatim.",
        "GET /api/get-started": "Prerequisites checklist and the paste-in agent prompt.",
        "GET /api/me": "Your signed-in email, from Cloudflare Access.",
        "POST /api/metrics": "Post flat weekly, monthly, or arc metrics (per-rider Bearer key).",
        "POST /api/baseline": "Post your baseline once (per-rider Bearer key).",
        "POST /api/claim-key": "Claim your per-rider API key (signed in via Cloudflare Access).",
        "GET/POST /api/admin-riders": "Manage the allowlist (admin key).",
      },
    });
  }

  if (route === "rules" && method === "GET") return json(RULES);

  if (route === "get-started" && method === "GET") {
    return json({
      board_url: BOARD_URL,
      challenge_start: CHALLENGE_START,
      arc_end: ARC_END,
      prerequisites: PREREQUISITES,
      agent_prompt: buildAgentPrompt(),
      note: "The prompt is generated from the live board config, so its URLs and endpoints always match the API as deployed.",
    });
  }

  if (route === "me" && method === "GET") {
    const email = await accessEmail(request, env);
    if (!email) return err("not_authenticated", "Sign in at " + BOARD_URL + " first.", 401);
    return json({ email });
  }

  if (route === "board" && method === "GET") return handleBoard(request, env);
  if (route === "history" && method === "GET") return handleHistory(request, env);
  if (route === "metrics" && method === "POST") return handleMetrics(request, env);
  if (route === "baseline" && method === "POST") return handleBaseline(request, env);
  if (route === "claim-key") return handleClaimKey(request, env);
  if (route === "admin-riders") return handleAdminRiders(request, env);

  return err("not_found", "Unknown API route: /api/" + route + ".", 404);
}
