/* The calculation engine.
 *
 * Everything here is derived at read time from the dated rows in the database.
 * Nothing is stored back until a month is locked, so a figure on the TV can
 * never drift away from the events that produced it.
 *
 * The one subtle part is forfeit-and-redistribute. When someone walks off
 * without two weeks notice they lose their share and it goes to the crew who
 * picked up the slack. That means two splits get calculated:
 *
 *   pass A — includes the leaver, and tells us what they WOULD have earned.
 *            That is the red number on the TV.
 *   pass B — excludes them, and is what actually pays. Everyone else's share
 *            rises to absorb the gap, so the pool always pays out in full.
 */

import { query, pointNote, hasColumn } from "./db.js";
import { STEPS, addDays } from "./steps.js";
import { stepsFor, cleanStep, todayHere } from "./steps-db.js";

/* The last day a month's write-up steps are worked out to: its final day, or
   today while it is still running. */
function stepAsOf(period) {
  const [y, m] = period.split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  const end = addDays(next, -1), today = todayHere();
  return end < today ? end : today;
}
const stepMonth = period => period >= STEPS.from;

export const RULES = {
  commissionRate: 0.02,      // 2% of completed revenue
  /* How the pool splits. Andrew, 11 September: points 50, reviews 35, and
     hours worked become a weighted factor at 15 — was 60 / 40 / none. */
  pointsShare:    0.50,
  reviewsShare:   0.35,
  hoursShare:     0.15,
  startPoints:    15,        // everyone begins each month here
  minHours:       100,       // eligibility gate — Andrew, 14 September (was 75)
  /* Part time (Matthew and Andrew, 18 November): under the 100-hour gate but
     at least partTimeMin, you are paid your share times hours / 100, so 60
     hours earns 60% of it. What a part-timer does not get goes to everyone
     who made the full 100. Months before partTimeFrom keep the old rule, so a
     month already worked out does not change underneath anyone. */
  partTimeMin:    40,
  partTimeFrom:   "2026-11-01",
  disciplineDays: 60,        // rolling window
  warnAt:         15,
  suspendAt:      30,
  terminateAt:    45
};

const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const periodOf = (y, m) => `${y}-${String(m).padStart(2, "0")}-01`;

/* ------------------------------------------------------------ gathering ---- */

async function gather(period) {
  /* the most recent report reading for the month */
  /* the five reads below do not depend on each other, so they run together:
     one at a time they were most of the admin page's wait (1 Dec) */
  const revenueQ = query(
    `select completed_revenue, completed_jobs, captured_at
       from revenue_snapshots
      where period = $1
      order by captured_at desc
      limit 1`, [period]);

  /* By the month the claim was settled, not the month of the job.
     Andrew, 3 November: a claim is often "not resolved for a month to two
     months later", and attributing it to the job's month reopened a month
     whose pool had already been quoted. Three claims did exactly that to
     October after he had approved it, taking the pool down $374.50 with
     nothing announcing it. occurred_on still says which job it was. */
  /* resolved_on is named only once it exists. Render deploys on a push and
     nothing runs the migrations, so there is always a window where the code is
     ahead of the schema, and Postgres rejects a whole statement that names a
     column it does not have. Falling back to occurred_on is the old behaviour,
     which is wrong in the way described above but not broken. */
  const claimMonth = await hasColumn("claims", "resolved_on") ? "resolved_on" : "occurred_on";
  const claimsQ = query(
    `select coalesce(sum(amount), 0)::float8 as total, count(*)::int as n
       from claims
      where date_trunc('month', ${claimMonth}) = $1::date`, [period]);

  /* one row per employee with everything they earned this month */
  const peopleQ = query(
    `select e.id, e.code_name, e.full_name, e.status, e.sm_crew_id,

            coalesce(h.hours, 0)::float8 as hours,

            coalesce((select sum(pe.delta) from point_events pe
                       where pe.employee_id = e.id
                         and date_trunc('month', pe.occurred_on) = $1::date), 0)::int
              as point_delta,

            coalesce((select sum(r.points) from review_credits rc
                        join reviews r on r.id = rc.review_id
                       where rc.employee_id = e.id
                         and date_trunc('month', r.occurred_on) = $1::date), 0)::int
              as review_points,

            coalesce((select sum(a.amount) from adjustments a
                       where a.employee_id = e.id and a.kind = 'bonus'
                         and date_trunc('month', a.occurred_on) = $1::date), 0)::float8
              as bonuses,

            coalesce((select sum(a.amount) from adjustments a
                       where a.employee_id = e.id and a.kind = 'deduction'
                         and date_trunc('month', a.occurred_on) = $1::date), 0)::float8
              as deductions,

            /* demo rows set a points figure for a comparison; they are not
               anything the person did, so they never count as discipline —
               and the 60-day window would otherwise carry them into a live month */
            /* The window ends today, or at month end for a month already over.
               Andrew, 3 November: Julio read 21 points in October and 11 in
               November, "which isn't true". Counting back 60 days from the end
               of the selected month puts that end in the future while the month
               is still running, which drags the start forward and hides
               September. least() pins it to today instead, so the current month
               tells the truth and a closed month still shows the window as it
               stood when it closed, rather than shifting under anyone. */
            coalesce((select -sum(pe.delta) from point_events pe
                       where pe.employee_id = e.id and pe.delta < 0
                         and pe.recorded_by is distinct from 'demo'
                         and pe.occurred_on >  least($1::date + interval '1 month', current_date)
                                               - ($2 || ' days')::interval
                         and pe.occurred_on <= least($1::date + interval '1 month', current_date)), 0)::int
              as discipline_lost

       from employees e
       left join hours h on h.employee_id = e.id and h.period = $1::date
      /* Someone who gave notice still worked part of the month they left, so
         they stay on this month's roster and drop off the next one. They are
         not paid and they count towards nothing. */
      where e.is_mover
        and (e.status not in ('left', 'no_notice')
             or (e.ended_on >= $1::date and e.ended_on < $1::date + interval '1 month'))
      order by e.code_name`,
    [period, RULES.disciplineDays]);

  const settingsQ = query(
    `select hours_gate_waived, note from month_settings where period = $1::date`, [period]);

  /* What each person brings in from the months before this one. Attached here
     rather than worked out in computeSplit, which is deliberately pure. */
  const carryQ = pointCarry(period);
  const [revenue, claims, people, settings, carry] = await Promise.all([revenueQ, claimsQ, peopleQ, settingsQ, carryQ]);

  return {
    revenue:  revenue.rows[0] ?? null,
    claims:   claims.rows[0],
    people:   people.rows.map(p => ({ ...p, point_carry: carry.get(p.id) ?? 0 })),
    settings: settings.rows[0] ?? { hours_gate_waived: false, note: null }
  };
}

/* What each person carries into a month from the months before it.
 *
 * Andrew, 9 October: "a negative point balance carries over against the start
 * of the following months points."
 *
 * Until now a bad month stopped at zero. Someone who started at 15 and lost 20
 * finished on 0, exactly like someone who lost 15, and the extra 5 vanished at
 * midnight on the 31st. That let a month be so bad that the rest of it was
 * free. Now the overflow follows them.
 *
 * It has to be folded month by month, and that is the part worth being careful
 * about. The carry is not a running total of everything ever lost — a quiet
 * month clears it. Someone carrying -5 into a month where nothing happens
 * starts at 15, ends at 10, and carries nothing into the month after. Only the
 * amount a month finishes *below zero* survives it, so the rule can never
 * accumulate into a debt nobody can work off.
 *
 * Every month in the range is folded, including the ones with no entries at
 * all, because those are exactly the months that clear a carry. Folding only
 * the months that have events would carry a penalty straight past the month
 * that was meant to settle it.
 */
export async function pointCarry(period, rules = RULES) {
  const start = PROGRAM_START.slice(0, 7);
  const target = String(period).slice(0, 7);
  if (target <= start) return new Map();           // nothing before the first month

  const r = await query(
    `select employee_id,
            to_char(date_trunc('month', occurred_on), 'YYYY-MM') as month,
            sum(delta)::int as delta
       from point_events
      where recorded_by is distinct from 'demo'
        and occurred_on >= $1::date
        and date_trunc('month', occurred_on) < $2::date
      group by employee_id, 2`, [PROGRAM_START, period]);

  /* employee -> month -> delta */
  const byPerson = new Map();
  for (const row of r.rows) {
    if (!byPerson.has(row.employee_id)) byPerson.set(row.employee_id, new Map());
    byPerson.get(row.employee_id).set(row.month, Number(row.delta));
  }

  const months = monthsBetween(start, target);     // start .. the month before target
  const carry = new Map();
  for (const [employeeId, deltas] of byPerson) {
    let c = 0;
    for (const m of months) {
      const balance = rules.startPoints + (deltas.get(m) ?? 0) + c;
      c = Math.min(0, balance);
    }
    if (c < 0) carry.set(employeeId, c);
  }
  return carry;
}

/** "2026-09" .. up to but not including "2026-12" */
export function monthsBetween(fromYM, toYM) {
  const out = [];
  let [y, m] = fromYM.split("-").map(Number);
  const [ty, tm] = toYM.split("-").map(Number);
  while (y < ty || (y === ty && m < tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

/* ------------------------------------------------------------ the split ---- */

export function computeSplit(raw, rules = RULES) {
  const revenue    = Number(raw.revenue?.completed_revenue ?? 0);
  const claimTotal = Number(raw.claims?.total ?? 0);

  const commission = revenue * rules.commissionRate;
  const pool       = Math.max(0, commission - claimTotal);
  const pointsPool = pool * rules.pointsShare;
  const reviewPool = pool * rules.reviewsShare;
  const hoursPool  = pool * rules.hoursShare;

  /* A waived month lets everyone on the roster share regardless of hours. The
     roster is built from people who actually worked jobs, so this never pays
     someone who was not there. */
  const waived = !!raw.settings?.hours_gate_waived;

  /* Part time applies from partTimeFrom on. Without a period (the tests build
     months by hand) it is off unless the rules say otherwise. */
  const partOn = rules.partTimeMin != null &&
    (rules.partTime === true || (raw.period != null && raw.period >= rules.partTimeFrom));

  /* shape each person before any money is assigned */
  const rows = raw.people.map(p => {
    /* Andrew, 9 October: a month that finishes below zero carries the
       difference into the next one. The floor at zero stays — nobody's share
       is ever negative — but the overflow is no longer forgiven. */
    const carried = Number(p.point_carry ?? 0);
    const balance = rules.startPoints + Number(p.point_delta) + carried;
    const points  = Math.max(0, balance);
    const hrs     = Number(p.hours);
    const hoursOK = waived || hrs >= rules.minHours;
    const partTime = !hoursOK && partOn && hrs >= rules.partTimeMin;
    const eligible = hoursOK || partTime;
    /* Gave notice and left during this month. Andrew, 23 September: "leaves
       with notice given = bonus earned still". So they are paid for the month
       they worked exactly like anyone else, and only drop off the roster from
       the following month. Walking out without notice still forfeits. */
    const gone = p.status === "left";
    return {
      employee_id: p.id,
      code_name:   p.code_name,
      full_name:   p.full_name,
      status:      p.status,
      gone,
      hours:       hrs,
      points,
      /* What they started the month on, and how far below zero the month
         itself went. Carried so the report can say why somebody began on 10
         rather than 15, and so a month that ends at zero can still show what
         it is handing on. */
      point_carry_in:  carried,
      point_start:     rules.startPoints + carried,
      point_carry_out: Math.min(0, balance),
      review_points: Number(p.review_points),
      bonuses:       Number(p.bonuses),
      deductions:    Number(p.deductions),
      discipline_lost: Number(p.discipline_lost),
      /* From November 2026 the write-up step replaces the 60-day count. */
      step_mode:     !!p.step_mode,
      step_level:    p.step_level ?? null,
      step_points:   p.step_points ?? null,
      steps_down_on: p.steps_down_on ?? null,
      /* hours_ok still means the full 100. A part-timer is eligible without it. */
      hours_ok:   hoursOK,
      part_time:  partTime,
      part_factor: hoursOK ? 1 : partTime ? hrs / rules.minHours : 0,
      paid:     eligible && (p.status === "active" || p.status === "left"),
      forfeits: eligible && p.status === "no_notice"
    };
  });
  const eligible = r => r.hours_ok || r.part_time;

  /* two denominators — see the note at the top of the file. A part-timer
     counts in both at full weight; their cut is taken off afterwards. */
  const denomA = { points: 0, reviews: 0, hours: 0 };   // everyone eligible
  const denomB = { points: 0, reviews: 0, hours: 0 };   // only those actually being paid
  for (const r of rows) {
    if (!eligible(r)) continue;
    denomA.points  += r.points;
    denomA.reviews += r.review_points;
    denomA.hours   += r.hours;
    if (r.paid) {
      denomB.points  += r.points;
      denomB.reviews += r.review_points;
      denomB.hours   += r.hours;
    }
  }

  let forfeited = 0;
  for (const r of rows) {
    r.points_amount  = 0;
    r.reviews_amount = 0;
    r.hours_amount   = 0;
    r.forfeited      = 0;

    if (r.paid) {
      r.points_amount  = denomB.points  ? (r.points / denomB.points) * pointsPool : 0;
      r.reviews_amount = denomB.reviews ? (r.review_points / denomB.reviews) * reviewPool : 0;
      /* hours past the gate still count: 200 hours earns twice what 100 does */
      r.hours_amount   = denomB.hours   ? (r.hours / denomB.hours) * hoursPool : 0;
    } else if (r.forfeits) {
      const wouldPoints  = denomA.points  ? (r.points / denomA.points) * pointsPool : 0;
      const wouldReviews = denomA.reviews ? (r.review_points / denomA.reviews) * reviewPool : 0;
      const wouldHours   = denomA.hours   ? (r.hours / denomA.hours) * hoursPool : 0;
      r.forfeited = (wouldPoints + wouldReviews + wouldHours) * r.part_factor;
      forfeited  += r.forfeited;
    }
  }

  /* Part-timers keep hours / 100 of what they would have had. The rest goes
     to the full-timers being paid, in proportion to what each already earns,
     so the order between them does not change. With no full-timer to take it
     it stays unallocated, like any other money with nobody to go to. */
  let withheld = 0, fullTotal = 0;
  for (const r of rows) {
    if (!r.paid) continue;
    const whole = r.points_amount + r.reviews_amount + r.hours_amount;
    if (r.part_time) {
      withheld += whole * (1 - r.part_factor);
      r.part_full_share = whole;
      r.points_amount  *= r.part_factor;
      r.reviews_amount *= r.part_factor;
      r.hours_amount   *= r.part_factor;
    } else {
      fullTotal += whole;
    }
  }
  const lift = fullTotal > 0 ? 1 + withheld / fullTotal : 1;
  for (const r of rows) {
    if (!r.paid || r.part_time || lift === 1) continue;
    r.points_amount  *= lift;
    r.reviews_amount *= lift;
    r.hours_amount   *= lift;
  }

  for (const r of rows) {
    r.share     = r.points_amount + r.reviews_amount + r.hours_amount;
    r.take_home = r.share + r.bonuses - r.deductions;

    r.points_pct  = denomB.points  ? r.points / denomB.points : 0;
    r.reviews_pct = denomB.reviews ? r.review_points / denomB.reviews : 0;
    r.hours_pct   = denomB.hours   ? r.hours / denomB.hours : 0;

    r.standing = r.step_mode ? (r.step_level ?? "clear")
      : r.discipline_lost >= rules.terminateAt ? "termination"
      : r.discipline_lost >= rules.suspendAt ? "suspension"
      : r.discipline_lost >= rules.warnAt    ? "warning"
      : "clear";

    /* why someone is not being paid in full, in words the report can print */
    const pct = Math.round(r.part_factor * 100);
    r.reason = r.paid
      ? (r.part_time ? `part time: ${r.hours} hours, paid ${pct}% of a full share` : null)
      : r.forfeits ? "no two weeks notice — share forfeited"
      : waived ? "not sharing this month"
      : partOn ? `${round2(rules.partTimeMin - r.hours)} hours short of the ${rules.partTimeMin}-hour part-time minimum`
      : `${round2(rules.minHours - r.hours)} hours short of the ${rules.minHours}-hour minimum`;

    for (const k of ["points_amount", "reviews_amount", "hours_amount", "forfeited", "share", "take_home", "bonuses", "deductions", "part_full_share"]) {
      if (r[k] != null) r[k] = round2(r[k]);
    }
    r.part_factor = round2(r.part_factor);
  }

  const paid = rows.filter(r => r.paid);
  const allocated = paid.reduce((a, r) => a + r.share, 0);

  /* Part of the pool can have nobody to go to. If no reviews have been logged
     yet the reviews share has a denominator of zero, so it pays nothing and the
     pool does not fully clear. Same on the points side if everyone is on zero.

     Andrew's rule (10 September): it stays unallocated through the month —
     people are still qualifying, and most months it will find someone before
     the 30th. Whatever is still unallocated when the month closes stays with
     the company. So this is never redistributed and never quietly rounded
     away; it is reported every day so the figure is visible while there is
     still time for someone to earn it. */
  const unallocated = Math.max(0, pool - allocated);
  const unallocatedWhy = [];
  if (unallocated > 0.01) {
    if (!paid.length) {
      /* one reason, the true one: points and reviews may well be piling up,
         they just have nobody to pay yet */
      unallocatedWhy.push(partOn
        ? `nobody has reached the ${rules.partTimeMin}-hour part-time minimum yet`
        : `nobody has reached the ${rules.minHours}-hour minimum yet`);
    } else {
      if (!denomB.points)  unallocatedWhy.push("no points to share against");
      if (!denomB.reviews) unallocatedWhy.push("no review points recorded this month");
      if (!denomB.hours)   unallocatedWhy.push("no hours recorded for anyone sharing");
    }
  }

  return {
    revenue:      round2(revenue),
    completed_jobs: raw.revenue?.completed_jobs ?? null,
    captured_at:  raw.revenue?.captured_at ?? null,
    commission:   round2(commission),
    claims_total: round2(claimTotal),
    claims_count: raw.claims?.n ?? 0,
    pool:         round2(pool),
    points_pool:  round2(pointsPool),
    reviews_pool: round2(reviewPool),
    /* three parts rounded separately can add up to a cent more than the pool
       ($2,013.90 + $1,409.73 + $604.17 = $4,027.80 on a $4,027.79 pool), so
       the last part is the remainder and the figures on screen always add up */
    hours_pool:   round2(round2(pool) - round2(pointsPool) - round2(reviewPool)),
    weights: { points: rules.pointsShare, reviews: rules.reviewsShare, hours: rules.hoursShare },
    min_hours: rules.minHours,
    /* null when the month is before part time began */
    part_time_min: partOn ? rules.partTimeMin : null,
    part_time_withheld: round2(withheld),
    forfeited:    round2(forfeited),
    allocated:       round2(allocated),
    unallocated:     round2(unallocated),
    unallocated_why: unallocatedWhy,
    totals: {
      points:  denomB.points,
      reviews: denomB.reviews,
      hours:   round2(denomB.hours),
      paid_out: round2(allocated),
      take_home: round2(rows.reduce((a, r) => a + r.take_home, 0))
    },
    counts: {
      roster:    rows.length,
      qualified: paid.length,
      forfeited: rows.filter(r => r.forfeits).length,
      short:     rows.filter(r => !eligible(r)).length,
      part_time: rows.filter(r => r.part_time).length,
      /* on the roster this month only because they left during it */
      left:      rows.filter(r => r.gone).length
    },
    hours_gate_waived: waived,
    settings_note:     raw.settings?.note ?? null,
    hours_entered:     rows.filter(r => r.hours > 0).length,
    rows
  };
}

/* ------------------------------------------------------------- ordering ---- */

/** Paid first, then anyone who forfeited, then anyone short on hours. */
export function rank(rows, key = "share") {
  const tier = r => (r.paid ? 0 : r.forfeits ? 1 : 2);
  return rows.slice().sort((a, b) =>
    tier(a) - tier(b) || (b[key] - a[key]) || (b.share - a.share));
}

/* ---------------------------------------------------------------- entry ---- */

export async function monthly(year, month) {
  const period = periodOf(year, month);
  const raw = await gather(period);
  if (stepMonth(period)) {
    const asOf = stepAsOf(period);
    const steps = await stepsFor(asOf, raw.people.map(p => p.id));
    for (const p of raw.people) {
      const s = steps.get(p.id) ?? cleanStep(asOf);
      Object.assign(p, { step_mode: true, step_level: s.level, step_points: s.points,
                         steps_down_on: s.steps_down_on });
    }
  }
  return { period, ...computeSplit({ ...raw, period }) };
}

/* ------------------------------------------------------------------ YTD ---- */

/*
 * Year to date means since the programme started, not since 1 January.
 *
 * The share began in September 2026. January to August had revenue but no
 * pool — nobody was owed anything — so counting those months would show the
 * crew a "year to date pool" of money that never existed for them. From 2027
 * onward the two definitions agree and YTD is simply January to now.
 */
export const PROGRAM_START = process.env.PROGRAM_START || "2026-09-01";

export function ytdMonths(year, month) {
  const [sy, sm] = PROGRAM_START.split("-").map(Number);
  let from;
  if (year > sy) from = 1;
  else if (year === sy) from = sm;
  else return [];                                  // before the programme existed
  const out = [];
  for (let m = from; m <= month; m++) out.push({ year, month: m });
  return out;
}

/**
 * Every month from the start of the programme year to the one asked for,
 * worked out separately and then added up.
 *
 * It has to be month by month. Each month has its own pool, its own hours gate
 * and its own crew — someone can qualify in September and not in October — so
 * a year's take-home is the sum of twelve splits, never one split over a year.
 */
export async function ytd(year, month) {
  const months = ytdMonths(year, month);
  const results = await Promise.all(months.map(m => monthly(m.year, m.month)));

  const totals = { revenue: 0, pool: 0, points_pool: 0, reviews_pool: 0, hours_pool: 0, allocated: 0,
                   unallocated: 0, forfeited: 0, claims_total: 0, completed_jobs: 0, take_home: 0 };
  const people = new Map();

  for (const r of results) {
    for (const k of ["revenue", "pool", "points_pool", "reviews_pool", "hours_pool", "allocated",
                     "unallocated", "forfeited", "claims_total"]) totals[k] += Number(r[k]) || 0;
    totals.completed_jobs += Number(r.completed_jobs) || 0;
    totals.take_home += Number(r.totals.take_home) || 0;

    for (const p of r.rows) {
      const e = people.get(p.employee_id) ?? {
        employee_id: p.employee_id, code_name: p.code_name, full_name: p.full_name,
        points_amount: 0, reviews_amount: 0, hours_amount: 0, share: 0, bonuses: 0, deductions: 0,
        take_home: 0, forfeited: 0, review_points: 0, hours: 0,
        months_paid: 0, months_on_roster: 0, months: []
      };
      for (const k of ["points_amount", "reviews_amount", "hours_amount", "share", "bonuses", "deductions",
                       "take_home", "forfeited", "review_points", "hours"]) e[k] += Number(p[k]) || 0;
      e.months_on_roster++;
      if (p.paid) e.months_paid++;
      e.months.push({ period: r.period, take_home: p.take_home, share: p.share,
                      paid: p.paid, forfeits: p.forfeits, hours: p.hours });
      people.set(p.employee_id, e);
    }
  }

  for (const k of Object.keys(totals)) totals[k] = round2(totals[k]);
  const rows = [...people.values()].map(e => {
    for (const k of ["points_amount", "reviews_amount", "hours_amount", "share", "bonuses", "deductions",
                     "take_home", "forfeited", "hours"]) e[k] = round2(e[k]);
    return e;
  }).sort((a, b) => b.take_home - a.take_home);

  return {
    year, through: months.length ? `${year}-${String(month).padStart(2, "0")}` : null,
    program_start: PROGRAM_START,
    months: results.map(r => ({ period: r.period, pool: r.pool, allocated: r.allocated,
                                unallocated: r.unallocated, completed_jobs: r.completed_jobs })),
    totals, rows
  };
}

/** One person's detail, for their private report. */
export async function forEmployee(year, month, employeeId) {
  const result = await monthly(year, month);
  const me = result.rows.find(r => r.employee_id === employeeId);
  if (!me) return null;

  const period = periodOf(year, month);

  const ledger = await query(
    `select occurred_on, delta, reason, job_number, ${await pointNote()} as note
       from point_events
      where employee_id = $1 and date_trunc('month', occurred_on) = $2::date
      order by occurred_on, id`, [employeeId, period]);

  const reviews = await query(
    `select r.occurred_on, r.job_number, r.customer_name, r.source, r.points, r.has_photo
       from review_credits rc join reviews r on r.id = rc.review_id
      where rc.employee_id = $1 and date_trunc('month', r.occurred_on) = $2::date
      order by r.occurred_on`, [employeeId, period]);

  const adjustments = await query(
    `select occurred_on, kind, reason, amount
       from adjustments
      where employee_id = $1 and date_trunc('month', occurred_on) = $2::date
      order by occurred_on`, [employeeId, period]);

  /* The entries behind "points lost in the last 60 days". Andrew, 12 November:
     a mover sees the figure but not which entries make it up. Same window as
     discipline_lost in monthly(), so the list always adds up to the figure:
     it ends today, or at month end for a month already over. Each entry drops
     out of the count 60 days after it happened. */
  const win = await query(
    `select to_char(least($1::date + interval '1 month', current_date)
                    - ($2 || ' days')::interval + interval '1 day', 'YYYY-MM-DD') as from_day,
            to_char(least($1::date + interval '1 month', current_date), 'YYYY-MM-DD') as to_day`,
    [period, RULES.disciplineDays]);
  const counted = await query(
    `select to_char(occurred_on, 'YYYY-MM-DD') as occurred_on, delta, reason, job_number,
            ${await pointNote()} as note,
            to_char(occurred_on + ($3 || ' days')::interval, 'YYYY-MM-DD') as drops_on
       from point_events
      where employee_id = $1 and delta < 0
        and recorded_by is distinct from 'demo'
        and occurred_on >  least($2::date + interval '1 month', current_date) - ($3 || ' days')::interval
        and occurred_on <= least($2::date + interval '1 month', current_date)
      order by occurred_on, id`, [employeeId, period, RULES.disciplineDays]);

  /* From November 2026: the step they are on and the points counting toward
     the next one, instead of the rolling 60 days. */
  let steps = null, stepEntries = null;
  if (stepMonth(period)) {
    const asOf = stepAsOf(period);
    const s = (await stepsFor(asOf, [employeeId])).get(employeeId) ?? cleanStep(asOf);
    steps = { level: s.level, step: s.step, points: s.points, needed: s.needed, carry: s.carry,
              count_from: s.count_from, steps_down_on: s.steps_down_on, as_of: asOf,
              last_write_up: s.last_write_up, suspensions_in_year: s.suspensions_in_year,
              days: STEPS.days };
    stepEntries = (await query(
      `select to_char(occurred_on, 'YYYY-MM-DD') as occurred_on, delta, reason, job_number,
              ${await pointNote()} as note
         from point_events
        where employee_id = $1 and delta < 0 and recorded_by is distinct from 'demo'
          and occurred_on >= $2::date and occurred_on <= $3::date
        order by occurred_on, id`, [employeeId, s.count_from, asOf])).rows
      .map(r => ({ ...r, delta: Number(r.delta) }));
  }

  return {
    period,
    discipline_steps: steps,
    discipline_window: steps ? null : { from: win.rows[0].from_day, to: win.rows[0].to_day, days: RULES.disciplineDays },
    discipline_entries: stepEntries ?? counted.rows.map(r => ({ ...r, delta: Number(r.delta) })),
    pool: result.pool,
    points_pool: result.points_pool,
    reviews_pool: result.reviews_pool,
    hours_pool: result.hours_pool,
    weights: result.weights,
    min_hours: result.min_hours,
    part_time_min: result.part_time_min,
    ...me,
    ledger: ledger.rows,
    reviews: reviews.rows,
    adjustments: adjustments.rows
  };
}
