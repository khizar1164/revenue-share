/* The dispatch schedule on the Operations Hub (8 Dec 2026).
 *
 * Jill asked for MoveitPro's dispatch schedule in the brain and here: an admin
 * page with every job for the next two weeks, and each mover's own jobs on
 * their page. The brain already reads MoveitPro's jobs and dispatch hourly
 * (and soon after a change) and saves them to company_brain.schedule_jobs;
 * this reads that table, so nothing here calls MoveitPro.
 *
 * A mover's page shows their jobs only, with towns rather than street
 * addresses; the admin page shows everything.
 */
import { query } from "./db.js";
import { sessionFor, readCookie, isAdminRequest } from "./auth.js";

const TODAY = `(now() at time zone 'America/Chicago')::date`;
const ok = async () => (await query(`select to_regclass('company_brain.schedule_jobs') is not null as ok`)).rows[0].ok;
const readAt = async () => (await query(`select value from company_brain.settings where key = 'schedule_read'`).catch(() => ({ rows: [] }))).rows[0]?.value?.at || null;
const order = (a, b) => a.date.localeCompare(b.date) || String(a.sort).localeCompare(String(b.sort)) || String(a.number).localeCompare(String(b.number));

export function mountSchedule(app, wrap, { previewing = false } = {}) {
  /* every job, two weeks ahead (behind the admin gate) */
  app.get("/api/admin/schedule", wrap(async (_req, res) => {
    if (!await ok()) return res.json({ today: null, read_at: null, days: [], note: "The brain has not saved a schedule yet." });
    const today = (await query(`select to_char(${TODAY}, 'YYYY-MM-DD') as d`)).rows[0].d;
    const jobs = (await query(`select data from company_brain.schedule_jobs where service_date >= ${TODAY}`)).rows.map(r => r.data).sort(order);
    const days = [];
    for (let i = 0; i <= 14; i++) {
      const d = new Date(Date.parse(today + "T12:00:00Z") + i * 864e5).toISOString().slice(0, 10);
      days.push({ date: d, jobs: jobs.filter(j => j.date === d) });
    }
    res.json({ today, read_at: await readAt(), days });
  }));

  /* a mover's own jobs; an admin (or a local preview) can look at anyone's.
     Registered before /api/me/:employeeId, which would take "jobs" as an id. */
  app.get("/api/me/jobs", wrap(async (req, res) => {
    /* same order as /api/me/:employeeId: an admin asking for someone sees that
       person; otherwise a mover's own session pins them to their own jobs */
    const asked = String(req.query.employee || "");
    const me = asked && isAdminRequest(req) ? null : await sessionFor(readCookie(req));
    const id = me ? me.id : (isAdminRequest(req) || previewing) ? asked : "";
    if (!id) return res.status(401).json({ error: "not signed in" });
    if (!await ok()) return res.json({ read_at: null, jobs: [] });
    const rows = (await query(`select data from company_brain.schedule_jobs where $1 = any(crew_ids) and service_date >= ${TODAY}`, [String(id)])).rows.map(r => r.data).sort(order);
    /* 17 Dec: the last three days too, so the crew can still send the review
       link after the job (they forgot, or the customer was not there) */
    const past = (await query(`select data from company_brain.schedule_jobs where $1 = any(crew_ids)
                                and service_date between ${TODAY} - 3 and ${TODAY} - 1`, [String(id)])).rows.map(r => r.data).sort(order).reverse();
    const shape = j => {
      const mine = (j.crews || []).find(c => (c.members || []).some(m => m.id === String(id))) || { trucks: [], members: [] };
      const me = mine.members.find(m => m.id === String(id));
      return {
        date: j.date, window: j.window, number: j.number || j.invoice, customer: j.customer, service: j.service,
        from_town: j.from_town, to_town: j.to_town, hours: j.hours,
        role: me?.role || "Mover", shop: me?.shop || null, trucks: mine.trucks, start: mine.start,
        crew: mine.members.filter(m => m.id !== String(id)).map(m => ({ name: m.name, role: m.role })),
        other_trucks: (j.crews || []).filter(c => c !== mine).map(c => c.trucks.join(" + ")).filter(Boolean)
      };
    };
    res.json({ read_at: await readAt(), jobs: rows.map(shape), recent: past.map(shape).filter(j => j.number) });
  }));
}
