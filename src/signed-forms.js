/* The Signed forms page (Jill, 12 December 2026).
 *
 * Jill asked to see the filled and signed forms for each job (Bills of
 * Lading, liability releases, donation forms, storage terms) without going
 * into MoveitPro, here and in the company brain. MoveitPro lists them per
 * estimate, each with a link that works for about an hour.
 *
 * The search runs on the company brain's copy of MoveitPro in the shared
 * database (company_brain.mip_records), by job number or customer name, so it
 * costs no MoveitPro requests. Only the jobs found are asked for their
 * documents, and Open asks MoveitPro for a fresh link at that moment.
 * Nothing is copied or kept here. Admin only (the /api/admin guard).
 */
import { query } from "./db.js";
import { get as mipGet, configured as mipConfigured } from "./moveitpro.js";

const MAX_JOBS = 8;
const KIND = d => d.kind === "file" ? "Uploaded file" : d.document_type === "bol" ? "Bill of Lading" : d.document_type === "pdf_overlay" ? "Form" : "Signed document";
const documentsOf = async id => { const d = await mipGet(`/v1/estimates/${encodeURIComponent(id)}/documents`); return Array.isArray(d) ? d : []; };

async function mirrorReady() {
  return Boolean((await query(`select to_regclass('company_brain.mip_records') as t`)).rows[0].t);
}

export function mountSignedForms(app, wrap) {
  app.get("/api/admin/signed-forms", wrap(async (req, res) => {
    res.set("cache-control", "no-store");
    if (!mipConfigured()) return res.status(503).json({ error: "MoveitPro is not connected to the hub" });
    if (!(await mirrorReady())) return res.status(503).json({ error: "the company brain's copy of MoveitPro is not here yet" });
    const s = String(req.query.q || "").trim().replace(/^#/, "");
    if (s.length < 2) return res.json({ jobs: [] });
    const num = /^\d{3,7}$/.test(s);
    const name = `trim(coalesce(c.data->>'first_name', '') || ' ' || coalesce(c.data->>'last_name', ''))`;
    const rows = (await query(
      `select e.id, e.data->>'estimate_number' as number, e.data->>'status' as status,
              coalesce(e.data->>'effective_service_date', e.data->>'service_date') as service_date, e.data->>'service_type' as service_type,
              ${name} as customer, c.data->>'company_name' as company
         from company_brain.mip_records e
         left join company_brain.mip_records c on c.resource = 'customers' and c.id = e.data->>'prospect_id'
        where e.resource = 'estimates' and e.data->>'status' in ('booked', 'completed')
          and ${num ? `e.data->>'estimate_number' = $1` : `(${name} ilike '%' || $1 || '%' or c.data->>'company_name' ilike '%' || $1 || '%')`}
        order by coalesce(e.data->>'effective_service_date', e.data->>'service_date') desc nulls last
        limit ${MAX_JOBS + 1}`, [s])).rows;
    const jobs = await Promise.all(rows.slice(0, MAX_JOBS).map(async r => {
      let docs = [], error = null;
      try { docs = await documentsOf(r.id); } catch (e) { error = "MoveitPro did not answer for this job"; console.warn("signed forms:", e.message); }
      return { estimate_id: r.id, number: r.number, status: r.status, service_date: r.service_date, service_type: r.service_type,
               customer: r.customer || r.company || "Customer", error,
               docs: docs.map(d => ({ id: d.id, name: d.name, kind: KIND(d), signed_at: d.signed_at || null }))
                         .sort((a, b) => (b.signed_at ? 1 : 0) - (a.signed_at ? 1 : 0) || String(a.name).localeCompare(String(b.name))) };
    }));
    res.json({ jobs, more: rows.length > MAX_JOBS });
  }));

  /* a fresh link, asked for when someone opens the form */
  app.get("/api/admin/signed-forms/:est/:doc", wrap(async (req, res) => {
    res.set("cache-control", "no-store");
    const d = (await documentsOf(req.params.est)).find(x => String(x.id) === String(req.params.doc));
    if (!d) return res.status(404).type("text").send("That form is no longer on the job in MoveitPro.");
    if (!d.url || !/^https:\/\//.test(d.url)) return res.status(409).type("text").send("MoveitPro is still preparing that file. Try again in a minute.");
    res.redirect(302, d.url);
  }));
}
