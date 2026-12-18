/* Helping the company's posts, on the crew's own page (18 Dec 2026).
 *
 * Andrew wants the crew to like, comment on and share the company's Facebook and
 * Instagram posts, and to reward it. The week's posts show on the crew's Home
 * page with buttons to open them; the crew give their Facebook name and Instagram
 * username once so the brain can spot their comments. Like tasks, this page keeps
 * nothing itself: it asks the brain over the signed link, for the signed-in person.
 */
import express from "express";
import { query } from "./db.js";
import { me, ask, pass } from "./crew-tasks.js";

export function mountCrewSocial(app, wrap, { isAdminRequest = () => false, previewing = false } = {}) {
  const signedIn = fn => wrap(async (req, res) => {
    const m = await me(req);
    if (!m) return res.status(401).json({ error: "not signed in" });
    return fn(req, res, m);
  });
  /* the crew member's own card; an admin viewing their page (/me/:id) sees it read only */
  app.get("/api/me/social", wrap(async (req, res) => {
    const m = await me(req);
    if (m) return pass(await ask("GET", "/hooks/crew/social", { email: m.email }), res);
    const id = String(req.query.employee || "");
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(isAdminRequest(req) || previewing)) return res.status(401).json({ error: "not signed in" });
    const e = (await query(`select lower(email) as email from employees where id = $1`, [id])).rows[0];
    if (!e?.email) return res.status(404).json({ error: "no email for this person" });
    const r = await ask("GET", "/hooks/crew/social", { email: e.email });
    if (!r.ok) return pass(r, res);
    res.json({ ...(await r.json()), view: true });
  }));
  app.post("/api/me/social/handles", express.json({ limit: "8kb" }), signedIn(async (req, res, m) =>
    pass(await ask("POST", "/hooks/crew/social/handles", { email: m.email, json: { fb_name: req.body?.fb_name, ig_username: req.body?.ig_username } }), res)));
  app.post("/api/me/social/:id/act", express.json({ limit: "8kb" }), signedIn(async (req, res, m) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: "bad post" });
    pass(await ask("POST", `/hooks/crew/social/${req.params.id}/act`, { email: m.email, json: { act: req.body?.act } }), res);
  }));
}
