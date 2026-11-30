/* The eCheck messages, without MoveitPro and without Discord. */
import { echeckMessage } from "../src/sync/echecks.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
};

const now = new Date("2026-12-04T15:00:00Z");
const pay = { amount_cents: 15000, created_at: "2026-11-30T17:44:22Z" };

console.log("eCHECK MESSAGES");
const ok = echeckMessage({ ...pay, status: "captured" }, { customerName: "Gerald Hahn", jobNumber: "11790", now });
check("a cleared eCheck says so", ok.startsWith("✅ **eCheck Cleared**"), ok.split("\n")[0]);
check("with the amount", ok.includes("$150.00"));
check("the customer and job", ok.includes("Gerald Hahn") && ok.includes("11790"));
check("and how long it took", ok.includes("cleared after 4 days"), ok);

const bad = echeckMessage({ ...pay, status: "failed" }, { customerName: "Gerald Hahn", now });
check("a bounced eCheck is a warning", bad.startsWith("⚠️ **eCheck Did Not Go Through**"));
check("and tells someone to act", bad.includes("contact the customer"));
check("no job line when there is no job", !bad.includes("Job #"));

const anon = echeckMessage({ ...pay, status: "captured" }, { now });
check("a missing name shows a dash, not 'undefined'", anon.includes("**Customer:** —") && !anon.includes("undefined"));

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log("\nall passed");
