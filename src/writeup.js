/* Build one person's disciplinary notice, from their actual record.
 *
 * Andrew, 9 October: Matthew should be able to pick a name and get the write-up,
 * rather than asking for one. So everything the notice needs is assembled here
 * from the same points the dashboard shows, the notice is filled, and Chrome
 * turns it into a PDF with the supervisor's boxes as real form fields.
 *
 * The honest limits of what this can say, which are design decisions rather
 * than gaps:
 *
 *   Claims are recorded against a job, not against a person. So a claim is
 *   only ever stated as "a claim of £X is recorded against job N, and you were
 *   on the crew for that job". It never says somebody cost the company money,
 *   because the data does not know that and a write-up is not the place to
 *   guess.
 *
 *   Nothing here decides anything. Crossing 15 means a conversation is due;
 *   the handbook (6.2) leaves the decision with the supervisor either way.
 *
 *   The three supervisor boxes come out empty and editable. The system knows
 *   what happened; it does not know what was said in the last conversation or
 *   what Matthew is going to ask for, and inventing either would be worse than
 *   leaving the box blank.
 */
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, pointNote, hasColumn } from "./db.js";
import { RULES } from "./calc.js";
import { fill, valueFor, fieldValues } from "../hr/render-notice.mjs";
import { STEPS } from "./steps.js";
import { stepsFor, cleanStep } from "./steps-db.js";
import { makeFillable, printFlat } from "../hr/make-fillable.mjs";

const day = d => String(d).slice(0, 10);

/** Everything the notice needs about one person, over the rolling window. */
export async function noticeData(employeeId, { days = RULES.disciplineDays, issued, noticeId } = {}) {
  const who = await query(
    `select id, full_name, code_name, status from employees where id = $1`, [employeeId]);
  if (!who.rowCount) throw new Error("no such person");
  const person = who.rows[0];

  /* The window comes from the open notice when there is one.
   *
   * Andrew, 3 November: "if I don't do the write up that day and points fall
   * off, what date does it end up going by?" He cannot always write somebody
   * up the same day -- "we haven't seen the mover come back from a job yet" --
   * and recomputing the window at the moment the button is pressed means the
   * document understates whatever triggered it. Julio crossed on 30 October at
   * 18 points over a window opening 31 August; by 5 November the live count
   * read 23 over a window opening 6 September, and the early-September
   * incidents that caused it had aged out.
   *
   * discipline_notices has recorded every crossing since 3 October, with the
   * points and the window frozen as they were. Nothing new had to be captured;
   * the document was reading the wrong number. So it reads the notice, and
   * Matthew can print it today or in three weeks and get what actually
   * happened.
   *
   * Without an open notice it still builds, from the live window, for an
   * informal conversation. The two are stamped differently so nobody has to
   * guess which they are holding. */
  /* Andrew, 20 November: view or download any write-up already raised, open
     or closed, issued or not. With a notice id it is built from that notice's
     own frozen record, so it prints the same today as the day it was raised. */
  const open = noticeId ? await query(
    `select level, lost, window_from::text as f, window_to::text as t,
            raised_at::date::text as raised, ${await hasColumn("discipline_notices", "outcome_on") ? "outcome_on::text" : "null"} as given
       from discipline_notices where id = $1 and employee_id = $2`, [noticeId, employeeId])
    : issued ? { rowCount: 0, rows: [] } : await query(
    `select level, lost, window_from::text as f, window_to::text as t,
            raised_at::date::text as raised
       from discipline_notices
      where employee_id = $1 and cleared_at is null
      order by case level when 'termination' then 3 when 'suspension' then 2 else 1 end desc,
               raised_at desc
      limit 1`, [employeeId]);
  const notice = open.rows[0] ?? null;
  if (noticeId && !notice) throw new Error("no such write-up");

  const windowTo = notice ? notice.t : day(issued ?? new Date().toISOString());
  /* From November 2026 a write-up covers the points counted for its step,
     from the day that count began (inclusive). One printed on request covers
     the points counting toward the next step today. */
  let stepMode = false, stepNow = null;
  let windowFrom;
  if (notice && notice.f >= STEPS.from) {
    stepMode = true;
    windowFrom = notice.f;
  } else if (!notice && windowTo >= STEPS.from) {
    stepMode = true;
    stepNow = (await stepsFor(windowTo, [employeeId])).get(employeeId) ?? cleanStep(windowTo);
    windowFrom = stepNow.count_from;
  } else {
    windowFrom = notice
      ? notice.f
      : day(new Date(new Date(windowTo).getTime() - days * 864e5).toISOString());
  }

  /* Every deduction in the window, oldest first, which is how the table on
     page 1 reads: a sequence rather than a league table. */
  const incidents = (await query(
    `select to_char(occurred_on, 'YYYY-MM-DD') as date, delta, reason,
            ${await pointNote()} as note
       from point_events
      where employee_id = $1
        and delta < 0
        and recorded_by is distinct from 'demo'
        and occurred_on ${stepMode ? ">=" : ">"} $2::date
        and occurred_on <= $3::date
      order by occurred_on, id`, [employeeId, windowFrom, windowTo])).rows
    .map(i => ({ ...i, delta: Number(i.delta) }));

  /* Claims on jobs this person crewed. The join is the only link that exists:
     claims carry a job number, and job_crew says who was on that job, from
     MoveitPro and from SmartMoving's history. The old tables are read only
     until migration 021 has been run. */
  const crewJoin = await hasColumn("job_crew", "job_ref")
    ? `join job_crew jc on jc.job_number = c.job_number
       join employees e on e.id = jc.employee_id`
    : `join sm_jobs j        on j.job_number = c.job_number
       join sm_job_crew jc   on jc.job_id = j.job_id
       join employees e      on e.sm_crew_id = jc.sm_crew_id`;
  const claims = (await query(
    `select distinct to_char(c.occurred_on, 'YYYY-MM-DD') as date,
            c.job_number, c.amount, c.reason
       from claims c
       ${crewJoin}
      where e.id = $1
        and c.occurred_on >  $2::date
        and c.occurred_on <= $3::date
      order by date`, [employeeId, windowFrom, windowTo])).rows
    .map(c => ({ ...c, amount: Number(c.amount), onCrew: true }));

  /* Where they stand today, not where they stood when the month opened. */
  const now = await query(
    `select coalesce(sum(delta), 0)::int as pts
       from point_events
      where employee_id = $1
        and recorded_by is distinct from 'demo'
        and date_trunc('month', occurred_on) = date_trunc('month', $2::date)`,
    [employeeId, windowTo]);

  return {
    employee: person.full_name,
    supervisor: process.env.WRITEUP_SUPERVISOR || "Matthew Brown",
    /* the day it was actually given, when that has been recorded */
    issued: notice?.given || windowTo,
    pointsNow: Number(now.rows[0].pts) + RULES.startPoints,
    windowFrom, windowTo,
    incidents, claims,
    value: valueFor(incidents),

    /* Which of the two documents this is. A notice raised on a date is the
       record of a threshold being crossed; one issued on request is a
       conversation somebody chose to have. Both are legitimate and they are
       not the same thing, so the document says which. */
    stepMode,
    level: notice ? notice.level : stepNow ? stepNow.level : null,
    raisedOn: notice ? notice.raised : null,
    lostAtCrossing: notice ? Number(notice.lost) : null,
    basis: notice ? "raised" : "requested"
  };
}

/**
 * The finished PDF, as bytes.
 *
 * Both Chrome passes happen in a directory of this call's own, so two people
 * generating at once cannot read each other's half-written files, and the
 * directory goes whether or not it worked.
 */
export async function writeUpPdf(employeeId, opts = {}) {
  const data = await noticeData(employeeId, opts);
  const work = mkdtempSync(join(tmpdir(), "writeup-"));
  try {
    const htmlPath = join(work, "notice.html");
    const outPath = join(work, "notice.pdf");
    /* 9 Dec: the step-mode wording made page 1 taller, so notices with five or
       more incidents ran page 1 over and Matthew got "did not fit its pages".
       The table-weight rule only guesses; when the guess is wrong, give the
       incidents table a page of its own and build once more. 10 Dec: a long
       "Why this matters" with claims ran its page over too (Julio), so the
       last try also gives "What the record shows" a page of its own. */
    const tries = [{}, { tableOwnPage: true }, { tableOwnPage: true, recordOwnPage: true }];
    for (let i = 0; i < tries.length; i++) {
      writeFileSync(htmlPath, fill(data, { fillable: true, ...tries[i] }));
      try { await makeFillable({ htmlPath, outPath, values: fieldValues(data) }); break; }
      catch (e) { if (i === tries.length - 1 || !/overflowed|cannot be trusted/i.test(e.message)) throw e; }
    }
    return { bytes: readFileSync(outPath), data };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The write-up as sent to be signed on the Hub (Matthew, 10 Dec 2026), with the
 * supervisor's boxes as sent, and the person's comment and typed signature once
 * they have signed. A plain PDF: there is nothing left to fill in.
 *
 * s is the writeup_signing row. html: true returns the page instead of a PDF,
 * which is what the person reads on their phone before signing.
 */
export async function signingDocument(s, { html = false } = {}) {
  const data = await noticeData(s.employee_id, { noticeId: String(s.notice_id) });
  const chicago = t => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  Object.assign(data, {
    supervisor: s.supervisor || data.supervisor,
    prior: s.prior || "", required: s.required || "", comments: s.comments || "",
    employeeComments: s.employee_comments || "",
    sentBy: { name: s.supervisor || data.supervisor, on: chicago(s.sent_at) },
    signed: s.signed_at ? {
      name: s.signed_name, on: chicago(s.signed_at), ip: s.signed_ip || null,
      at: new Date(s.signed_at).toLocaleString("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" }) + " Central"
    } : null,
    refused: !s.signed_at && s.refused_at ? { on: chicago(s.refused_at), note: s.refused_note || "" } : null
  });
  if (!data.issued || s.signed_at) data.issued = data.signed?.on || data.issued;
  const page = fill(data, { fillable: false });
  if (html) return { html: page, data };
  const work = mkdtempSync(join(tmpdir(), "writeup-signed-"));
  try {
    const htmlPath = join(work, "notice.html");
    writeFileSync(htmlPath, page);
    return { bytes: await printFlat(htmlPath, work), data };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A filename somebody can find again in their downloads folder. */
export function writeUpFilename(data) {
  const name = data.employee.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `write-up-${name}-${data.issued}.pdf`;
}
