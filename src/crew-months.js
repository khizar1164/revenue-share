/* Past months for the crew (request #138, Andrew, 17 Dec 2026).
 *
 * "Allow crew to see the revenue board and rules for any month. Only allow
 * months they were employed with us for."
 *
 * A signed-in mover can open their own report, the board and the rules for any
 * month they worked here, and no other. Nobody has a start date on file
 * (started_on is empty for everyone), so the first month is the first one with
 * anything of theirs in it: hours, a job or a point. The last is the month they
 * left, or this month. Never before the programme started.
 *
 * The board is the same one the break room shows, code names only. The rules
 * are the same sheet as the wall, with that month's minimum hours; point
 * values have no history, so the sheet says they are today's.
 */
import { join } from "node:path";
import { query } from "./db.js";
import { monthly, ytd, PROGRAM_START } from "./calc.js";
import { boardView } from "./views.js";
import { rulesSheetHtml } from "./rules-sheet.js";

const ym = d => d == null ? null : (d instanceof Date ? d.toISOString() : String(d)).slice(0, 7);
const chicagoMonth = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 7);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const monthName = m => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/** { from: "YYYY-MM", to: "YYYY-MM" } for one person: the months they worked here. */
export async function employedRange(employeeId) {
  const r = (await query(
    `select to_char(e.started_on, 'YYYY-MM-DD') as started, to_char(e.ended_on, 'YYYY-MM-DD') as ended,
            to_char(least((select min(period) from hours where employee_id = e.id and hours > 0),
                          (select min(service_date) from job_crew where employee_id = e.id),
                          (select min(occurred_on) from point_events where employee_id = e.id and recorded_by is distinct from 'demo')), 'YYYY-MM-DD') as first_seen
       from employees e where e.id = $1`, [employeeId])).rows[0];
  /* the report's own default month is the server's (UTC), a few hours ahead of Chicago at month end */
  const start = ym(PROGRAM_START), utc = new Date().toISOString().slice(0, 7), now = chicagoMonth() > utc ? chicagoMonth() : utc;
  if (!r) return { from: now, to: now };
  let from = ym(r.started) || ym(r.first_seen) || ym(r.ended) || now;
  if (from < start) from = start;
  let to = ym(r.ended) || now;
  if (to > now) to = now;
  if (to < from) to = from;
  return { from, to };
}

export const inRange = (range, month) => month >= range.from && month <= range.to;

function askedMonth(req) {
  const m = String(req.query.month ?? "").match(/^(\d{4})-(\d{2})$/);
  return m ? `${m[1]}-${m[2]}` : chicagoMonth();
}

export function mountCrewMonths(app, wrap, { currentEmployee, root, isAdminRequest = () => false, previewing = false }) {
  /* "View as" (#142, Andrew, 18 Dec): an admin opening someone's page sees the
     board and rules exactly as that person would, by ?employee=<id>. A mover's
     own session always wins, so a mover cannot look at someone else's. */
  async function viewed(req) {
    const own = await currentEmployee(req);
    if (own) return own;
    const id = String(req.query.employee || "");
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(isAdminRequest(req) || previewing)) return null;
    return (await query(`select id from employees where id = $1`, [id])).rows[0] || null;
  }
  /* who is asking, and is the month one of theirs; answers the refusal itself */
  async function gate(req, res, { page = false } = {}) {
    const me = await viewed(req);
    if (!me) { page ? res.redirect(302, "/me") : res.status(401).json({ error: "not signed in" }); return null; }
    const range = await employedRange(me.id), month = askedMonth(req);
    if (!inRange(range, month)) {
      const msg = `You can see ${monthName(range.from)}${range.to !== range.from ? ` to ${monthName(range.to)}` : ""}, the months you worked here.`;
      page ? res.status(403).type("html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#000;color:#fff;font-family:system-ui;padding:24px"><p>${msg}</p><p><a style="color:#FF5500" href="/me">Back</a></p>`)
           : res.status(403).json({ error: msg, employed_from: range.from, employed_to: range.to });
      return null;
    }
    return { me, range, month };
  }

  /* the break-room board for one month, code names only */
  app.get("/api/me/board", wrap(async (req, res) => {
    const g = await gate(req, res); if (!g) return;
    const [y, m] = g.month.split("-").map(Number);
    const [mo, yr] = await Promise.all([monthly(y, m), ytd(y, m)]);
    res.set("cache-control", "no-store").json({ ...boardView(mo, yr), crew: true, employed_from: g.range.from, employed_to: g.range.to });
  }));
  app.get("/me/board", (_req, res) => res.sendFile(join(root, "public", "tv.html")));

  /* the rules sheet, for one month */
  app.get("/me/rules", wrap(async (req, res) => {
    const g = await gate(req, res, { page: true }); if (!g) return;
    const s = (await query(`select hours_gate_waived from month_settings where period = $1::date`, [g.month + "-01"])).rows[0];
    res.set("cache-control", "no-store").type("html")
      .send(await rulesSheetHtml({ crew: { ym: g.month, month: monthName(g.month), current: g.month === chicagoMonth(), hoursWaived: !!s?.hours_gate_waived,
                                           who: req.query.employee && g.me.id === String(req.query.employee) ? g.me.id : null } }));
  }));
}
