/* All the point rules on one screen (Matthew, 10 Dec 2026).
 *
 * "Is there a way to have a visual of the point rules like there was before?
 * Like to where I can have it all on one screen to add to the hiring
 * presentation slides."
 *
 * The sheet that existed before (breakroom/points-and-rules.html) was typed by
 * hand on 1 October, so it still said "15 points in a rolling 60 days" after
 * the write-up steps changed in November. This one is built from the same
 * rules the Point rules page edits and the system applies, so it is right on
 * the day it is opened. One 1920x1080 sheet: /admin/rules/sheet to look at,
 * and /api/admin/rules/sheet.png for the slide, drawn by the same headless
 * Chrome that lays out the write-ups.
 */
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { query } from "./db.js";
import { DEFAULT_RULES, fixedRules } from "./admin-pages.js";
import { chromePath } from "../hr/make-fillable.mjs";

const run = promisify(execFile);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const signed = n => (n > 0 ? "+" : "−") + Math.abs(n);

/* Andrew's own wording from the sheet of 28 September and 2 October, which
   nothing in the system works out. Kept word for word. */
const OTHER_RULES = [
  "Individual deductions will be assessed to the responsible employee(s) when there is an isolated incident resulting from failure to follow company procedures, negligence, or preventable employee error.",
  "<b>Lost equipment</b> is an individual deduction.",
  "Any customer issue escalated to Andrew will be entered into the claim process, regardless of reason or severity. Handled without getting to Andrew, it is <b>not</b> a claim.",
  "Claim deductions include a <b>$50 fee</b> toward the third-party claims handler expense.",
  "Must leave <b>2 weeks notice</b> to earn the bonus."
];

async function pointRules() {
  try {
    return (await query(`select label, points from point_rules order by points desc, sort, id`)).rows;
  } catch { return DEFAULT_RULES; }
}

/** A label's note in brackets, or after a dash, set smaller: "Call off — unable to …". */
function label(text) {
  const t = esc(text);
  const dash = t.indexOf(" — ");
  if (dash > 0) return `${t.slice(0, dash)} <small>${t.slice(dash + 3)}</small>`;
  const br = t.indexOf(" (");
  if (br > 0) return `${t.slice(0, br)} <small>${t.slice(br + 1)}</small>`;
  return t;
}
const tone = p => p > 0 ? "plus" : p >= -1 ? "one" : p === -2 ? "two" : p === -3 ? "three" : p <= -10 ? "ten" : "five";

export async function rulesSheetHtml({ toolbar = false, screen = false, crew = null } = {}) {
  /* a mover looking at one month from their own page (#138): a bar back to it,
     and the same page fit as the admin view */
  const bar = toolbar || !!crew;
  const rules = await pointRules();
  const f = fixedRules();
  const asOf = new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "long", day: "numeric", year: "numeric" });
  const rows = rules.map(r => `<div class="r ${tone(Number(r.points))}"><div class="t">${label(r.label)}</div><div class="p">${signed(Number(r.points))}</div></div>`).join("");
  const steps = f.steps.map((s, i) => `<div class="st"><span class="n">${i + 1}</span><div><b>${esc(s.level)}</b><p>${esc(s.what)}</p></div></div>`).join("");
  const other = OTHER_RULES.map(t => `<div class="u"><i></i><p>${t}</p></div>`).join("");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Performance points and rules</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Montserrat:wght@600;700;800;900&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,700&display=swap">
<style>
  :root{--plane:#000;--panel:#111;--panel-2:#1c1c1c;--seam:#2a2a2a;--ink:#fff;--ink-2:#d6d3d1;--ink-3:#8e8a88;
    --brand:#FF5500;--grey:#787576;--good:#2fb36a;--warn:#fab219;--crit:#e0453a;
    --sans:"DM Sans",system-ui,sans-serif;--cond:"Montserrat","DM Sans",system-ui,sans-serif}
  *{box-sizing:border-box}
  html,body{margin:0;background:${bar ? "#2a2a2a" : "var(--plane)"};font-family:var(--sans);color:var(--ink-2)}
  ${screen ? "html,body{width:100%;height:100%;overflow:hidden;cursor:none}" : ""}
  #sheet{width:1920px;height:1080px;background:var(--plane);padding:34px 44px 28px;display:flex;flex-direction:column;gap:20px;overflow:hidden;transform-origin:0 0}
  .top{display:flex;align-items:flex-end;justify-content:space-between;border-bottom:3px solid var(--brand);padding-bottom:14px}
  .brand{font-family:var(--cond);font-weight:900;font-size:40px;letter-spacing:.02em;text-transform:uppercase;color:var(--ink)}
  .brand em{color:var(--brand);font-style:normal}
  .kick{font-family:var(--cond);font-weight:700;font-size:24px;letter-spacing:.14em;text-transform:uppercase;color:var(--grey);margin-left:20px}
  .asof{font-size:19px;color:var(--ink-3)}
  .cols{display:grid;grid-template-columns:1080px 1fr;gap:26px;flex:1;min-height:0}
  .card{background:var(--panel);border:1px solid var(--seam);border-radius:16px;padding:20px 24px;display:flex;flex-direction:column;min-height:0}
  h2{font-family:var(--cond);font-weight:800;font-size:24px;letter-spacing:.1em;text-transform:uppercase;color:var(--ink);margin:0 0 10px}
  h2 span{color:var(--grey);font-size:17px;letter-spacing:.06em;margin-left:12px}
  .rows{display:flex;flex-direction:column;justify-content:space-between;flex:1;min-height:0}
  .r{display:grid;grid-template-columns:1fr 78px;align-items:center;gap:14px;border-top:1px solid var(--seam);padding:3px 0}
  .r:first-child{border-top:0}
  .r .t{font-size:19.5px;line-height:1.22;color:var(--ink)}
  .r .t small{font-size:15.5px;color:var(--ink-3)}
  .r .p{font-family:var(--cond);font-weight:800;font-size:23px;line-height:1.25;text-align:center;border-radius:8px}
  .plus .p{background:var(--good);color:#000} .plus .t{color:#8fe3b0}
  .one .p{background:var(--panel-2);color:var(--ink)}
  .two .p{background:var(--warn);color:#000}
  .three .p{background:#c4521c;color:#fff}
  .five .p{background:var(--crit);color:#fff}
  .ten .p{background:#7d1612;color:#fff;box-shadow:inset 0 0 0 2px var(--crit)}
  .right{display:flex;flex-direction:column;gap:16px;min-height:0}
  .st{display:flex;gap:12px;align-items:flex-start;padding:6px 0}
  .st .n{flex:none;width:30px;height:30px;border-radius:50%;background:var(--brand);color:#fff;font-family:var(--cond);font-weight:800;font-size:16px;display:grid;place-items:center}
  .st b{font-family:var(--cond);font-weight:700;font-size:19px;color:var(--ink)}
  .st p{margin:1px 0 0;font-size:17px;line-height:1.3;color:var(--ink-2)}
  .note{margin:6px 0 0;font-size:15.5px;line-height:1.35;color:var(--ink-3)}
  .hrs{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
  .hrs div{background:var(--panel-2);border-radius:12px;padding:10px 12px}
  .hrs b{display:block;font-family:var(--cond);font-weight:800;font-size:22px;color:var(--ink)}
  .hrs span{font-size:15px;color:var(--ink-3)}
  .u{display:flex;gap:11px;align-items:flex-start;padding:5px 0}
  .u i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--brand);margin-top:9px}
  .u p{margin:0;font-size:16px;line-height:1.32;color:var(--ink-2)} .u b{color:var(--ink)}
  .foot{display:flex;justify-content:space-between;font-size:18px;color:var(--ink-3);border-top:1px solid var(--seam);padding-top:12px}
  .foot b{color:var(--ink-2)}
  /* the viewing page only: the sheet scaled to the window, and two buttons */
  .bar{position:sticky;top:0;z-index:2;display:flex;gap:10px;align-items:center;padding:12px 16px;background:#111;border-bottom:1px solid #2a2a2a;font-family:var(--sans)}
  .bar a,.bar button{font:inherit;font-weight:700;font-size:14px;padding:9px 14px;border-radius:10px;border:1px solid #333;background:#1c1c1c;color:#fff;text-decoration:none;cursor:pointer}
  .bar .go{background:var(--brand);border-color:var(--brand)}
  .bar span{color:#8e8a88;font-size:13.5px;margin-left:6px}
  .wrap{padding:16px;overflow:hidden}
</style></head><body>
${crew ? `<div class="bar"><a href="${crew.who ? `/me/${esc(crew.who)}` : "/me"}?month=${esc(crew.ym)}">&larr; ${crew.who ? "Back" : "My page"}</a><a href="/me/board?month=${esc(crew.ym)}${crew.who ? `&employee=${esc(crew.who)}` : ""}">Board</a>
<span>Rules for ${esc(crew.month)}.${crew.hoursWaived ? " The hours minimum was waived that month." : ""}${crew.current ? "" : " Point values are shown as they are today."}</span></div><div class="wrap" id="wrap">` : ""}
${toolbar ? `<div class="bar"><a href="/admin/rules">&larr; Point rules</a><a class="go" href="/api/admin/rules/sheet.png" download>Download image for slides</a>
<a id="tvRules" hidden target="_blank" rel="noopener">Link for the TV</a>
<span>1920 &times; 1080, the size of a slide. Built from the rules as they are today.</span></div><div class="wrap" id="wrap">` : ""}
<div id="sheet">
  <div class="top"><div><span class="brand">Immediate Movers <em>&amp;</em> Storage</span><span class="kick">Performance points &amp; rules</span></div>
    <div class="asof">As of ${esc(asOf)}</div></div>
  <div class="cols">
    <div class="card"><h2>Performance points <span>What earns and what costs</span></h2><div class="rows">${rows}</div></div>
    <div class="right">
      <div class="card"><h2>Write-ups</h2>${steps}
        <p class="note">After a write-up only new points count. ${f.stepDays} days with no new write-up steps you back down.</p></div>
      <div class="card"><h2>Hours and your bonus</h2><div class="hrs">
        <div><b>${f.minHours}+ hours</b><span>Full share</span></div>
        <div><b>${f.partTimeMin} to ${f.minHours - 1}</b><span>Part share: 60 hours earns 60%</span></div>
        <div><b>Under ${f.partTimeMin}</b><span>No share that month</span></div></div></div>
      <div class="card" style="flex:1"><h2>Other rules</h2>${other}</div>
    </div>
  </div>
  <div class="foot"><span>Everyone starts every month on <b>${f.startPoints} points</b>.</span><span>Your own points, hours and share: <b>share.immediatemover.com</b></span></div>
</div>
${bar ? `</div><script src="/static/rules-sheet-fit.js?v=2"></script>` : ""}
${screen ? `<script src="/static/rules-sheet-fit.js?v=2" data-screen="1"></script>` : ""}
</body></html>`;
}

/** The sheet as a 1920x1080 PNG. */
export async function rulesSheetPng() {
  const work = mkdtempSync(join(tmpdir(), "rules-sheet-"));
  try {
    const htmlPath = join(work, "sheet.html"), out = join(work, "sheet.png");
    writeFileSync(htmlPath, await rulesSheetHtml());
    const chrome = chromePath();
    if (!chrome) throw new Error("this server has no browser installed, so it cannot draw the image");
    await run(chrome, ["--headless", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars",
      "--user-data-dir=" + join(work, "profile"), "--force-device-scale-factor=1", "--window-size=1920,1080",
      "--virtual-time-budget=8000", "--screenshot=" + out, "file:///" + htmlPath.replace(/\\/g, "/")], { timeout: 60000 });
    return readFileSync(out);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function mountRulesSheet(app, wrap, { isAdminRequest, tvTokenOk }) {
  /* The same sheet on the break-room TV (10 Dec, Matthew): OptiSigns shows this
     address as a web page, so a rule changed on the Hub reaches the wall on the
     next reload instead of waiting for someone to swap a picture. Behind the
     board's token, like /tv and /learning: same wall, same audience. */
  app.get("/rules/:token", wrap(async (req, res) => {
    if (!tvTokenOk(req.params.token)) return res.status(404).send("Not found");
    res.set("cache-control", "no-store").type("html").send(await rulesSheetHtml({ screen: true }));
  }));
  app.get("/admin/rules/sheet", wrap(async (req, res) => {
    if (!isAdminRequest(req)) return res.redirect(302, "/admin");
    res.set("cache-control", "no-store").type("html").send(await rulesSheetHtml({ toolbar: true }));
  }));
  app.get("/api/admin/rules/sheet.png", wrap(async (_req, res) => {
    const png = await rulesSheetPng();
    const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    res.set({ "content-type": "image/png", "cache-control": "no-store",
              "content-disposition": `attachment; filename="point-rules-${day}.png"` }).send(png);
  }));
}
