/* Ask for a review, on the crew's own page (15 Dec 2026 meeting).
 *
 * Today's job card has an Ask for a review button. It asks the company brain
 * for that job's review link (one per job and day, so tapping again shows the
 * same one) over the same signed link as crew tasks, and the page shows it as
 * a code for the customer to scan, or a text to send. The brain checks that
 * the job is on today's schedule for the signed-in person.
 */
import { sessionFor, readCookie, isAdminRequest } from "./auth.js";

const brain = () => (process.env.BRAIN_URL || "").replace(/\/$/, "");

export function mountReviewAsk(app, wrap) {
  app.post("/api/me/review-ask", wrap(async (req, res) => {
    /* an admin looking at someone's page (/me/<id>) asks as that person, the
       same rule as their jobs list */
    const asked = String(req.body?.employee || "");
    const m = asked && isAdminRequest(req) ? { id: asked } : await sessionFor(readCookie(req));
    if (!m || !m.id) return res.status(401).json({ error: "not signed in" });
    const job = String(req.body?.job || "").trim();
    if (!/^\d{1,9}$/.test(job)) return res.status(400).json({ error: "which job?" });
    if (!brain() || !process.env.BRAIN_LINK_SECRET) return res.status(503).json({ error: "Review links are not connected yet." });
    const r = await fetch(`${brain()}/hooks/review-ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.BRAIN_LINK_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ employee_id: String(m.id), job_number: job }),
      signal: AbortSignal.timeout(20000)
    });
    const out = await r.json().catch(() => ({ error: "The brain did not answer." }));
    res.status(r.status).json(out);
  }));
}
