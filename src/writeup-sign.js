/* Write-ups signed on the Hub (Matthew, 10 Dec 2026).
 *
 * "can we implement an option to send a digital write up form to be signed
 * digitally? A lot of these write ups are easy to be missed in being presented
 * for different reasons. If a crew member needs written up, but arent
 * scheduled for the week, if they are scheduled only on a weekend when i am
 * not here, or if they are running late and they just get in the truck and
 * leave."
 *
 * Matthew fills in his three boxes on the Write-ups page and presses Send to
 * sign. The person gets a Connecteam message and sees the write-up at the top
 * of their own page. They read it, can add their own comment, tick that they
 * have read it and type their name. Signing says they have received it, not
 * that they agree, and the page says so. The copy they signed is kept as a PDF
 * and the write-up is marked issued on that day.
 *
 * Unsigned after two days, they get another message, every two days, three in
 * all; after that it is for Matthew to chase, and the Write-ups page shows it.
 * If they refuse, Matthew marks it refused, which also marks it issued, as a
 * refusal on paper would be.
 */
import { query, hasColumn } from "./db.js";
import { sessionFor, readCookie } from "./auth.js";
import { signingDocument } from "./writeup.js";
import { findUser, sendPrivateMessage, configured, writingEnabled } from "./connecteam.js";

const TZ = "America/Chicago";
const NUDGE_EVERY_DAYS = 2;
const MAX_NUDGES = 3;                        // the first message and two reminders
const LIMIT = 1200;                          // characters per box: page 3 has room for this much
const LEVEL = { warning: "written warning", suspension: "suspension", termination: "termination" };
const chicagoDay = (t = new Date()) => new Date(t).toLocaleDateString("en-CA", { timeZone: TZ });
const clip = s => String(s ?? "").replace(/\r\n/g, "\n").trim().slice(0, LIMIT);
const plain = s => String(s || "").replace(/\s*\([^)]*\)\s*/g, " ").trim();   // "Name (test login)" is "Name"
const norm = s => plain(s).toLowerCase().normalize("NFKD").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();

export const ready = () => hasColumn("writeup_signing", "signed_at");
const notReady = res => res.status(409).json({ error: "the database needs updating first (db/027): run npm run migrate" });

/** The Hub address people sign at. */
const hubUrl = () => (process.env.PUBLIC_URL || "https://share.immediatemover.com").replace(/\/$/, "") + "/me";

/** Message the person on Connecteam. Never throws: a failed message is recorded, not fatal. */
async function nudge(s, { again = false } = {}) {
  const first = String(s.full_name || "").split(" ")[0] || "there";
  const text = again
    ? `Hi ${first}, a reminder: you have a write-up to read and sign on your Immediate Movers page. ${hubUrl()}`
    : `Hi ${first}, Matthew has sent you a write-up to read and sign. Open your Immediate Movers page to read it, `
      + `add your own comment if you want to, and sign. Signing says you received it, not that you agree. ${hubUrl()}`;
  let why = null;
  try {
    if (!configured()) why = "Connecteam is not connected";
    else if (!writingEnabled()) why = "Connecteam messages are switched off on the Hub (CONNECTEAM_TASKS)";
    else {
      const who = await findUser({ email: s.email, name: s.full_name });
      if (!who) why = "not found in Connecteam";
      else {
        const sent = await sendPrivateMessage({ userId: who.userId ?? who.id, text });
        if (!sent.sent) why = sent.why;
      }
    }
  } catch (e) { why = e.message.slice(0, 200); }
  await query(`update writeup_signing set nudged_at = case when $2::text is null then now() else nudged_at end,
                      nudges = nudges + case when $2::text is null then 1 else 0 end, nudge_error = $2 where id = $1`, [s.id, why]);
  return why;
}

const ROW = `select s.*, e.full_name, e.email, n.level, n.lost, n.window_from::text as window_from, n.window_to::text as window_to,
                    n.raised_at, n.outcome
               from writeup_signing s join employees e on e.id = s.employee_id join discipline_notices n on n.id = s.notice_id`;
async function one(id) { return (await query(`${ROW} where s.id = $1`, [id])).rows[0] || null; }

/** Mark the write-up issued on that day, unless someone already recorded an outcome. */
async function markIssued(noticeId, on, note) {
  await query(`update discipline_notices set outcome = 'issued', outcome_on = $2, outcome_note = $3, outcome_by = 'hub', outcome_at = now(),
                      seen_at = coalesce(seen_at, now())
                where id = $1 and outcome is null`, [noticeId, on, note]);
}

/** What the office sees per sending (no PDF bytes). */
function forAdmin(s) {
  return {
    id: s.id, notice_id: s.notice_id, sent_at: s.sent_at, supervisor: s.supervisor,
    prior: s.prior, required: s.required, comments: s.comments,
    nudged_at: s.nudged_at, nudges: s.nudges, nudge_error: s.nudge_error, viewed_at: s.viewed_at,
    signed_at: s.signed_at, signed_name: s.signed_name, employee_comments: s.employee_comments,
    refused_at: s.refused_at, refused_note: s.refused_note, cancelled_at: s.cancelled_at
  };
}

export function mountWriteupSigning(app, wrap, { isAdminRequest }) {
  /* ------------------------------------------------------------ office --- */
  app.get("/api/admin/writeup-signing", wrap(async (_req, res) => {
    if (!await ready()) return res.json({ ready: false, sendings: [] });
    const rows = (await query(`select * from writeup_signing where cancelled_at is null order by sent_at desc`)).rows;
    res.json({ ready: true, sendings: rows.map(forAdmin) });
  }));

  app.post("/api/admin/notices/:id/send", wrap(async (req, res) => {
    if (!await ready()) return notReady(res);
    const n = (await query(`select n.id, n.employee_id, e.full_name, e.email, e.status from discipline_notices n join employees e on e.id = n.employee_id where n.id = $1`,
      [req.params.id])).rows[0];
    if (!n) return res.status(404).json({ error: "no such write-up" });
    if (!n.email) return res.status(400).json({ error: `${n.full_name} has no email, so they cannot sign in to the Hub to sign it` });
    const live = (await query(`select id from writeup_signing where notice_id = $1 and cancelled_at is null`, [n.id])).rows[0];
    if (live) return res.status(409).json({ error: "this write-up has already been sent to sign" });
    const supervisor = clip(req.body?.supervisor).slice(0, 80) || process.env.WRITEUP_SUPERVISOR || "Matthew Brown";
    const s = (await query(
      `insert into writeup_signing (notice_id, employee_id, prior, required, comments, supervisor)
       values ($1,$2,$3,$4,$5,$6) returning id`,
      [n.id, n.employee_id, clip(req.body?.prior), clip(req.body?.required), clip(req.body?.comments), supervisor])).rows[0];
    const why = await nudge({ id: s.id, full_name: n.full_name, email: n.email });
    res.json({ ok: true, id: s.id, message: why ? `Not messaged: ${why}. It is on their page the next time they open it.` : "Messaged on Connecteam." });
  }));

  /* Preview (Matthew, 10 Dec): the write-up exactly as the person will read it
     on their page, with the boxes as typed in the send box. Nothing is saved
     or sent. It used to open the blank fill-in PDF, which showed none of what
     he had typed. */
  app.post("/api/admin/notices/:id/preview", wrap(async (req, res) => {
    const n = (await query(`select id, employee_id from discipline_notices where id = $1`, [req.params.id])).rows[0];
    if (!n) return res.status(404).json({ error: "no such write-up" });
    const { html } = await signingDocument({
      notice_id: n.id, employee_id: n.employee_id, sent_at: new Date(),
      supervisor: clip(req.body?.supervisor).slice(0, 80) || process.env.WRITEUP_SUPERVISOR || "Matthew Brown",
      prior: clip(req.body?.prior), required: clip(req.body?.required), comments: clip(req.body?.comments)
    }, { html: true });
    res.set("cache-control", "no-store").type("html").send(html);
  }));

  app.post("/api/admin/writeup-signing/:id/nudge", wrap(async (req, res) => {
    if (!await ready()) return notReady(res);
    const s = await one(req.params.id);
    if (!s || s.cancelled_at) return res.status(404).json({ error: "no such sending" });
    if (s.signed_at || s.refused_at) return res.status(409).json({ error: "already dealt with" });
    const why = await nudge(s, { again: true });
    res.json({ ok: !why, message: why ? `Not messaged: ${why}` : "Reminder sent on Connecteam." });
  }));

  app.post("/api/admin/writeup-signing/:id/refused", wrap(async (req, res) => {
    if (!await ready()) return notReady(res);
    const s = await one(req.params.id);
    if (!s || s.cancelled_at) return res.status(404).json({ error: "no such sending" });
    if (s.signed_at) return res.status(409).json({ error: "they have already signed it" });
    const note = clip(req.body?.note).slice(0, 300) || null;
    await query(`update writeup_signing set refused_at = now(), refused_note = $2 where id = $1`, [s.id, note]);
    await markIssued(s.notice_id, chicagoDay(), "Refused to sign" + (note ? `: ${note}` : ""));
    res.json({ ok: true });
  }));

  app.post("/api/admin/writeup-signing/:id/cancel", wrap(async (req, res) => {
    if (!await ready()) return notReady(res);
    const s = await one(req.params.id);
    if (!s || s.cancelled_at) return res.status(404).json({ error: "no such sending" });
    if (s.signed_at) return res.status(409).json({ error: "they have already signed it, so it stays" });
    if (s.refused_at) return res.status(409).json({ error: "it is marked refused to sign. Undo the issued mark on the write-up instead" });
    await query(`update writeup_signing set cancelled_at = now() where id = $1`, [s.id]);
    res.json({ ok: true });
  }));

  /* the copy as signed (or as it stands: sent, refused) */
  app.get("/api/admin/writeup-signing/:id/pdf", wrap(async (req, res) => {
    if (!await ready()) return notReady(res);
    const s = await one(req.params.id);
    if (!s) return res.status(404).json({ error: "no such sending" });
    sendPdf(res, s, await pdfFor(s), req.query.view === "1");
  }));

  /* ------------------------------------------------------------- crew --- */
  const signedIn = fn => wrap(async (req, res) => {
    const me = await sessionFor(readCookie(req));
    if (!me) return res.status(401).json({ error: "not signed in" });
    if (!await ready()) return res.json({ writeups: [] });
    return fn(req, res, me);
  });
  const mine = async (me, id) => {
    const s = await one(id);
    return s && String(s.employee_id) === String(me.id) && !s.cancelled_at ? s : null;
  };

  /* Waiting to be signed, and anything signed or refused in the last 30 days. */
  app.get("/api/me/writeups", signedIn(async (_req, res, me) => {
    const rows = (await query(`${ROW} where s.employee_id = $1 and s.cancelled_at is null
                                 and (s.signed_at is null and s.refused_at is null
                                      or coalesce(s.signed_at, s.refused_at) > now() - interval '30 days')
                               order by s.sent_at desc`, [me.id])).rows;
    const out = [];
    for (const s of rows) {
      let incidents = [];
      try { incidents = (await signingDocument(s, { html: true })).data.incidents; } catch { /* the summary still shows */ }
      out.push({
        id: s.id, level: s.level, level_name: LEVEL[s.level] || "write-up", lost: s.lost,
        window_from: s.window_from, window_to: s.window_to, sent_at: s.sent_at, supervisor: s.supervisor,
        prior: s.prior, required: s.required, comments: s.comments,
        incidents: incidents.map(i => ({ date: i.date, reason: i.reason, delta: i.delta })),
        signed_at: s.signed_at, signed_name: s.signed_name, employee_comments: s.employee_comments,
        refused_at: s.refused_at, full_name: plain(me.full_name)
      });
    }
    res.json({ writeups: out });
  }));

  /* the whole write-up, to read before signing */
  app.get("/api/me/writeups/:id/document", signedIn(async (req, res, me) => {
    const s = await mine(me, req.params.id);
    if (!s) return res.status(404).json({ error: "no such write-up" });
    await query(`update writeup_signing set viewed_at = coalesce(viewed_at, now()) where id = $1`, [s.id]);
    const { html } = await signingDocument(s, { html: true });
    res.type("html").set("cache-control", "private, no-store").send(
      html.replace("</head>", '<meta name="viewport" content="width=device-width, initial-scale=0.55">\n</head>'));
  }));

  app.post("/api/me/writeups/:id/seen", signedIn(async (req, res, me) => {
    const s = await mine(me, req.params.id);
    if (s) await query(`update writeup_signing set viewed_at = coalesce(viewed_at, now()) where id = $1`, [s.id]);
    res.json({ ok: true });
  }));

  app.post("/api/me/writeups/:id/sign", signedIn(async (req, res, me) => {
    const s = await mine(me, req.params.id);
    if (!s) return res.status(404).json({ error: "no such write-up" });
    if (s.signed_at) return res.status(409).json({ error: "you have already signed this one" });
    if (s.refused_at) return res.status(409).json({ error: "this one was closed by the office. Ask Matthew if you want to sign it" });
    if (req.body?.read !== true) return res.status(400).json({ error: "tick the box to say you have read it" });
    const typed = String(req.body?.name ?? "").trim().slice(0, 120);
    /* their own name, as the Hub has it: first and last, any case */
    const want = norm(me.full_name).split(" "), got = norm(typed).split(" ");
    if (!typed || !(got[0] === want[0] && got[got.length - 1] === want[want.length - 1]))
      return res.status(400).json({ error: `type your first and last name: ${plain(me.full_name)}` });
    const ip = String(req.get("x-forwarded-for") || req.ip || "").split(",")[0].trim().slice(0, 60) || null;
    const upd = await query(
      `update writeup_signing set signed_at = now(), signed_name = $2, employee_comments = $3, signed_ip = $4, signed_agent = $5,
              viewed_at = coalesce(viewed_at, now())
        where id = $1 and signed_at is null returning *`,
      [s.id, typed, clip(req.body?.comments), ip, String(req.get("user-agent") || "").slice(0, 300)]);
    if (!upd.rowCount) return res.status(409).json({ error: "you have already signed this one" });
    await markIssued(s.notice_id, chicagoDay(), "Signed on the Hub");
    res.json({ ok: true });
    /* The copy as signed, built after answering: it takes Chrome about twenty
       seconds, and nobody should stare at "Signing…" for that. If it fails,
       the signature still stands and the copy is built when somebody asks. */
    const signed = { ...s, ...upd.rows[0] };
    signingDocument(signed)
      .then(({ bytes }) => query(`update writeup_signing set pdf = $2 where id = $1 and pdf is null`, [s.id, bytes]))
      .catch(e => console.error("signed write-up copy:", e.message));
  }));

  app.get("/api/me/writeups/:id/pdf", signedIn(async (req, res, me) => {
    const s = await mine(me, req.params.id);
    if (!s) return res.status(404).json({ error: "no such write-up" });
    sendPdf(res, s, await pdfFor(s), req.query.view === "1");
  }));
}

async function pdfFor(s) {
  if (s.pdf && s.signed_at) return s.pdf;
  const { bytes } = await signingDocument(s);
  if (s.signed_at) await query(`update writeup_signing set pdf = $2 where id = $1 and pdf is null`, [s.id, bytes]);
  return bytes;
}
function sendPdf(res, s, bytes, inline) {
  const name = String(s.full_name || "write-up").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const tag = s.signed_at ? "signed" : s.refused_at ? "refused" : "sent";
  res.setHeader("content-type", "application/pdf");
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("content-disposition", `${inline ? "inline" : "attachment"}; filename="write-up-${name}-${tag}-${chicagoDay(s.signed_at || s.sent_at)}.pdf"`);
  res.send(Buffer.from(bytes));
}

/**
 * The reminder pass, once a day. Unsigned and not refused, sent more than two
 * days ago, last messaged two or more days ago, and fewer than three messages:
 * message again. Dry unless Connecteam writing is on.
 */
export async function remindUnsigned({ dryRun = true, now = new Date() } = {}) {
  if (!await ready()) return { skipped: "db/027 not applied" };
  const due = (await query(`${ROW}
     where s.cancelled_at is null and s.signed_at is null and s.refused_at is null
       and s.nudges < $1
       and coalesce(s.nudged_at, s.sent_at) <= $2::timestamptz - make_interval(days => $3)`,
    [MAX_NUDGES, now.toISOString(), NUDGE_EVERY_DAYS])).rows;
  const out = { due: due.length, sent: 0, failed: [] };
  if (dryRun) return { ...out, dryRun, who: due.map(s => s.full_name) };
  for (const s of due) {
    const why = await nudge(s, { again: true });
    if (why) out.failed.push(`${s.full_name}: ${why}`); else out.sent++;
  }
  return out;
}
