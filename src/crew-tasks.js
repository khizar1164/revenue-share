/* Crew tasks on the crew's own page (3 Dec 2026).
 *
 * Jill assigns a task to someone on the crew in the company brain. It shows at
 * the top of that person's page here, and only theirs: the board appears only
 * when they have a task. They tick it done, reply, tick the checklist or add a
 * photo of the finished work, and it all lands back in the brain's task.
 *
 * This page never reads or changes tasks itself: it asks the brain over the
 * same signed link as job photos (BRAIN_URL, BRAIN_LINK_SECRET), passing the
 * signed-in person's email, and the brain only answers about tasks that
 * person is on.
 *
 * Notifications: the phone signs up here with the brain's key, into the
 * brain's crew_push_subscriptions table (same database), and the brain sends
 * them. On an iPhone that only works once the page is on the home screen.
 */
import express from "express";
import { query } from "./db.js";
import { sessionFor, readCookie } from "./auth.js";

export async function me(req) {
  const m = await sessionFor(readCookie(req));
  return m && m.id && m.email ? m : null;
}
const brain = () => (process.env.BRAIN_URL || "").replace(/\/$/, "");
export async function ask(method, path, { email, json = null, raw = null, type = null } = {}) {
  if (!brain() || !process.env.BRAIN_LINK_SECRET) throw Object.assign(new Error("tasks are not connected yet"), { status: 503 });
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`${brain()}${path}${email ? `${sep}email=${encodeURIComponent(email)}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${process.env.BRAIN_LINK_SECRET}`, ...(json ? { "content-type": "application/json" } : raw ? { "content-type": type || "application/octet-stream" } : {}) },
    body: json ? JSON.stringify({ ...json, email }) : raw || undefined,
    signal: AbortSignal.timeout(60000)
  });
  return r;
}
export async function pass(r, res) {
  const ct = r.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.status(r.status).json(await r.json());
  res.status(r.status).type(ct || "application/octet-stream").set("cache-control", "private, max-age=3600").send(Buffer.from(await r.arrayBuffer()));
}

export function mountCrewTasks(app, wrap, { isAdminRequest = () => false, previewing = false } = {}) {
  const signedIn = fn => wrap(async (req, res) => {
    const m = await me(req);
    if (!m) return res.status(401).json({ error: "not signed in" });
    return fn(req, res, m);
  });
  /* "View as" (#142): an admin sees someone's tasks as they do, read only */
  app.get("/api/me/tasks", wrap(async (req, res) => {
    const m = await me(req);
    if (m) return pass(await ask("GET", "/hooks/crew/tasks", { email: m.email }), res);
    const id = String(req.query.employee || "");
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(isAdminRequest(req) || previewing)) return res.status(401).json({ error: "not signed in" });
    const e = (await query(`select lower(email) as email from employees where id = $1`, [id])).rows[0];
    if (!e?.email) return res.json({ tasks: [], done: [], view: true });
    const r = await ask("GET", "/hooks/crew/tasks", { email: e.email });
    if (!r.ok) return pass(r, res);
    res.json({ ...(await r.json()), view: true });
  }));
  app.post("/api/me/tasks/:id", signedIn(async (req, res, m) =>
    pass(await ask("POST", `/hooks/crew/tasks/${encodeURIComponent(req.params.id)}`, { email: m.email, json: req.body || {} }), res)));
  app.post("/api/me/tasks/:id/photo", express.raw({ type: () => true, limit: 25 * 1024 * 1024 }), signedIn(async (req, res, m) =>
    pass(await ask("POST", `/hooks/crew/tasks/${encodeURIComponent(req.params.id)}/photo?name=${encodeURIComponent(String(req.query.name || "photo.jpg"))}`,
      { email: m.email, raw: req.body, type: req.get("content-type") }), res)));
  app.get("/api/me/task-files/:fid", signedIn(async (req, res, m) => pass(await ask("GET", `/hooks/crew/files/${encodeURIComponent(req.params.fid)}`, { email: m.email }), res)));

  /* notifications on this phone */
  app.get("/api/me/push", signedIn(async (req, res, m) => {
    const r = await ask("GET", "/hooks/crew/push-key");
    const key = r.ok ? (await r.json()).key : null;
    const on = (await query(`select count(*)::int as n from company_brain.crew_push_subscriptions where email = $1`, [m.email.toLowerCase()])).rows[0].n;
    res.json({ key, devices: on });
  }));
  app.post("/api/me/push", signedIn(async (req, res, m) => {
    const s = req.body?.subscription;
    if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) return res.status(400).json({ error: "that phone did not give a subscription" });
    await query(`insert into company_brain.crew_push_subscriptions (endpoint, email, employee_id, keys, user_agent)
                 values ($1,$2,$3,$4,$5) on conflict (endpoint) do update set email = excluded.email, employee_id = excluded.employee_id, keys = excluded.keys, failures = 0`,
      [String(s.endpoint).slice(0, 1000), m.email.toLowerCase(), m.id, JSON.stringify({ p256dh: s.keys.p256dh, auth: s.keys.auth }), String(req.get("user-agent") || "").slice(0, 300)]);
    res.json({ ok: true });
  }));
  app.post("/api/me/push/test", signedIn(async (req, res, m) => pass(await ask("POST", "/hooks/crew/test", { email: m.email, json: {} }), res)));
}
