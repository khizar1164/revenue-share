/* Points approvals from the company brain, on the admin page too.
 *
 * Andrew, 1 Dec 2026: "Can you have approvals for truck not out on time show
 * up in revenue dashboard since it ties into that." The brain finds late
 * trucks (Samsara GPS) and late clock-ins (Connecteam) and puts each in its
 * Approvals, where an owner says Yes or No. Those are points, and points live
 * here, so the same approvals are listed on the admin page with the same Yes
 * and No.
 *
 * One list, two places: both read company_brain.actions, and deciding claims
 * the row with "where status = 'pending'", so whichever is pressed first wins
 * and the other shows it as already decided. A Yes here does exactly what the
 * brain's Yes does (the same point rows, the same reasons, the same month
 * lock and the same "already logged" checks), and is written to the brain's
 * change log as decided on the dashboard.
 */
import { query, withTransaction } from "./db.js";
import { lockedMonthFor } from "./locks.js";

const KINDS = ["truck_points", "late_points"];

export async function pendingPointApprovals() {
  const r = await query(
    `select id, kind, title, detail, payload, to_char(created_at at time zone 'America/Chicago', 'Mon DD, HH12:MI am') as created
       from company_brain.actions where status = 'pending' and kind = any($1::text[]) order by created_at`, [KINDS])
    .catch(e => { if (/company_brain/.test(e.message)) return { rows: [] }; throw e; });
  return r.rows.map(a => ({ id: Number(a.id), kind: a.kind, title: a.title, detail: a.detail, created: a.created,
                             day: a.payload?.day || null }));
}

/** Yes or No. Returns { ok, result }; a refusal (locked month, already decided) throws. */
export async function decidePointApproval(id, yes, who = "dashboard admin") {
  const a = (await query(`select id, kind, payload, status from company_brain.actions where id = $1 and kind = any($2::text[])`, [Number(id), KINDS])).rows[0];
  if (!a) throw Object.assign(new Error("that approval does not exist"), { status: 404 });
  if (a.status !== "pending") throw Object.assign(new Error("that one was already decided"), { status: 409 });
  const p = a.payload || {};
  if (yes) {
    const month = await lockedMonthFor(p.day);
    if (month) throw Object.assign(new Error(`${month} is locked, so no points can be added in it. Unlock it first.`), { status: 423 });
  }
  return withTransaction(async c => {
    const claimed = (await c.query(
      `update company_brain.actions set status = $2, decided_by = $3, decided_at = now() where id = $1 and status = 'pending' returning id`,
      [a.id, yes ? "done" : "declined", who])).rows[0];
    if (!claimed) throw Object.assign(new Error("that one was already decided"), { status: 409 });
    if (!yes) {
      await c.query(`update company_brain.actions set result = 'Declined on the dashboard. Nothing changed.' where id = $1`, [a.id]);
      return { ok: true, result: "Declined. Nothing changed." };
    }
    let result;
    if (a.kind === "truck_points") {
      let added = 0;
      for (const emp of p.employee_ids || []) {
        const had = (await c.query(`select 1 from point_events where employee_id = $1 and occurred_on = $2::date and reason ilike 'Truck not out%'`, [emp, p.day])).rows[0];
        if (had) continue;
        const row = (await c.query(
          `insert into point_events (employee_id, occurred_on, delta, reason, job_number, recorded_by, note)
           values ($1, $2::date, -1, $3, $4, 'brain', $5) returning *`,
          [emp, p.day, `Truck not out on time — ${p.minutes} min`, String(p.job || ""), `Approved on the revenue dashboard`])).rows[0];
        await c.query(`insert into company_brain.audit_log (email, action, target, before, after) values ($1, 'truck_points', $2, null, $3)`,
          [who, `point_events ${row.id}`, JSON.stringify(row)]);
        added++;
      }
      result = added ? `1 point taken off ${added} ${added === 1 ? "person" : "people"}.` : "Already taken off; nothing changed.";
    } else {
      const had = (await c.query(`select 1 from point_events where employee_id = $1 and occurred_on = $2::date and reason ilike 'Late%'`, [p.employee_id, p.day])).rows[0];
      if (had) result = "Already logged for that day; nothing changed.";
      else {
        const row = (await c.query(
          `insert into point_events (employee_id, occurred_on, delta, reason, recorded_by, note)
           values ($1, $2::date, $3, $4, 'brain', $5) returning *`,
          [p.employee_id, p.day, p.delta, `Late — ${p.minutes} min`, `Clocked in ${p.clocked}, shift ${p.scheduled}. Approved on the revenue dashboard`])).rows[0];
        await c.query(`insert into company_brain.audit_log (email, action, target, before, after) values ($1, 'late_points', $2, null, $3)`,
          [who, `point_events ${row.id}`, JSON.stringify(row)]);
        result = `${Math.abs(p.delta)} ${Math.abs(p.delta) === 1 ? "point" : "points"} taken off.`;
      }
    }
    await c.query(`update company_brain.actions set result = $2 where id = $1`, [a.id, result]);
    return { ok: true, result };
  });
}
