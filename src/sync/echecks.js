/* eChecks: say when one actually clears.
 *
 * Andrew, 30 Nov 2026: "This was an echeck and shows pending in MIP and hasnt
 * actually gone through yet. Is there a way to have it show pending for
 * E-Checks and then another when it shows Approved?"
 *
 * The first message comes from the processor's email through Zapier, which
 * says "Approved" the moment the bank accepts the eCheck for processing. The
 * money moves days later. MoveitPro knows the difference: an eCheck sits at
 * status "pending" and turns "captured" once it clears (3 to 6 days for the
 * ones seen in November), or "failed" if it bounces.
 *
 * So this watches MoveitPro's payment list: every eCheck it sees pending is
 * remembered, and when that one changes, the payments channel hears about it.
 * Only changes it watched happen are posted, so the first run is silent and
 * an old eCheck never posts out of nowhere.
 *
 * About 1 request an hour, plus one per pending eCheck that has dropped off
 * the newest 100 payments and one or two when something clears.
 */
import { query } from "../db.js";
import { get, getPayment, getCustomer, getEstimate } from "../moveitpro.js";
import * as discord from "../discord.js";

const isECheck = p => /^(e-?check|ach)$/i.test(String(p?.payment_method ?? p?.payment_method_label ?? ""));
const CLEARED = new Set(["captured", "settled", "succeeded", "completed", "paid"]);
const BOUNCED = new Set(["failed", "voided", "declined", "returned", "chargeback", "refunded"]);
const GIVE_UP_DAYS = 30;

export async function ensureTable() {
  await query(`create table if not exists mip_echecks (
    payment_id    uuid primary key,
    amount_cents  bigint,
    customer_id   uuid,
    surface_type  text,
    surface_id    uuid,
    paid_at       timestamptz,
    status        text not null,
    seen_at       timestamptz not null default now(),
    announced     text,                       -- cleared | failed | gave_up, once posted
    changed_at    timestamptz
  )`);
}

/** What the channel reads. Same shape as the other payment messages. */
export function echeckMessage(payment, { customerName, jobNumber, now = new Date() } = {}) {
  const status = String(payment.status ?? "").toLowerCase();
  const ok = CLEARED.has(status);
  const days = payment.created_at ? Math.max(0, Math.round((now - new Date(payment.created_at)) / 864e5)) : null;
  const out = [
    ok ? "✅ **eCheck Cleared**" : "⚠️ **eCheck Did Not Go Through**",
    "",
    `👤 **Customer:** ${customerName || "—"}`,
    `💲 **Amount:** ${discord.usd(payment.amount_cents)}`
  ];
  if (jobNumber) out.push(`🏷️ **Job #:** ${jobNumber}`);
  out.push(`📅 **Paid on:** ${discord.when(payment.created_at)}`);
  if (ok) out.push(`🏦 **Status:** Money received${days != null ? ` (cleared after ${days} day${days === 1 ? "" : "s"})` : ""}`);
  else out.push(`❌ **Status:** ${status || "failed"} in MoveitPro. The money did not arrive; contact the customer.`);
  return out.join("\n");
}

async function nameOf(customerId) {
  if (!customerId) return null;
  try {
    const c = await getCustomer(customerId);
    return [c?.first_name, c?.last_name].filter(Boolean).join(" ") || c?.name || null;
  } catch { return null; }
}

async function jobNumberOf(type, id) {
  if (!id) return null;
  try {
    if (type === "dispatch_job") {
      const r = (await query(`select estimate_number, invoice_number from mip_jobs where job_id = $1`, [id])).rows[0];
      return r?.estimate_number ?? r?.invoice_number ?? null;
    }
    if (type === "estimate") {
      const e = await getEstimate(id);
      return e?.estimate_number ?? e?.number ?? e?.invoice_number ?? null;
    }
  } catch { /* a missing number costs a line, not the message */ }
  return null;
}

/** One pass. dryRun: work it out, post and store nothing. */
export async function watchEChecks({ dryRun = false, now = new Date() } = {}) {
  await ensureTable();
  const list = await get(`/v1/payments?limit=100`);
  const recent = (Array.isArray(list) ? list : list?.items ?? []).filter(p => isECheck(p) && p.kind !== "refund" && p.kind !== "void");
  const byId = new Map(recent.map(p => [p.id, p]));
  const known = new Map((await query(`select * from mip_echecks`)).rows.map(r => [r.payment_id, r]));
  const out = { seen: recent.length, started_watching: 0, cleared: 0, failed: 0, gave_up: 0, still_pending: 0, posted: [] };

  /* new eChecks: remember them. Only a pending one can later be announced. */
  for (const p of recent) {
    if (known.has(p.id)) continue;
    const pending = String(p.status).toLowerCase() === "pending";
    if (!dryRun) await query(
      `insert into mip_echecks (payment_id, amount_cents, customer_id, surface_type, surface_id, paid_at, status, announced)
       values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (payment_id) do nothing`,
      [p.id, p.amount_cents ?? null, p.customer_id ?? null, p.surface_entity_type ?? null, p.surface_entity_id ?? null,
       p.created_at ?? null, String(p.status ?? ""), pending ? null : "already_settled"]);
    if (pending) out.started_watching++;
  }

  /* the ones being watched: has anything changed? */
  for (const r of known.values()) {
    if (r.announced || String(r.status).toLowerCase() !== "pending") continue;
    let p = byId.get(r.payment_id);
    if (!p) { try { p = await getPayment(r.payment_id); } catch (e) { if (e.status === 404) p = { ...r, id: r.payment_id, status: "voided" }; else continue; } }
    const status = String(p.status ?? "").toLowerCase();
    const age = (now - new Date(r.paid_at ?? r.seen_at)) / 864e5;
    let what = CLEARED.has(status) ? "cleared" : BOUNCED.has(status) ? "failed" : null;
    if (!what && age > GIVE_UP_DAYS) what = "gave_up";
    if (!what) { out.still_pending++; continue; }
    out[what === "gave_up" ? "gave_up" : what]++;
    if (what !== "gave_up") {
      const [customerName, jobNumber] = await Promise.all([
        nameOf(p.customer_id ?? r.customer_id),
        jobNumberOf(p.surface_entity_type ?? r.surface_type, p.surface_entity_id ?? r.surface_id)
      ]);
      const msg = echeckMessage({ ...p, created_at: p.created_at ?? r.paid_at, amount_cents: p.amount_cents ?? r.amount_cents }, { customerName, jobNumber, now });
      out.posted.push(msg);
      if (!dryRun) await discord.toPayments(msg);
    }
    if (!dryRun) await query(`update mip_echecks set status = $2, announced = $3, changed_at = now() where payment_id = $1`,
      [r.payment_id, status || r.status, what]);
  }
  return out;
}

/** The line the scheduler logs. */
export async function runEChecks(o = {}) {
  const r = await watchEChecks(o);
  return `eChecks: ${r.still_pending} pending, ${r.cleared} cleared, ${r.failed} failed` +
         (r.started_watching ? `, ${r.started_watching} new` : "") + (r.gave_up ? `, ${r.gave_up} stopped watching after ${GIVE_UP_DAYS} days` : "");
}
