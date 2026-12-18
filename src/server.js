/* HTTP server.
 *
 * Deliberately not Next.js. The prototype Andrew signed off is ~700 lines of
 * working vanilla JS; re-expressing it in React would buy nothing for a screen
 * that displays numbers on a wall, and would add a build step, a framework and
 * a few hundred packages to something one person has to keep running. So: a
 * small Express app that serves the approved markup and a JSON API behind it.
 *
 * Three surfaces, three levels of access:
 *   /tv/:token   no login, code names only, protected by being unguessable
 *   /me          email sign-in, one person's own figures
 *   /admin       restricted list, everything
 */

import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { monthly, forEmployee, ytd } from "./calc.js";
import { boardView, reportView, adminView } from "./views.js";
import { query, loadEnv, safeTarget, hasColumn, pointNote, withTransaction } from "./db.js";
import { writeTip, tipsEnabled } from "./tip-writer.js";
import { matchableRoster, likelyDuplicates, mergeEmployees } from "./roster.js";
import { createScheduler } from "./scheduler.js";
import { registerJobs } from "./jobs.js";
import {
  configured as ctConfigured, writingEnabled as ctWriting, status as ctStatus,
  taskLevels as ctLevels, listBoards as ctBoards, findUser as ctFindUser,
  listLabels as ctLabels, findLabel as ctFindLabel
} from "./connecteam.js";
import { syncDiscipline } from "./sync/discipline.js";
import { writeUpPdf, writeUpFilename, noticeData } from "./writeup.js";
import { mountAdminPages } from "./admin-pages.js";
import { mountConnecteamChat } from "./sync/connecteam-chat.js";
import { mountPhotos } from "./photos.js";
import { mountCrewTasks } from "./crew-tasks.js";
import { mountCrewSocial } from "./crew-social.js";
import { mountWriteupSigning } from "./writeup-sign.js";
import { mountRulesSheet } from "./rules-sheet.js";
import { mountSchedule } from "./schedule.js";
import { mountReviewAsk } from "./review-ask.js";
import { mountReviewsPage } from "./reviews-page.js";
import { mountCrewMonths, employedRange, inRange, monthName } from "./crew-months.js";
import { mountSignedForms } from "./signed-forms.js";
import { mountCrewLogin } from "./crew-login.js";
import { lockedPeriods, refuseIfLocked, setLock } from "./locks.js";
import { chromePath } from "../hr/make-fillable.mjs";
import { issueLoginToken, consumeLoginToken, peekLoginToken, INVITE_MINUTES, sessionFor, endSession,
         readCookie, setSessionCookie, clearSessionCookie, isAdmin,
         adminConfigured, adminLoginAllowed, checkAdminPassword,
         setAdminCookie, clearAdminCookie, isAdminRequest, safeEqual } from "./auth.js";
import { verifyDelivery } from "./moveitpro.js";
import { handleEvent, handleJob } from "./sync/mip-relay.js";
import { rawGet as mipRawGet } from "./sync/mip-revenue.js";
import { createLead, keyOk, relayKey } from "./sync/lead-intake.js";
import { sendSignInLink, sendInvite, sendingEnabled, mailStatus, mailConfigured } from "./mail.js";

loadEnv();

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);                   // Render terminates TLS in front of us
/* MoveitPro signs the RAW bytes it sends, so this one route has to see them
   before anything parses and re-serialises them. Mounted ahead of the JSON
   parser for that reason and no other. */
app.post("/api/hooks/moveitpro",
  express.raw({ type: "*/*", limit: "512kb" }),
  (req, res) => handleMipDelivery(req, res));

app.use(express.json({ limit: "256kb" }));

/* Anything served over https is public, whatever NODE_ENV says. That is the
   test for "is this reachable by strangers", and every default below keys off
   it rather than off a variable someone has to remember to set. */
const PUBLIC = /^https:/.test(process.env.PUBLIC_URL ?? "") || process.env.NODE_ENV === "production";

/* The TV URL carries a token instead of a login. Long and random, set once.
   In public there is no fallback token: an unset TV_TOKEN means no board. */
const TV_TOKEN = process.env.TV_TOKEN || (PUBLIC ? null : "dev-only-token");
const tvTokenOk = t => Boolean(TV_TOKEN) && t === TV_TOKEN;

/* Which deploy is running. The TV only ever re-fetches its numbers, never the
   page, so a change to the board's layout or wording would sit unseen on the
   wall until someone reloaded it by hand. The board checks this each minute
   and reloads itself when it changes. Render sets RENDER_GIT_COMMIT; anywhere
   else the start time does the same job. */
const BUILD = process.env.RENDER_GIT_COMMIT || `start-${Date.now()}`;

/* Reports by id exist only for local previewing. Public by default means OFF
   unless someone deliberately says "on" — the first deploy had this backwards. */
const PREVIEWING = PUBLIC
  ? process.env.ALLOW_REPORT_PREVIEW === "on"
  : process.env.ALLOW_REPORT_PREVIEW !== "off";

/* ------------------------------------------------------------ admin gate ---- */

const clientIp = req => req.ip || req.socket.remoteAddress || "?";

app.post("/api/admin/login", (req, res) => {
  if (!adminConfigured()) {
    return res.status(503).json({ error: "admin sign-in is not set up — ADMIN_PASSWORD is missing" });
  }
  const ip = clientIp(req);
  if (!adminLoginAllowed(ip)) {
    return res.status(429).json({ error: "too many attempts — wait fifteen minutes and try again" });
  }
  if (!checkAdminPassword(req.body?.password, ip)) {
    return res.status(401).json({ error: "that password is not right" });
  }
  setAdminCookie(res, { secure: PUBLIC });
  res.json({ ok: true });
});

app.post("/api/admin/logout", (_req, res) => {
  clearAdminCookie(res);
  res.json({ ok: true });
});

app.get("/api/admin/whoami", (req, res) => {
  res.json({ admin: isAdminRequest(req), configured: adminConfigured() });
});

/* Everything else under /api/admin is behind the gate. Registered before any
   admin route so nothing can be defined around it by accident. */
app.use("/api/admin", (req, res, next) => {
  if (isAdminRequest(req)) return next();
  if (!adminConfigured()) {
    return res.status(503).json({ error: "admin is locked — ADMIN_PASSWORD is not set" });
  }
  res.status(401).json({ error: "sign in to the admin panel first" });
});

/* The MoveitPro webhook receiver.
 *
 * Answers 2xx quickly and does the work after. MoveitPro retries seven times
 * on anything else and disables an endpoint that keeps failing, and the work
 * here involves two or three calls back to their own API — slow enough to trip
 * a delivery timeout and get us retried for something that actually succeeded.
 *
 * So: verify, acknowledge, then post. A failure after the 200 is logged and
 * the delivery is not retried, which is the right trade for a Discord notice.
 * The alternative is a channel that duplicates every message whenever their
 * API is slow.
 */
async function handleMipDelivery(req, res) {
  const secret = (process.env.MIP_WEBHOOK_SECRET || "").trim();
  const result = verifyDelivery(req.body, req.get("x-mip-signature"), secret);

  if (!result.ok) {
    /* 401, not 500: this is somebody else's request and the fault is theirs,
       unless it is ours, in which case retrying will not help either. */
    console.error("moveitpro webhook rejected:", result.why);
    return res.status(401).json({ error: result.why });
  }

  res.status(200).json({ received: true });

  handleEvent(result.event)
    .then(what => console.log("moveitpro:", what))
    .catch(e => console.error("moveitpro event failed:", result.event?.type, e.message));
}

/* ------------------------------------------------ report email webhook ---- */
/*
 * Retired 12 November 2026. Revenue comes from MoveitPro now, not from
 * SmartMoving's Revenue Forecast email. Answering 410 rather than nothing means
 * the Zap that still posts here shows a plain reason in its task history, which
 * is the cue to switch it off.
 */
app.post("/api/hooks/revenue-report", (_req, res) => {
  res.status(410).json({ error: "retired: revenue now comes from MoveitPro. Turn this Zap off." });
});

/* Which month are we showing? Defaults to now, overridable for testing. */
function askedPeriod(req) {
  const q = String(req.query.month ?? "");
  const m = q.match(/^(\d{4})-(\d{2})$/);
  if (m) return { year: +m[1], month: +m[2] };
  const d = new Date();
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(`${req.method} ${req.path} failed:`, e.message);
  res.status(500).json({ error: "something went wrong working that out" });
});

/* Meta lead ads, by way of Zapier, into MoveitPro.
 *
 * Zapier cannot sign a MoveitPro write, so it posts here with a shared key and
 * this signs and forwards. The key is the only thing guarding a write to their
 * CRM, so it is compared in constant time and the route says nothing useful
 * when it is wrong.
 *
 * Answers synchronously, unlike the MoveitPro webhook: Zapier shows the reply
 * in its own run history, and a lead that failed is something somebody needs
 * to see there rather than in a log nobody reads.
 */
app.post("/api/hooks/meta-lead", wrap(async (req, res) => {
  if (!relayKey()) return res.status(503).json({ error: "lead relay is not configured" });
  if (!keyOk(req.get("x-relay-key"))) return res.status(401).json({ error: "no" });

  try {
    const r = await createLead(req.body ?? {});
    /* The move date is logged and answered back deliberately. A lead sitting
       in MoveitPro with no date could mean the mapping never read one or that
       MoveitPro never stored it, and those have different fixes: this says
       which, in the log and in the zap's own run history. */
    console.log(`meta lead: ${r.name} → ${r.id}` +
      (r.moveDate ? ` moving ${r.moveDate}` : "") +
      (r.replayed ? " (replay)" : "") +
      (r.estimate ? ` estimate #${r.estimate}` : "") +
      (r.warnings.length ? ` [${r.warnings.join(", ")}]` : ""));
    return res.json({ ok: true, lead_id: r.id, move_date: r.moveDate,
                      replayed: r.replayed, estimate: r.estimate, warnings: r.warnings });
  } catch (e) {
    console.error("meta lead failed:", e.message);
    /* Zapier retries on 5xx and gives up on 4xx, which is the right split:
       a malformed lead will not get better, an outage might. */
    return res.status(e.status === 422 ? 422 : (e.status >= 500 ? 502 : 400))
      .json({ error: e.message });
  }
}));

/* ------------------------------------------------------------ the board ---- */

app.get("/api/board/:token", wrap(async (req, res) => {
  if (!tvTokenOk(req.params.token)) return res.status(404).json({ error: "not found" });
  const { year, month } = askedPeriod(req);
  res.set("cache-control", "no-store");
  const [m, y] = await Promise.all([monthly(year, month), ytd(year, month)]);
  res.json({ ...boardView(m, y), learning: await learningPage(), version: BUILD });
}));

/* What we are learning: the claims, and what to do differently.
 *
 * Andrew wanted the claims on the wall so "the crew knows where we have more
 * room for improvement", and wanted it not to read as a list of failures. So
 * the tip leads and the claim is the evidence behind it.
 *
 * Code names only. That is already the board's rule everywhere else and
 * Andrew restated it: "the mover's name should be private on the dashboard."
 * Six code names will not fit a row on a wall-mounted screen, so the row
 * carries the first three and a count of the rest.
 *
 * The pool is every claim that has a tip, not this month's. Andrew: "if there
 * are two claims in a month, the tip will change every day." Two claims would
 * empty a monthly page in two days, and a lesson from October is still a
 * lesson in December.
 */
async function learningPage() {
  const linked = await hasColumn("point_events", "claim_id");
  const withTips = tipsEnabled() && await hasColumn("claim_tips", "tip");

  /* Andrew, 6 November: "For claims can we include job numbers, dates,
     amounts, and the code names for the crew that was on the job?" So the
     page is the claims themselves, most recent first, and the tip that used
     to lead it is off until he has decided what it should say.
     Not filtered to a month: which month bears a claim is an accounting
     question, and the crew reading this want to know what has been going
     wrong lately. */
  const rows = (await query(
    `select c.id, c.job_number, c.amount::float8 as amount, c.reason,
            to_char(c.occurred_on, 'Mon DD') as on_day
            ${withTips ? ", t.tip" : ", null::text as tip"}
            ${linked ? `, coalesce((select array_agg(e.code_name order by e.code_name)
                                      from point_events pe
                                      join employees e on e.id = pe.employee_id
                                     where pe.claim_id = c.id), '{}') as crew`
                     : ", '{}'::text[] as crew"}
       from claims c
       ${withTips ? "left join claim_tips t on t.claim_id = c.id" : ""}
      order by c.occurred_on desc, c.id desc
      limit 12`)).rows;

  if (!rows.length) return { claims: [], total: 0 };

  const total = (await query(`select count(*)::int as n from claims`)).rows[0].n;

  return {
    claims: rows.map(c => ({
      reason: c.reason, amount: c.amount,
      job_number: c.job_number, on_day: c.on_day,
      /* Code names only, which is the board's rule and the one Andrew
         restated. All of them here rather than three and a count: this is a
         list now, not a headline, so a row has the width for them. */
      crew: c.crew ?? [],
      tip: c.tip ?? null
    })),
    total,
    tips_on: withTips
  };
}

/* ------------------------------------------------------------- sign in ---- */

const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`;

/**
 * Ask for a link.
 *
 * The reply is the same whether or not the address is on the roster. Otherwise
 * this page becomes a way to find out who works here, one address at a time.
 */
app.post("/api/auth/request", wrap(async (req, res) => {
  const said = { ok: true,
    message: "If that address is on the roster, a sign-in link is on its way." };

  if (!mailConfigured()) {
    return res.status(503).json({ error: "email is not configured yet" });
  }

  const issued = await issueLoginToken(req.body?.email, {
    ip: req.headers["x-forwarded-for"] || req.socket.remoteAddress
  });
  if (!issued) return res.json(said);          // deliberately indistinguishable

  try {
    await sendSignInLink({
      to: issued.employee.email,
      name: issued.employee.full_name,
      url: `${PUBLIC_URL}/auth/${issued.token}`,
      minutes: issued.expiresInMinutes
    });
  } catch (e) {
    console.error("could not send sign-in link:", e.message);
    return res.status(502).json({ error: "the email could not be sent just now" });
  }
  res.json(said);
}));

/** Opening the link shows a button; it does not sign anyone in.
 *
 * Mail scanners and link previews open links to check them. When opening was
 * enough to spend the link, they spent it first and the mover got "already
 * used" — see peekLoginToken. A scanner opens pages; it does not press
 * buttons, so the link is still there when the person taps. */
app.get("/auth/:token", wrap(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Robots-Tag", "noindex");
  if (!(await peekLoginToken(req.params.token))) {
    return res.redirect("/me?expired=1");
  }
  const action = `/auth/${encodeURIComponent(req.params.token)}`;
  res.type("html").send(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<script src="/static/fit.js"></script><meta name="robots" content="noindex"><title>Sign in · Operations Hub</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#100f0d;color:#c9c3b6;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px;box-sizing:border-box}
  .card{width:100%;max-width:380px;background:#1a1815;border:1px solid #2e2a24;border-radius:13px;
    padding:28px 24px;text-align:center}
  h1{margin:0 0 8px;color:#fff;font-size:22px;letter-spacing:.06em;text-transform:uppercase}
  p{margin:0 0 22px;font-size:15px;line-height:1.5}
  button{width:100%;border:0;border-radius:9px;background:#f0762e;color:#1a0e05;font-size:17px;
    font-weight:700;padding:15px;cursor:pointer}
</style></head>
<body><form class="card" method="post" action="${action}">
  <h1>Operations Hub</h1>
  <p>Tap the button to open your page on this phone.</p>
  <button type="submit">Sign me in</button>
</form></body></html>`);
}));

/** Spend the link, start a session, land on the report. */
app.post("/auth/:token", wrap(async (req, res) => {
  const session = await consumeLoginToken(req.params.token, {
    userAgent: req.headers["user-agent"]
  });
  if (!session) {
    return res.redirect(303, "/me?expired=1");
  }
  setSessionCookie(res, session.token, { secure: PUBLIC_URL.startsWith("https") });
  /* First time in (no password yet): set one up, and Face ID, before the report. */
  const hasLogin = await hasColumn("crew_logins", "password_hash") && (await query(
    `select 1 from crew_logins where employee_id = $1 and password_hash is not null`, [session.employeeId])).rowCount;
  res.redirect(303, hasLogin ? "/me?fresh=1" : "/account?first=1");
}));

app.post("/api/auth/logout", wrap(async (req, res) => {
  await endSession(readCookie(req));
  clearSessionCookie(res);
  res.json({ ok: true });
}));

/* ----------------------------------------------------------- my report ---- */

/** Who is asking? The cookie decides — never the URL. */
async function currentEmployee(req) {
  return sessionFor(readCookie(req));
}

/* Before /api/me/:employeeId, which would otherwise take /api/me/tasks and
   /api/me/push as if "tasks" were an employee (3 Dec). */
mountCrewTasks(app, wrap, { isAdminRequest, previewing: PREVIEWING }); // tasks from the office, on the crew's own page
mountCrewSocial(app, wrap, { isAdminRequest, previewing: PREVIEWING });                         // the company's posts to like, comment on and share (18 Dec)
mountWriteupSigning(app, wrap, { isAdminRequest }); // write-ups sent to sign on the crew's own page (10 Dec)
mountSchedule(app, wrap, { previewing: PREVIEWING }); // the dispatch schedule: admin page and each mover's own jobs (8 Dec)
mountReviewAsk(app, wrap);                         // Ask for a review on today's job: the brain makes the link (16 Dec)
mountCrewMonths(app, wrap, { currentEmployee, root, isAdminRequest, previewing: PREVIEWING }); // the board and rules for any month a mover worked here (#138, 17 Dec)

/* A mover sees only the months they worked here (#138): anything else is refused,
   and the report says which months those are, for the month switcher. */
async function myMonths(me, year, month, res) {
  const range = await employedRange(me.id), ym = `${year}-${String(month).padStart(2, "0")}`;
  if (inRange(range, ym)) return range;
  res.status(403).json({ error: `You can see ${monthName(range.from)}${range.to !== range.from ? ` to ${monthName(range.to)}` : ""}, the months you worked here.`,
                         employed_from: range.from, employed_to: range.to });
  return null;
}

app.get("/api/me", wrap(async (req, res) => {
  const me = await currentEmployee(req);
  if (!me) return res.status(401).json({ error: "not signed in" });
  const { year, month } = askedPeriod(req);
  const range = await myMonths(me, year, month, res); if (!range) return;
  const [detail, y] = await Promise.all([forEmployee(year, month, me.id), ytd(year, month)]);
  if (!detail) return res.status(404).json({ error: "no report for you this month" });
  res.json({ ...reportView(detail, y), employed_from: range.from, employed_to: range.to });
}));

/**
 * By id — the preview route, for looking at any report before sign-in exists.
 * It answers only while previewing is switched on, and a real session always
 * overrides the id in the URL so a signed-in mover cannot read someone else's.
 */
app.get("/api/me/:employeeId", wrap(async (req, res) => {
  /* A signed-in admin may open anyone's report — Andrew needs to see what
     each person sees. A mover's own session still pins them to their own. */
  const admin = isAdminRequest(req);
  const me = admin ? null : await currentEmployee(req);
  if (!me && !admin && !PREVIEWING) return res.status(401).json({ error: "not signed in" });

  const id = me ? me.id : req.params.employeeId;
  const { year, month } = askedPeriod(req);
  const range = me ? await myMonths(me, year, month, res) : await employedRange(id); if (!range) return;
  const [detail, y] = await Promise.all([forEmployee(year, month, id), ytd(year, month)]);
  if (!detail) return res.status(404).json({ error: "no report for that person this month" });
  res.json({ ...reportView(detail, y), employed_from: range.from, employed_to: range.to });
}));

/* --------------------------------------------------------------- admin ---- */

/* the brain's points approvals (late trucks, late clock-ins, never clocked in), decided here too (Andrew, 1 Dec) */
app.get("/api/admin/brain-approvals", wrap(async (_req, res) => {
  const { pendingPointApprovals } = await import("./brain-approvals.js");
  res.json(await pendingPointApprovals());
}));
app.post("/api/admin/brain-approvals/:id", wrap(async (req, res) => {
  const { decidePointApproval } = await import("./brain-approvals.js");
  const choice = req.body?.choice == null ? null : String(req.body.choice).slice(0, 20);
  try { res.json(await decidePointApproval(req.params.id, req.body?.yes === true, undefined, choice)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

app.get("/api/admin/summary", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  res.json(adminView(await monthly(year, month)));
}));

/* Year to date, for the admin panel's YTD view. Month by month, added up. */
app.get("/api/admin/ytd", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  res.json(await ytd(year, month));
}));

/*
 * Completed revenue, entered by hand.
 *
 * MoveitPro's closed-out job bills are the source (sync/mip-revenue.js). A
 * figure entered here is recorded as manual and holds against that read until
 * somebody enters another one: October 2026 is held at Andrew's $205,000 this
 * way while the two-system month is settled.
 */
app.get("/api/admin/revenue", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  const period = `${year}-${String(month).padStart(2, "0")}-01`;
  const r = await query(
    `select completed_revenue::float8 as revenue, completed_jobs, source, captured_at
       from revenue_snapshots where period = $1::date
      order by captured_at desc limit 10`, [period]);
  res.json({ period, current: r.rows[0] ?? null, history: r.rows });
}));

/* Post bookings the relay missed.
 *
 * 12 November: MoveitPro's daily API allowance ran out, the relay could not
 * fetch #11602 and three others when their booking events arrived, and they
 * never reached dispatch-updates. MoveitPro shows deliveries but cannot resend
 * one, so this is the resend: give it estimate numbers, it finds their jobs and
 * runs each through the same handler a live booking event uses.
 *
 * It only posts a job the relay has no record of, so running it twice, or on a
 * job that did post, says "already posted" instead of posting again.
 */
app.post("/api/admin/mip/replay", wrap(async (req, res) => {
  const wanted = [...new Set((Array.isArray(req.body?.estimates) ? req.body.estimates : [])
    .map(n => String(n).replace(/^#/, "").trim()).filter(n => /^\d{3,7}$/.test(n)))];
  if (!wanted.length || wanted.length > 20) {
    return res.status(400).json({ error: "send 1 to 20 estimate numbers, e.g. {\"estimates\": [11602]}" });
  }

  /* estimates from the last 60 days, one or two pages, to turn numbers into ids */
  const since = new Date(Date.now() - 60 * 864e5).toISOString();
  const estimates = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const r = await mipRawGet(`/v1/estimates?limit=100&created_after=${encodeURIComponent(since)}` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""));
    estimates.push(...(r?.data ?? []));
    cursor = r?.next_cursor ?? r?.pagination?.next_cursor ?? "";
    if (!cursor) break;
  }

  const results = [];
  for (const n of wanted) {
    const est = estimates.find(e => String(e.estimate_number) === n);
    if (!est) { results.push({ estimate: n, result: "no estimate with that number in the last 60 days" }); continue; }
    const jobs = (await mipRawGet(`/v1/jobs?limit=20&estimate_id=${est.id}`))?.data ?? [];
    if (!jobs.length) { results.push({ estimate: n, result: "the estimate has no job yet (not booked)" }); continue; }
    for (const job of jobs) {
      const known = (await query(`select 1 from mip_jobs where job_id = $1`, [job.id])).rowCount;
      if (known) { results.push({ estimate: n, job: job.id, result: "already posted" }); continue; }
      try {
        results.push({ estimate: n, job: job.id, result: await handleJob({ record_id: job.id, type: "job.created" }) });
      } catch (e) {
        results.push({ estimate: n, job: job.id, result: `failed: ${e.message}` });
      }
    }
  }
  res.json({ results });
}));

app.post("/api/admin/revenue", wrap(async (req, res) => {
  const { period, completed_revenue, completed_jobs } = req.body ?? {};
  if (!/^\d{4}-\d{2}-01$/.test(String(period))) {
    return res.status(400).json({ error: "period must be the first of a month, e.g. 2026-09-01" });
  }
  const rev = Number(completed_revenue);
  if (!Number.isFinite(rev) || rev < 0) {
    return res.status(400).json({ error: "completed revenue must be a positive number" });
  }
  if (await refuseIfLocked(res, period)) return;
  const jobs = completed_jobs === "" || completed_jobs == null ? null : Math.round(Number(completed_jobs));
  const r = await query(
    `insert into revenue_snapshots (period, completed_revenue, completed_jobs, source)
     values ($1, $2, $3, 'manual')
     returning period, completed_revenue::float8 as revenue, completed_jobs, source, captured_at`,
    [period, rev, Number.isFinite(jobs) ? jobs : null]);
  res.status(201).json(r.rows[0]);
}));

/* Everyone still working, plus anyone who gave notice and left this month —
   they stay until the month is over so their hours and reviews can still be
   recorded against the month they worked. */
app.get("/api/admin/roster", wrap(async (_req, res) => {
  const r = await query(
    `select id, code_name, full_name, status, sm_crew_id, email, is_mover, ended_on
       from employees
      where is_mover
        and (status not in ('left', 'no_notice')
             or ended_on >= date_trunc('month', current_date)::date)
      order by code_name`);
  res.json(r.rows);
}));

/* Two accounts, one person.
 *
 * Andrew, 21 October: "Landon has two accounts in revenue dashboard." Nothing
 * here changes anything — it says who looks like a duplicate and what each row
 * is holding, so whoever merges them can see which account the crew actually
 * know and what will move. The merge itself is the route below.
 *
 * Counted rather than summarised: a row with the points on it and a row with
 * the hours on it is the exact shape of this fault, and seeing that is what
 * tells you it is one person rather than two.
 */
app.get("/api/admin/duplicates", wrap(async (_req, res) => {
  const merged = await hasColumn("employees", "merged_into")
    ? "e.merged_into" : "null::uuid as merged_into";
  const jobsWorked = await hasColumn("job_crew", "job_ref")
    ? "(select count(distinct (jc.source, jc.job_ref)) from job_crew jc where jc.employee_id = e.id)::int"
    : `(select count(*) from sm_job_crew jc
         where e.sm_crew_id is not null and jc.sm_crew_id = e.sm_crew_id)::int`;
  const r = await query(
    `select e.id, e.code_name, e.full_name, e.email, e.sm_crew_id, e.status,
            e.is_mover, ${merged},
            to_char(e.created_at, 'YYYY-MM-DD') as created_on,
            (select count(*) from point_events pe where pe.employee_id = e.id)::int as points,
            (select count(*) from review_credits rc where rc.employee_id = e.id)::int as reviews,
            (select count(*) from adjustments a where a.employee_id = e.id)::int as adjustments,
            (select coalesce(sum(h.hours), 0) from hours h where h.employee_id = e.id)::float8 as hours,
            (select count(*) from sign_ins si where si.employee_id = e.id)::int as sign_ins,
            ${jobsWorked} as jobs
       from employees e
      order by e.code_name`);

  /* Which one to keep, suggested and nothing more. The account with the most
     recorded against it is the one whose code name is on the wall and in
     everybody's head; a tie goes to whichever existed first. */
  const weight = p => p.points + p.reviews + p.adjustments + p.sign_ins + p.jobs +
    (p.hours > 0 ? 1 : 0);
  const groups = likelyDuplicates(r.rows).map(g => ({
    ...g,
    suggest_keep: [...g.people].sort((a, b) =>
      weight(b) - weight(a) || String(a.created_on).localeCompare(String(b.created_on)))[0].id
  }));
  res.json(groups);
}));

/* job number -> the crew who worked it. This is the lookup that makes logging
   a review two fields and a tap. */
app.get("/api/admin/job/:jobNumber", wrap(async (req, res) => {
  /* job_crew holds MoveitPro's crews and the SmartMoving history copied into
     it. The old tables are only read until migration 021 has been run, because
     Render deploys before anyone runs a migration. A move over several days
     shares one estimate number, so its crew is everyone who worked any day of
     it; when both systems know a number, MoveitPro's answer is the one used. */
  const r = await hasColumn("job_crew", "job_ref")
    ? await query(
        `select jc.source, jc.job_number, min(jc.service_date) as service_date,
                max(jc.completed_at) as completed_at, e.id, e.code_name, e.full_name
           from job_crew jc
           join employees e on e.id = jc.employee_id
          where jc.job_number = $1
          group by jc.source, jc.job_number, e.id, e.code_name, e.full_name
          order by e.full_name`, [req.params.jobNumber])
    : await query(
        `select 'smartmoving' as source, j.job_number, j.service_date, j.completed_at,
                e.id, e.code_name, e.full_name
           from sm_jobs j
           join sm_job_crew jc on jc.job_id = j.job_id
           join employees e    on e.sm_crew_id = jc.sm_crew_id
          where j.job_number = $1
          order by e.full_name`, [req.params.jobNumber]);
  if (r.rows.some(x => x.source === "moveitpro")) r.rows = r.rows.filter(x => x.source === "moveitpro");

  if (!r.rows.length) {
    return res.json({ job_number: req.params.jobNumber, found: false, crew: [],
      note: "no crew on that job in MoveitPro yet, pick the crew by hand" });
  }
  res.json({
    job_number: r.rows[0].job_number,
    service_date: r.rows[0].service_date,
    completed_at: r.rows[0].completed_at,
    found: true,
    crew: r.rows.map(x => ({ id: x.id, code_name: x.code_name, full_name: x.full_name }))
  });
}));

app.get("/api/admin/reviews", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  const period = `${year}-${String(month).padStart(2, "0")}-01`;
  const r = await query(
    `select r.id, to_char(r.occurred_on, 'YYYY-MM-DD') as occurred_on, r.job_number, r.customer_name, r.source,
            r.has_photo, r.points,
            coalesce(json_agg(json_build_object('id', e.id, 'code_name', e.code_name,
                     'full_name', e.full_name) order by e.full_name)
                     filter (where e.id is not null), '[]') as crew
       from reviews r
       left join review_credits rc on rc.review_id = r.id
       left join employees e on e.id = rc.employee_id
      where date_trunc('month', r.occurred_on) = $1::date
      group by r.id
      order by r.occurred_on desc, r.id desc`, [period]);
  res.json(r.rows);
}));

/* Send the crew their first sign-in links.
 *
 * This lives in the server rather than a script because the Resend key does.
 * Running it from a laptop meant sending with whatever key happened to be in
 * a local .env, which on 8 October was a stale one — so the only honest place
 * for it is inside the deployment that holds the real credentials.
 *
 * Dry run unless asked. Sixteen people get told about their pay in one go, so
 * it answers "who would this write to" before it answers anything else.
 *
 * Left out: anyone without an email, and anyone not active. Andrew, 8 October:
 * not Aaron Schwark and not Blade Williams, who left without notice.
 */
app.post("/api/admin/invite", wrap(async (req, res) => {
  const send = req.body?.send === true;
  const only = Array.isArray(req.body?.only) ? new Set(req.body.only) : null;

  const roster = await query(
    `select full_name, email from employees
      where is_mover and status = 'active' and coalesce(email,'') <> ''
      order by full_name`);
  const people = roster.rows.filter(p => !only || only.has(p.full_name));

  const skipped = (await query(
    `select full_name, status from employees
      where is_mover and (status <> 'active' or coalesce(email,'') = '')
      order by full_name`)).rows;

  if (!send) {
    return res.json({ dryRun: true, mail: mailStatus(), sending: sendingEnabled(),
                      would_write_to: people, left_out: skipped });
  }
  if (!sendingEnabled()) {
    return res.status(409).json({ error: "SEND_EMAILS is not 'on' — nothing would leave" });
  }

  const sent = [], failed = [];
  for (const p of people) {
    try {
      const issued = await issueLoginToken(p.email, { minutes: INVITE_MINUTES });
      if (!issued) { failed.push({ name: p.full_name, why: "no sign-in allowed for that address" }); continue; }
      await sendInvite({
        to: issued.employee.email,
        name: issued.employee.full_name,
        url: `${PUBLIC_URL}/auth/${issued.token}`,
        minutes: issued.expiresInMinutes,
        base: PUBLIC_URL
      });
      sent.push(p.full_name);
    } catch (e) {
      failed.push({ name: p.full_name, why: e.message });
    }
  }
  res.json({ sent: sent.length, failed: failed.length, sent_to: sent, failures: failed });
}));

app.post("/api/admin/reviews", wrap(async (req, res) => {
  const { occurred_on, job_number, customer_name, source, has_photo, crew } = req.body ?? {};
  if (!Array.isArray(crew) || !crew.length) {
    return res.status(400).json({ error: "a review needs at least one mover credited to it" });
  }
  if (await refuseIfLocked(res, occurred_on)) return;
  const points = has_photo ? 3 : 1;
  const ins = await query(
    `insert into reviews (occurred_on, job_number, customer_name, source, has_photo, points, recorded_by)
     values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [occurred_on || new Date(), job_number || null, customer_name || null,
     source || null, !!has_photo, points, req.body.recorded_by || "admin"]);

  const id = ins.rows[0].id;
  for (const employeeId of crew) {
    await query(`insert into review_credits (review_id, employee_id) values ($1,$2)
                 on conflict do nothing`, [id, employeeId]);
  }
  res.status(201).json({ id, points, credited: crew.length });
}));

app.delete("/api/admin/reviews/:id", wrap(async (req, res) => {
  const row = (await query(`select recorded_by, to_char(occurred_on,'YYYY-MM-DD') as occurred_on from reviews where id = $1`, [req.params.id])).rows[0];
  if (!row) return res.status(404).json({ error: "that review is already gone" });
  if (await refuseIfLocked(res, row.occurred_on)) return;
  /* the log is read back every half hour, so a removal here would not stick */
  if (row.recorded_by === "review-log" && process.env.REVIEW_SHEET_ID) {
    return res.status(409).json({ error: "this came from the Review Log sheet — " +
      "remove the row there, then run the reviews job for that month under " +
      "Background jobs. Only the current month rebuilds on its own." });
  }
  await query(`delete from reviews where id = $1`, [req.params.id]);
  res.status(204).end();
}));

/* claims, adjustments and hours all follow the same shape */
/* A claim, and in one go the points it costs the crew who were on the job.
 *
 * Andrew, 3 November: six people on a job meant seven separate actions, with
 * the job number and the note retyped each time. "Maybe if I could just select
 * here and it automatically adds it over here with the reason and adds it as a
 * claim."
 *
 * One transaction, because a claim that docked three of six people and then
 * failed is worse than one that did not happen: the pool has moved, half the
 * crew are carrying points, and nothing on any screen says so.
 */
app.post("/api/admin/claims", wrap(async (req, res) => {
  const { occurred_on, resolved_on, job_number, reason, amount } = req.body ?? {};
  if (!(Number(amount) > 0)) return res.status(400).json({ error: "amount must be greater than zero" });
  if (await refuseIfLocked(res, occurred_on, resolved_on || occurred_on)) return;

  const crew = Array.isArray(req.body?.crew) ? req.body.crew.filter(Boolean) : [];
  /* -3 is what every claim has cost a person so far, so it is the default
     rather than a rule. A claim with nobody on it is allowed and normal: the
     pool still takes the hit when the crew is not yet known. */
  const delta = Number.isInteger(req.body?.delta) && req.body.delta < 0 ? req.body.delta : -3;

  const linkable = crew.length && await hasColumn("point_events", "claim_id");
  const dated = await hasColumn("claims", "resolved_on");
  const noteable = await hasColumn("point_events", "note");

  const out = await withTransaction(async c => {
    const claim = (await c.query(
      `insert into claims (occurred_on, job_number, reason, amount, recorded_by
                          ${dated ? ", resolved_on" : ""})
       values ($1,$2,$3,$4,$5${dated ? ",$6" : ""}) returning id`,
      [occurred_on || new Date(), job_number || null, reason || "Claim", amount,
       req.body.recorded_by || "admin",
       /* The month a claim counts in is the date typed on the form.
          Andrew, 13 November: "whatever date that I put here, I want that to
          be the date that it applies to". This used to default to today, so a
          claim dated 31 October and entered on 9 November counted in November
          while the form had been filled in on the October view. He will
          normally type the day the claim is filed with us. */
       ...(dated ? [resolved_on || occurred_on || new Date()] : [])])).rows[0];

    /* The deduction is dated to the job, not to the settlement. Who pays for a
       claim is a question about the pool; when somebody was careless is a
       question about their record, and that was the day of the job. */
    for (const employee_id of crew) {
      await c.query(
        `insert into point_events (employee_id, occurred_on, delta, reason, job_number,
                                   recorded_by${noteable ? ", note" : ""}${linkable ? ", claim_id" : ""})
         values ($1,$2,$3,$4,$5,$6${noteable ? ",$7" : ""}${linkable ? `,$${noteable ? 8 : 7}` : ""})`,
        [employee_id, occurred_on || new Date(), delta, "Claim", job_number || null,
         req.body.recorded_by || "admin",
         ...(noteable ? [String(reason ?? "").trim().slice(0, 300) || null] : []),
         ...(linkable ? [claim.id] : [])]);
    }
    return claim;
  });

  /* The lesson, written now rather than each morning, so the wording stays put
     and can be read before it reaches a screen in the break room. Outside the
     transaction and never fatal: a claim that recorded correctly must not fail
     because the board would have been one sentence short. */
  let tip = null, tipSource = "off";
  if (tipsEnabled() && await hasColumn("claim_tips", "tip")) {
    ({ tip, source: tipSource } = await writeTip({ reason, note: reason }));
    if (tip) {
      await query(
        `insert into claim_tips (claim_id, tip) values ($1,$2)
         on conflict (claim_id) do nothing`, [out.id, tip]).catch(e =>
        console.warn(`claim ${out.id} recorded, tip not stored: ${e.message}`));
    }
  }

  /* Returned so the form can show it back straight away. Andrew has just
     typed the reason, so this is the one moment he can read the sentence and
     fix it with the incident still in his head. */
  res.status(201).json({ ...out, crew: crew.length, delta: crew.length ? delta : 0,
                         tip, tip_source: tipSource });
}));

/* Andrew's own words, over whatever was generated.
 *
 * A sentence going on a screen in front of the crew has to be correctable by
 * the person who has to stand behind it. edited_by is what makes it stick:
 * nothing generated ever overwrites a tip somebody chose.
 */
app.put("/api/admin/claims/:id/tip", wrap(async (req, res) => {
  if (!await hasColumn("claim_tips", "tip")) {
    return res.status(503).json({ error: "tips are not set up on this database yet" });
  }
  const tip = String(req.body?.tip ?? "").trim().slice(0, 400);
  if (!tip) return res.status(400).json({ error: "a tip cannot be empty" });

  const r = await query(
    `insert into claim_tips (claim_id, tip, edited_by, updated_at)
     values ($1, $2, $3, now())
     on conflict (claim_id) do update
        set tip = excluded.tip, edited_by = excluded.edited_by, updated_at = now()
     returning claim_id, tip, edited_by`,
    [req.params.id, tip, req.body?.edited_by || "admin"]);
  res.json(r.rows[0]);
}));

app.get("/api/admin/claims", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  const period = `${year}-${String(month).padStart(2, "0")}-01`;
  const dated = await hasColumn("claims", "resolved_on");
  const r = await query(
    /* Listed under the month that bears the cost, which is when it was
       resolved. The job date comes back too, because on a claim settled weeks
       later the two differ and the difference is the thing worth seeing.
       Named only once the column exists: the code reaches Render before the
       migration does, and a select naming a missing column fails outright. */
    dated
      ? `select id, to_char(occurred_on, 'YYYY-MM-DD') as occurred_on,
                to_char(resolved_on, 'YYYY-MM-DD') as resolved_on,
                job_number, reason, amount::float8 as amount, recorded_by
           from claims where date_trunc('month', resolved_on) = $1::date
          order by resolved_on desc, id desc`
      : `select id, to_char(occurred_on, 'YYYY-MM-DD') as occurred_on,
                null as resolved_on,
                job_number, reason, amount::float8 as amount, recorded_by
           from claims where date_trunc('month', occurred_on) = $1::date
          order by occurred_on desc, id desc`, [period]);
  res.json(r.rows);
}));

/* ids are bigserial; anything else is refused before it reaches the query */
const rowId = v => /^\d{1,18}$/.test(String(v)) ? String(v) : null;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.delete("/api/admin/claims/:id", wrap(async (req, res) => {
  const id = rowId(req.params.id);
  if (!id) return res.status(400).json({ error: "not a claim id" });
  const dated = await hasColumn("claims", "resolved_on");
  const c = (await query(`select to_char(occurred_on,'YYYY-MM-DD') as occurred_on,
                                 ${dated ? "to_char(resolved_on,'YYYY-MM-DD')" : "null"} as resolved_on
                            from claims where id = $1`, [id])).rows[0];
  if (c && await refuseIfLocked(res, c.occurred_on, c.resolved_on || c.occurred_on)) return;
  const r = await query(`delete from claims where id = $1`, [id]);
  if (!r.rowCount) return res.status(404).json({ error: "that claim is already gone" });
  res.status(204).end();
}));

app.post("/api/admin/adjustments", wrap(async (req, res) => {
  const { employee_id, occurred_on, kind, reason, amount } = req.body ?? {};
  if (!["bonus", "deduction"].includes(kind)) return res.status(400).json({ error: "kind must be bonus or deduction" });
  if (!(Number(amount) > 0)) return res.status(400).json({ error: "amount must be greater than zero" });
  if (await refuseIfLocked(res, occurred_on)) return;
  const r = await query(
    `insert into adjustments (employee_id, occurred_on, kind, reason, amount, recorded_by)
     values ($1,$2,$3,$4,$5,$6) returning id`,
    [employee_id, occurred_on || new Date(), kind, reason || kind, amount, req.body.recorded_by || "admin"]);
  res.status(201).json(r.rows[0]);
}));

/* Per-month switches. Right now that means the hours gate. */
app.get("/api/admin/settings", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  const period = `${year}-${String(month).padStart(2, "0")}-01`;
  const r = await query(`select * from month_settings where period = $1::date`, [period]);
  res.json(r.rows[0] ?? { period, hours_gate_waived: false, note: null });
}));

app.put("/api/admin/settings", wrap(async (req, res) => {
  const { period, hours_gate_waived, note } = req.body ?? {};
  if (!/^\d{4}-\d{2}-01$/.test(String(period))) {
    return res.status(400).json({ error: "period must be the first of a month, e.g. 2026-09-01" });
  }
  if (await refuseIfLocked(res, period)) return;
  const r = await query(
    `insert into month_settings (period, hours_gate_waived, note, updated_by)
     values ($1,$2,$3,$4)
     on conflict (period) do update set
       hours_gate_waived = excluded.hours_gate_waived,
       note = excluded.note, updated_by = excluded.updated_by, updated_at = now()
     returning *`,
    [period, !!hours_gate_waived, note || null, req.body.updated_by || "admin"]);
  res.json(r.rows[0]);
}));

/* Matthew pulls weekly out of Connecteam. Take the whole sheet in one go rather
   than making someone type thirteen numbers into thirteen boxes. */
app.put("/api/admin/hours/bulk", wrap(async (req, res) => {
  const { period, rows } = req.body ?? {};
  if (!/^\d{4}-\d{2}-01$/.test(String(period))) {
    return res.status(400).json({ error: "period must be the first of a month" });
  }
  if (!Array.isArray(rows) || !rows.length) {
    return res.status(400).json({ error: "nothing to save" });
  }
  if (await refuseIfLocked(res, period)) return;

  /* Include anyone who left during the month being imported, or their last
     weeks of hours would come back unmatched and could never be entered.
     is_mover keeps two kinds of row out: the office, who are not on the share,
     and an account merged into another one — which still carries the name
     Matthew's export spells, and would otherwise go on absorbing hours that
     belong to the account it was merged into. */
  const roster = (await query(
    `select id, full_name, code_name from employees
      where is_mover
        and (status not in ('left', 'no_notice')
             or (ended_on >= $1::date and ended_on < $1::date + interval '1 month'))`,
    [period])).rows;

  /* Connecteam spells names its own way, so match generously: exact, then
     case-insensitive, then first-name-plus-last-initial. Anything still
     unmatched comes back so a person can decide, rather than being dropped. */
  const norm = s => String(s || "").toLowerCase().replace(/[^a-z ]/g, "").trim();
  const match = name => {
    const n = norm(name);
    if (!n) return null;
    return roster.find(e => norm(e.full_name) === n)
        ?? roster.find(e => norm(e.code_name) === n)
        ?? roster.find(e => {
             const [f, l] = norm(e.full_name).split(" ");
             const [nf, nl] = n.split(" ");
             return f === nf && l && nl && l[0] === nl[0];
           })
        ?? null;
  };

  const saved = [], unmatched = [];
  for (const row of rows) {
    const emp = row.employee_id
      ? roster.find(e => e.id === row.employee_id)
      : match(row.name);
    const hours = Number(row.hours);
    if (!emp) { unmatched.push({ name: row.name, hours: row.hours }); continue; }
    if (!Number.isFinite(hours) || hours < 0) continue;

    /* Matthew pulls weekly, so a second paste in the same month is usually the
       next week's hours rather than a correction. `add` sums them; without it
       the figure replaces what is there. */
    const r = await query(
      `insert into hours (employee_id, period, hours, recorded_by)
       values ($1,$2,$3,$4)
       on conflict (employee_id, period)
         do update set hours = ${req.body.add ? "hours.hours + excluded.hours" : "excluded.hours"},
                       updated_at = now(), recorded_by = excluded.recorded_by
       returning hours`,
      [emp.id, period, hours, req.body.recorded_by || "admin"]);
    saved.push({ code_name: emp.code_name, full_name: emp.full_name, hours: Number(r.rows[0].hours) });
  }
  res.json({ saved, unmatched, roster_size: roster.length });
}));

app.put("/api/admin/hours", wrap(async (req, res) => {
  const { employee_id, period, hours } = req.body ?? {};
  if (!/^\d{4}-\d{2}-01$/.test(String(period))) {
    return res.status(400).json({ error: "period must be the first of a month" });
  }
  if (await refuseIfLocked(res, period)) return;
  const r = await query(
    `insert into hours (employee_id, period, hours, recorded_by)
     values ($1,$2,$3,$4)
     on conflict (employee_id, period)
       do update set hours = excluded.hours, updated_at = now(), recorded_by = excluded.recorded_by
     returning employee_id, period, hours`,
    [employee_id, period, hours, req.body.recorded_by || "admin"]);
  res.json(r.rows[0]);
}));

/* Roster edits. Status is the one that moves money: 'no_notice' forfeits the
   share and spreads it across everyone still working. */
app.patch("/api/admin/employee/:id", wrap(async (req, res) => {
  const { status, code_name, full_name, email } = req.body ?? {};
  if (status && !["active", "no_notice", "left"].includes(status)) {
    return res.status(400).json({ error: "status must be active, no_notice or left" });
  }
  /* When someone leaves we remember the day, so the roster can keep them for
     the rest of the month they worked and drop them after it. Putting someone
     back to working clears it again. */
  const r = await query(
    `update employees set
       status    = coalesce($2, status),
       code_name = coalesce($3, code_name),
       full_name = coalesce($4, full_name),
       email     = coalesce($5, email),
       ended_on  = case
                     when $2 in ('left', 'no_notice') then coalesce(ended_on, current_date)
                     when $2 = 'active'               then null
                     else ended_on
                   end,
       updated_at = now()
     where id = $1
     returning id, code_name, full_name, status, email, ended_on`,
    [req.params.id, status ?? null, code_name ?? null, full_name ?? null, email ?? null]);
  if (!r.rowCount) return res.status(404).json({ error: "no such person on the roster" });
  res.json(r.rows[0]);
}));

/* Fold one account into the other.
 *
 * The id in the path is the one being merged away; `into` is the one kept. All
 * of it happens in one transaction, and the reply says exactly what moved —
 * this is a change to somebody's pay, so it should be readable rather than
 * trusted.
 */
app.post("/api/admin/employee/:id/merge", wrap(async (req, res) => {
  const into = String(req.body?.into ?? "");
  if (!UUID.test(req.params.id) || !UUID.test(into)) {
    return res.status(400).json({ error: "both accounts have to be named" });
  }
  /* A merge moves the spare account's records into every month they are in,
     so a locked month would change underneath its lock. */
  const lockedNow = (await lockedPeriods()).map(l => l.period);
  if (lockedNow.length) {
    const hit = (await query(
      `select to_char(p, 'FMMonth YYYY') as month from unnest($2::date[]) as p
        where exists (select 1 from point_events where employee_id = $1 and date_trunc('month', occurred_on) = p)
           or exists (select 1 from adjustments where employee_id = $1 and date_trunc('month', occurred_on) = p)
           or exists (select 1 from hours where employee_id = $1 and period = p)
           or exists (select 1 from review_credits rc join reviews r on r.id = rc.review_id
                       where rc.employee_id = $1 and date_trunc('month', r.occurred_on) = p)
        order by p limit 1`, [req.params.id, lockedNow])).rows[0];
    if (hit) return res.status(423).json({ error: `${hit.month} is locked and this account has records in it. ` +
      `Unlock ${hit.month} first, merge, then lock it again.`, locked: hit.month });
  }
  try {
    res.json(await mergeEmployees(req.params.id, into));
  } catch (e) {
    if (e.code === "42703" || /merged_into/.test(e.message)) {
      return res.status(503).json({ error: "the database has not had db/014 applied yet — " +
        "run npm run migrate, then try again" });
    }
    /* mergeEmployees marks the refusals that are somebody's mistake rather
       than a fault, and those are the only ones repeated back. */
    if (e.refused) return res.status(400).json({ error: e.message });
    throw e;
  }
}));

app.post("/api/admin/points", wrap(async (req, res) => {
  const { employee_id, occurred_on, delta, reason, job_number } = req.body ?? {};
  if (!Number.isInteger(delta) || delta === 0) return res.status(400).json({ error: "delta must be a non-zero whole number" });
  if (await refuseIfLocked(res, occurred_on)) return;

  /* Andrew, 21 October: a note so the person knows what the deduction was for.
     Optional, and trimmed to something that fits the line it is shown on. */
  const note = String(req.body?.note ?? "").trim().slice(0, 300) || null;
  const noteable = note !== null && await hasColumn("point_events", "note");

  /* Andrew, 27 October: a credit in his own words. Until now the reason always
     came off his dropdown, so it was as long as it was and always said
     something; a typed one has to be trimmed to the width of the line it is
     shown on, in the ledger, the admin log, a write-up and the nightly sheet. */
  const reasonText = String(reason ?? "").trim().slice(0, 120) || "Adjustment";

  const r = await query(
    `insert into point_events (employee_id, occurred_on, delta, reason, job_number, recorded_by
                              ${noteable ? ", note" : ""})
     values ($1,$2,$3,$4,$5,$6${noteable ? ",$7" : ""}) returning id`,
    [employee_id, occurred_on || new Date(), delta, reasonText,
     job_number || null, req.body.recorded_by || "admin",
     ...(noteable ? [note] : [])]);
  res.status(201).json({ ...r.rows[0], note: noteable ? note : null });
}));

/* The month's point log, so a mistaken entry can be found and taken back out. */
app.get("/api/admin/points", wrap(async (req, res) => {
  const { year, month } = askedPeriod(req);
  const period = `${year}-${String(month).padStart(2, "0")}-01`;
  const r = await query(
    `select pe.id, to_char(pe.occurred_on, 'YYYY-MM-DD') as occurred_on, pe.delta, pe.reason, pe.job_number, pe.recorded_by,
            ${await pointNote("pe.")} as note,
            e.id as employee_id, e.code_name, e.full_name
       from point_events pe join employees e on e.id = pe.employee_id
      where date_trunc('month', pe.occurred_on) = $1::date
      order by pe.occurred_on desc, pe.id desc`, [period]);
  res.json(r.rows);
}));

/* Nothing writes recorded_by = 'system' any more. "Came in on day off" stopped
   being read off the SmartMoving schedule on 29 September 2026, so a row still
   carrying that tag is a leftover of the old rule and deleting it is exactly
   what should happen. */
app.delete("/api/admin/points/:id", wrap(async (req, res) => {
  const id = rowId(req.params.id);
  if (!id) return res.status(400).json({ error: "not a point entry id" });
  const row = (await query(`select recorded_by, to_char(occurred_on,'YYYY-MM-DD') as occurred_on from point_events where id = $1`, [id])).rows[0];
  if (!row) return res.status(404).json({ error: "that entry is already gone" });
  if (await refuseIfLocked(res, row.occurred_on)) return;
  /* once the log is read automatically, a removed entry would come back within
     half an hour — the correction belongs in Matthew's sheet */
  if (row.recorded_by === "tardy-log" && process.env.TARDY_SHEET_ID) {
    return res.status(409).json({ error: "this came from Matthew's tardy log — " +
      "correct it in his sheet, then run the tardies job for that month under " +
      "Background jobs. Only the current month rebuilds on its own." });
  }
  await query(`delete from point_events where id = $1`, [id]);
  res.status(204).end();
}));

/* ---------------------------------------------------------------- pages ---- */

app.use("/static", express.static(join(root, "public"), { maxAge: "1h" }));

app.get("/tv/:token", (req, res) => {
  if (!tvTokenOk(req.params.token)) return res.status(404).send("Not found");
  res.sendFile(join(root, "public", "tv.html"));
});

/* What we are learning, on its own screen.
 *
 * A page rather than another slot in the board's rotation, which is what
 * Andrew asked for. It also means the two can be shown at once on two
 * screens, or one left up on its own, without the standings cycling past
 * every twenty seconds while somebody is still reading.
 *
 * Same token as the board, because it is the same wall and the same
 * audience, and a second secret to keep would be a second thing to lose. */
app.get(["/claims/:token", "/learning/:token"], (req, res) => {
  if (!tvTokenOk(req.params.token)) return res.status(404).send("Not found");
  res.sendFile(join(root, "public", "learning.html"));
});

/* Andrew and Nicole. Email sign-in goes in front of this before it is public —
   until then it is reachable only on the local machine. */
/* Signed in already? Say so in the page itself, so it opens straight on the
   dashboard instead of flashing the sign-in box while it asks (1 Dec). The
   check is the same cookie every admin API call checks; the mark only decides
   which part shows first, it lets nothing through. */
let adminHtml = null;
app.get("/admin", async (req, res, next) => {
  try {
    if (!isAdminRequest(req)) return res.sendFile(join(root, "public", "admin.html"));
    adminHtml ??= await readFile(join(root, "public", "admin.html"), "utf8");
    res.set("cache-control", "no-store").type("html").send(adminHtml.replace('<html lang="en">', '<html lang="en" data-admin="1">'));
  } catch (e) { next(e); }
});
/* The Rules and Write-ups pages, 13 November. Same sign-in as the admin page. */
app.get("/admin/rules", (_req, res) => res.sendFile(join(root, "public", "rules.html")));
mountRulesSheet(app, wrap, { isAdminRequest, tvTokenOk });      // all the rules on one screen, and as an image (10 Dec)
app.get("/admin/writeups", (_req, res) => res.sendFile(join(root, "public", "writeups.html")));
app.get("/admin/schedule", (_req, res) => res.sendFile(join(root, "public", "schedule.html")));
mountAdminPages(app, wrap);
mountConnecteamChat(app, wrap);
mountPhotos(app, wrap);
mountReviewsPage(app, wrap);
mountSignedForms(app, wrap);                                    // blank and signed forms (12 Dec)
app.get("/admin/forms", (_req, res) => res.sendFile(join(root, "public", "signed-forms.html")));
mountCrewLogin(app, wrap, { publicUrl: PUBLIC_URL });

/* One employee's private report. The id in the path is a placeholder for the
   signed-in person; once sign-in is wired the server decides who you are and
   this route stops trusting the URL. */
app.get("/me", (_req, res) => res.sendFile(join(root, "public", "me.html")));
/* the crew upload job photos here (Andrew, 19 Nov) */
app.get("/photos", (_req, res) => res.sendFile(join(root, "public", "photos.html")));
/* password and Face ID set-up (Andrew, 20 Nov) */
app.get("/account", (_req, res) => res.sendFile(join(root, "public", "account.html")));
app.get("/static/webauthn.js", (_req, res) => res.sendFile(join(root, "node_modules", "@simplewebauthn", "browser", "dist", "bundle", "index.umd.min.js")));
/* the crew page's worker: notifications only, nothing cached (3 Dec) */
app.get("/sw.js", (_req, res) => { res.set("Cache-Control", "no-cache").type("application/javascript").sendFile(join(root, "public", "sw.js")); });
app.get("/manifest.webmanifest", (_req, res) => res.type("application/manifest+json").sendFile(join(root, "public", "manifest.webmanifest")));
app.get("/admin/photos", (_req, res) => res.sendFile(join(root, "public", "photos-admin.html")));
app.get("/admin/reviews", (_req, res) => res.sendFile(join(root, "public", "reviews.html")));
app.get("/me/:employeeId", (_req, res) => res.sendFile(join(root, "public", "me.html")));

/* Lets the report page offer a person-picker: to a signed-in admin, or to
   anyone while previewing — which is off in public unless ALLOW_REPORT_PREVIEW
   is deliberately "on". */
app.get("/api/me-preview", wrap(async (req, res) => {
  if (!PREVIEWING && !isAdminRequest(req)) return res.status(404).json({ error: "not found" });
  /* recent leavers included, so a report can still be opened for the month
     someone left */
  res.json(await matchableRoster());
}));

/* The break-room board's address, for the admin panel's "View board" button.
   It sits behind the admin gate: the token is the board's only protection, so
   it is handed to a signed-in admin and nobody else. */
app.get("/api/admin/tv-link", (_req, res) => {
  if (!TV_TOKEN) return res.status(404).json({ error: "the board has no address yet — TV_TOKEN is not set" });
  res.json({ path: `/tv/${encodeURIComponent(TV_TOKEN)}`, rules: `/rules/${encodeURIComponent(TV_TOKEN)}` });
});

/* What the background jobs are doing. The admin panel shows this so that
   "is it actually running" has an answer without reading a log. */
/* Locked months. Only a finished month can be locked: the current one is
   still being entered, and the background jobs rebuild it on their own. */
app.get("/api/admin/locks", wrap(async (_req, res) => {
  res.json(await lockedPeriods());
}));

app.put("/api/admin/locks/:month", wrap(async (req, res) => {
  const month = String(req.params.month);
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: "month must look like 2026-10" });
  const locked = req.body?.locked === true;
  if (locked) {
    const cur = (await query(`select to_char(current_date, 'YYYY-MM') as m`)).rows[0].m;
    if (month >= cur) return res.status(400).json({ error: "only a finished month can be locked" });
  }
  try {
    await setLock(`${month}-01`, locked, req.body?.by || "admin");
  } catch (e) {
    if (/month_locks/.test(e.message)) {
      return res.status(503).json({ error: "the database has not had db/023 applied yet, run npm run migrate" });
    }
    throw e;
  }
  res.json({ month, locked, locks: await lockedPeriods() });
}));

app.get("/api/admin/jobs", (_req, res) => {
  res.json(scheduler ? scheduler.status() : []);
});

/* Optionally for a given month. The timer only ever does the current one, so
   without this a correction to a closed month had nowhere to go: Andrew edited
   a September review in the sheet on 7 October, pressed Run now, and watched it
   rebuild October. */
/* What Connecteam looks like from here, and who would be written to.
 *
 * Read-only on purpose. Before anybody switches task creation on, the two
 * things that have to be right are the board and the assignee, and both are
 * names typed into an environment variable. This asks Connecteam whether they
 * exist rather than finding out at the moment a write-up is due.
 *
 * It also runs the discipline check as a dry run, so the answer to "what would
 * this have done" is a list of names rather than a promise. */
app.get("/api/admin/connecteam", wrap(async (req, res) => {
  const out = {
    configured: ctConfigured(),
    writing: ctWriting(),
    why: ctStatus(),
    levels: [...ctLevels()],
    board_wanted: process.env.CONNECTEAM_BOARD || "(the only one there is)",
    label_wanted: process.env.CONNECTEAM_LABEL || "Human Resources",
    assignee_wanted: process.env.CONNECTEAM_ASSIGNEE_EMAIL
      || process.env.CONNECTEAM_ASSIGNEE || "Matthew Brown"
  };

  if (out.configured) {
    try {
      const boards = await ctBoards();
      out.boards = boards.map(b => ({ id: b.id ?? b.taskBoardId, name: b.name ?? b.title }));
      out.board = process.env.CONNECTEAM_BOARD
        ? out.boards.find(b => String(b.name).toLowerCase() === out.board_wanted.toLowerCase()) ?? null
        : (out.boards.length === 1 ? out.boards[0] : null);
      if (out.board) {
        out.labels = (await ctLabels(out.board.id)).map(l => l.name);
        const lab = await ctFindLabel(out.board.id);
        out.label = lab ? { id: lab.id, name: lab.name } : null;
      }
      const who = await ctFindUser({
        email: process.env.CONNECTEAM_ASSIGNEE_EMAIL,
        name: process.env.CONNECTEAM_ASSIGNEE || "Matthew Brown"
      });
      out.assignee = who ? { userId: who.userId, name: `${who.firstName} ${who.lastName}`, email: who.email } : null;
    } catch (e) {
      out.error = e.message;
    }
  }

  try {
    out.would_do = await syncDiscipline({ dryRun: true });
  } catch (e) {
    out.would_do_error = e.message;
  }
  res.json(out);
}));

/* Who has opened their own page, and when.
 *
 * Andrew, 9 October: the last date each crew member signed in, and a live list
 * of sign-ins as they happen. Two questions about the same rows, so one call
 * answers both rather than the page making two.
 *
 * Everyone on the roster appears, including the people who have never been in.
 * That is the useful half of the answer: a list of only the people who have
 * signed in cannot tell you who has not.
 */
app.get("/api/admin/sign-ins", wrap(async (req, res) => {
  const people = await query(
    `select e.id as employee_id, e.code_name, e.full_name, e.status,
            coalesce(e.email, '') as email,
            s.last_at, coalesce(s.times, 0)::int as times
       from employees e
       left join (
         select employee_id, max(at) as last_at, count(*) as times
           from sign_ins group by employee_id
       ) s on s.employee_id = e.id
      /* Active movers only, which is exactly who was sent a link. Counting
         the people who left without notice into "7 of 18" would be measuring
         take-up against a denominator that was never invited. Their sign-ins
         still show in the feed below, because that happened. */
      where e.is_mover and e.status = 'active'
      order by s.last_at desc nulls last, e.full_name`);

  /* Andrew, 3 November: the button offered to write to 17 people while this
     panel said 6 of 19. Both were right and neither said so. The invite needs
     an email address and this list did not ask for one, so the gap is exactly
     the people with none — Jason Plummer and Landon Rodriguez at the time.
     They can never sign in, because no link can reach them, and they sat in
     the never column making take-up look worse than it was.
     The same reasoning the comment above applies to leavers applies to them:
     report against who could actually be invited, and say plainly why anyone
     is missing rather than leaving two numbers to disagree on screen. */
  const reachable = people.rows.filter(p => p.email !== "");
  const unreachable = people.rows.filter(p => p.email === "");

  const recent = await query(
    `select s.at, e.full_name, e.code_name, e.status, s.user_agent
       from sign_ins s
       join employees e on e.id = s.employee_id
      order by s.at desc
      limit 40`);

  res.json({
    now: new Date().toISOString(),
    people: people.rows,
    recent: recent.rows,
    never: people.rows.filter(p => !p.last_at).length,

    /* Take-up measured against who could be invited, plus the people who
       could not, by name. The panel can then state its own arithmetic
       instead of disagreeing with the invite button. */
    invited:     reachable.length,
    signed_in:   reachable.filter(p => p.last_at).length,
    no_email:    unreachable.map(p => ({ full_name: p.full_name, code_name: p.code_name }))
  });
}));

/* The write-up, as a PDF Matthew can type into.
 *
 * Andrew, 9 October: Matthew should pick a name and get the document, rather
 * than asking somebody for one. Rendering takes a few seconds because Chrome
 * lays the thing out twice, once to find where the supervisor's boxes landed
 * and once to print, so the button says so.
 *
 * ?preview=1 returns what it would say without rendering anything, which is
 * how the panel knows whether there is anything to write up before it spends
 * ten seconds finding out.
 */
app.get("/api/admin/writeup/:id", wrap(async (req, res) => {
  const id = String(req.params.id);
  const issued = String(req.query.issued ?? "").trim() || undefined;
  if (issued && !/^\d{4}-\d{2}-\d{2}$/.test(issued)) {
    return res.status(400).json({ error: "issued must look like 2026-10-09" });
  }
  /* a write-up already raised, from its own frozen record (Andrew, 20 Nov) */
  const noticeId = req.query.notice != null ? String(req.query.notice) : undefined;
  if (noticeId && !/^\d{1,18}$/.test(noticeId)) return res.status(400).json({ error: "not a write-up id" });
  const view = req.query.view === "1";

  if (req.query.preview) {
    const d = await noticeData(id, { issued });
    const lost = d.incidents.reduce((a, i) => a + i.delta, 0);
    return res.json({
      employee: d.employee, issued: d.issued,
      window: [d.windowFrom, d.windowTo],
      incidents: d.incidents.length, lost: Math.abs(lost), claims: d.claims.length,
      value: d.value, level: d.level, basis: d.basis, step_mode: d.stepMode
    });
  }

  /* wrap() turns anything thrown into "something went wrong working that out",
     which is the right answer for most endpoints and useless here: the three
     things that actually go wrong each have a different thing to do about them,
     and the person reading the message is the one who has to do it. */
  let built;
  try {
    built = await writeUpPdf(id, { issued, noticeId });
  } catch (e) {
    console.error("write-up failed:", e.message);
    if (/no Chrome found/i.test(e.message)) {
      return res.status(503).json({ error:
        "this server has no browser installed, so it cannot lay the notice out. " +
        "It needs the Docker image rather than the plain Node runtime." });
    }
    if (/overflowed|cannot be trusted/i.test(e.message)) {
      return res.status(500).json({ error:
        "the notice did not fit its pages, so no document was produced rather " +
        "than one with the boxes in the wrong place. " + e.message });
    }
    if (/no such person|no such write-up/i.test(e.message)) {
      return res.status(404).json({ error: e.message });
    }
    return res.status(500).json({ error: e.message });
  }

  const { bytes, data } = built;
  res.setHeader("content-type", "application/pdf");
  /* attachment, not inline: this is a document somebody fills in and keeps,
     and a browser's own viewer is where form fields go to be ignored. */
  res.setHeader("content-disposition",
    `${view ? "inline" : "attachment"}; filename="${writeUpFilename(data)}"`);
  res.send(bytes);
}));

app.post("/api/admin/jobs/:name/run", wrap(async (req, res) => {
  if (!scheduler) return res.status(503).json({ error: "the scheduler is not running" });
  const month = String(req.body?.month ?? "").trim();
  if (month && !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ error: "month must look like 2026-09" });
  }
  if (month && await refuseIfLocked(res, `${month}-01`)) return;
  try {
    const detail = await scheduler.run(req.params.name,
      month ? { period: `${month}-01` } : undefined);
    res.json({ ran: req.params.name, month: month || "current", detail });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* Deliberately not behind wrap(): a health check that answers "something went
   wrong" is no use to whoever is trying to work out what broke. Each part is
   probed separately and reports its own failure, so a deploy problem names
   itself instead of needing the logs. Nothing here echoes a credential —
   safeTarget() gives the host and database name only. */
app.get("/healthz", async (_req, res) => {
  const out = {
    ok: false,
    at: new Date().toISOString(),
    scheduler: !!scheduler,
    database: { configured: Boolean(process.env.DATABASE_URL), target: safeTarget() }
  };

  try {
    const r = await query("select 1 as ok");
    out.database.reachable = r.rows[0].ok === 1;
  } catch (e) {
    out.database.reachable = false;
    out.database.error = e.message;
    return res.status(503).json(out);
  }

  try {
    const t = await query(
      `select count(*)::int n from information_schema.tables
        where table_schema = 'revenue_share'`);
    out.database.tables = t.rows[0].n;
    if (!t.rows[0].n) out.database.note = "no tables yet — migrations have not run";
  } catch (e) {
    out.database.error = e.message;
  }

  /* Only the four jobs that actually run in production. A test suite writes
     its own rows to sync_runs, and a health page listing a job called
     "explodes" is alarming to whoever finds it at 2am. */
  try {
    const recent = await query(
      `select distinct on (kind) kind, ok, started_at, ended_at, detail
         from sync_runs
        where kind in ('crew-jobs', 'hours', 'revenue', 'writeback', 'tardies', 'reviews', 'discipline', 'crew')
        order by kind, started_at desc`);
    out.last_runs = recent.rows;

    /* A job that has not run in far longer than its schedule is the failure
       nobody notices — it does not error, it just stops. */
    const stale = recent.rows.filter(r => {
      const age = Date.now() - new Date(r.started_at).getTime();
      const limit = r.kind === "hours" ? 60 * 60e3            // every 10 min
                  : r.kind === "tardies" || r.kind === "reviews"
                    || r.kind === "discipline" ? 2 * 3600e3      // every 30 min
                  : r.kind === "crew" ? 4 * 3600e3                 // hourly
                  : r.kind === "crew-jobs" ? 4 * 3600e3          // hourly
                  : r.kind === "revenue" ? 6 * 3600e3            // every 2 hours
                  : 36 * 3600e3;                              // daily
      return age > limit;
    }).map(r => r.kind);
    if (stale.length) out.stale_jobs = stale;

    const missing = ["crew-jobs", "hours", "revenue", "writeback", "discipline",
                     ...(process.env.TARDY_SHEET_ID ? ["tardies"] : []),
                     ...(process.env.REVIEW_SHEET_ID ? ["reviews"] : [])]
      .filter(k => !recent.rows.some(r => r.kind === k));
    if (missing.length) out.never_run = missing;
  } catch (e) {
    out.last_runs = { error: e.message };
  }

  /* Two booleans, no secret. Whether a deploy actually picked up the
     environment it was given is otherwise unanswerable from outside, and the
     alternative is waiting for somebody to cross 15 points to find out. */
  out.connecteam = { configured: ctConfigured(), writing: ctWriting() };

  /* Whether this server can build a write-up, which is really asking whether
     the deploy is the Docker image or the plain Node runtime. Worth saying out
     loud: the two look identical from outside until Matthew presses the button
     and nothing comes back. No path, just yes or no. */
  out.writeups = { browser: Boolean(chromePath()) };

  out.ok = out.database.reachable === true && (out.database.tables ?? 0) > 0;
  res.status(out.ok ? 200 : 503).json(out);
});

/* The front door. Links only to /me and /admin — never to the board, whose
   address is the only thing protecting it. */
app.get("/", (_req, res) => res.sendFile(join(root, "public", "index.html")));

/* The scheduler lives in this process because the service is always on anyway.
   Off by default outside production so a local run does not start hitting
   MoveitPro and rewriting Andrew's sheet the moment someone opens a page. */
let scheduler = null;
const schedulingWanted = process.env.RUN_SCHEDULER === "on" ||
  (process.env.NODE_ENV === "production" && process.env.RUN_SCHEDULER !== "off");

const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    console.log(`revenue share listening on :${PORT}`);
    console.log(TV_TOKEN ? `  board   http://localhost:${PORT}/tv/<TV_TOKEN>` : "  board   OFF — TV_TOKEN is not set");
    console.log(`  admin gate ${adminConfigured() ? "on" : "LOCKED — ADMIN_PASSWORD not set"}   report preview ${PREVIEWING ? "on" : "off"}`);
    console.log(`  admin   http://localhost:${PORT}/admin`);
    console.log(`  health  http://localhost:${PORT}/healthz`);

    if (schedulingWanted) {
      scheduler = registerJobs(createScheduler({ log: s => console.log("  " + s) }));
    } else {
      console.log("  scheduler off — set RUN_SCHEDULER=on to start the background jobs");
    }
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => { scheduler?.stop(); process.exit(0); });
  }
}

export default app;
