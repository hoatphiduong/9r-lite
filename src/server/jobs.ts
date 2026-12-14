// Background jobs: OAuth refresh sweep, provider quota sweep, daily rollups,
// retention, vacuum.

import { db } from "./db";
import { cleanupOAuthStates, refreshSweep } from "./oauth";
import { syncQuotas } from "./quota";
import { checkinSweep } from "./minimaxCode";
import { rollupDay } from "./usage";

const FIVE_MIN = 5 * 60_000;
const FIFTEEN_MIN = 15 * 60_000;

let started = false;
let lastSweep = 0;
let lastQuota = Date.now();
let quotaRunning = false;
let lastCheckin = Date.now();
let checkinRunning = false;
let lastRollup = "";
let lastVacuumWeek = "";

async function sweep() {
  try {
    lastSweep = Date.now();
    await refreshSweep();
  } catch (e) {
    console.error("[9deep-seek] refresh sweep failed:", e);
  }
  try {
    cleanupOAuthStates();
    db.run("DELETE FROM request_details WHERE ts < ?", [Date.now() - 7 * 86_400_000]);
    db.run("DELETE FROM usage_history WHERE ts < ?", [Date.now() - 365 * 86_400_000]);
  } catch (e) {
    console.error("[9deep-seek] cleanup failed:", e);
  }
}

async function quotaSweep() {
  if (quotaRunning) return;
  quotaRunning = true;
  lastQuota = Date.now();
  try {
    const result = await syncQuotas();
    if (result.synced || result.failed) {
      console.log(`[9deep-seek] quota sweep: ${result.synced} synced, ${result.failed} failed, ${result.skipped} skipped`);
    }
  } catch (e) {
    console.error("[9deep-seek] quota sweep failed:", e);
  } finally {
    quotaRunning = false;
  }
}

// MiniMax Code pays credits for the daily check-in; each connection carries
// its own next try time (6h after a resolved day, 1h while the day is not
// open, 30m after a failure), so this only asks the accounts that are due.
async function checkinTick() {
  lastCheckin = Date.now();
  checkinRunning = true;
  try {
    const result = await checkinSweep();
    if (result.checked) {
      console.log(`[9deep-seek] check-in sweep: ${result.checked} checked, ${result.claimed} claimed`);
    }
  } catch (e) {
    console.error("[9deep-seek] check-in sweep failed:", e);
  } finally {
    checkinRunning = false;
  }
}

function tick() {
  if (Date.now() - lastSweep >= FIVE_MIN) void sweep();
  if (Date.now() - lastQuota >= FIFTEEN_MIN) void quotaSweep();
  if (!checkinRunning && Date.now() - lastCheckin >= FIVE_MIN) void checkinTick();

  const now = new Date();
  const todayKey = now.toISOString().slice(0, 10);
  if (now.getUTCHours() === 0 && now.getUTCMinutes() < 5 && lastRollup !== todayKey) {
    lastRollup = todayKey;
    try {
      const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
      rollupDay(yesterday);
    } catch (e) {
      console.error("[9deep-seek] rollup failed:", e);
    }
  }

  const week = `${now.getUTCFullYear()}-${Math.floor(now.getTime() / (7 * 86_400_000))}`;
  if (now.getUTCDay() === 0 && now.getUTCHours() === 3 && lastVacuumWeek !== week) {
    lastVacuumWeek = week;
    try {
      db.run("VACUUM");
    } catch (e) {
      console.error("[9deep-seek] vacuum failed:", e);
    }
  }
}

export function startJobs() {
  if (started) return;
  started = true;
  setTimeout(() => void sweep(), 10_000);
  // Don't leave fresh installs routing blind for the first 15 minutes.
  setTimeout(() => void quotaSweep(), 15_000);
  setInterval(tick, 60_000);
}
