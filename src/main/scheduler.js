'use strict';

/* ============================================================
   scheduler.js — runs scheduled scans and backups.

   A schedule is { enabled, freq: 'hours'|'daily'|'weekly', everyHours,
   time: 'HH:MM', days: [0-6] (Sun=0) }. Jobs carry lastRun/nextRun.
   The app has to be running for jobs to fire; with "keep running in the
   tray" that's the normal case. A job missed while the app was closed runs
   once shortly after the next launch.
   ============================================================ */

const DAY = 24 * 60 * 60 * 1000;

function parseTime(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || ''));
  if (!m) return { h: 2, m: 0 };
  return { h: Math.min(23, Number(m[1])), m: Math.min(59, Number(m[2])) };
}

/** Normalise a schedule from the renderer into a safe shape. */
function cleanSchedule(s = {}) {
  const freq = ['hours', 'daily', 'weekly'].includes(s.freq) ? s.freq : 'daily';
  const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter((d) => d >= 0 && d <= 6))] : [];
  const { h, m } = parseTime(s.time);
  return {
    enabled: !!s.enabled,
    freq,
    everyHours: Math.min(168, Math.max(1, Math.round(Number(s.everyHours) || 6))),
    time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
    days: freq === 'weekly' ? (days.length ? days.sort() : [1]) : days,
  };
}

/** Next time a schedule fires strictly after `from` (ms), or null if disabled. */
function nextRunOf(schedule, from = Date.now(), lastRun = null) {
  const s = cleanSchedule(schedule);
  if (!s.enabled) return null;
  if (s.freq === 'hours') {
    const base = lastRun || from;
    const next = base + s.everyHours * 3600 * 1000;
    return next > from ? next : from + 60 * 1000;
  }
  const { h, m } = parseTime(s.time);
  for (let i = 0; i <= 8; i++) {
    const d = new Date(from + i * DAY);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= from) continue;
    if (s.freq === 'weekly' && !s.days.includes(d.getDay())) continue;
    return d.getTime();
  }
  return null;
}

/** Human description, e.g. "Every day at 02:00". */
function describe(schedule) {
  const s = cleanSchedule(schedule);
  if (!s.enabled) return 'Off';
  if (s.freq === 'hours') return s.everyHours === 1 ? 'Every hour' : `Every ${s.everyHours} hours`;
  if (s.freq === 'daily') return `Every day at ${s.time}`;
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `${s.days.map((d) => names[d]).join(', ')} at ${s.time}`;
}

class Scheduler {
  /**
   * @param {object} o
   * @param {() => Array} o.listJobs  every job: { key, schedule, lastRun, nextRun }
   * @param {(key, patch) => void} o.updateJob
   * @param {(job) => Promise<any>} o.runJob
   */
  constructor({ listJobs, updateJob, runJob, log = () => {} }) {
    this.listJobs = listJobs;
    this.updateJob = updateJob;
    this.runJob = runJob;
    this.log = log;
    this.running = new Set();
    this.timer = null;
  }

  start() {
    // Missed while closed: run once, a minute after launch (not instantly, so
    // startup stays quick). Otherwise make sure nextRun is set.
    const now = Date.now();
    for (const job of this.listJobs()) {
      const s = cleanSchedule(job.schedule);
      if (!s.enabled) continue;
      if (job.nextRun && job.nextRun < now) this.updateJob(job.key, { nextRun: now + 60 * 1000, missed: true });
      else if (!job.nextRun) this.updateJob(job.key, { nextRun: nextRunOf(s, now, job.lastRun) });
    }
    this.timer = setInterval(() => this.tick(), 30 * 1000);
    setTimeout(() => this.tick(), 5000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Recompute a job's next run (after its schedule was edited). */
  reschedule(key) {
    const job = this.listJobs().find((j) => j.key === key);
    if (!job) return;
    this.updateJob(key, { nextRun: nextRunOf(job.schedule, Date.now(), null), missed: false });
  }

  async tick() {
    const now = Date.now();
    for (const job of this.listJobs()) {
      if (!cleanSchedule(job.schedule).enabled || !job.nextRun || job.nextRun > now) continue;
      if (this.running.has(job.key)) continue;
      this.runNow(job.key);
    }
  }

  async runNow(key) {
    const job = this.listJobs().find((j) => j.key === key);
    if (!job || this.running.has(key)) return { ok: false, error: 'Already running.' };
    this.running.add(key);
    const started = Date.now();
    let result;
    try {
      result = await this.runJob(job);
    } catch (e) {
      result = { ok: false, error: e.message };
    } finally {
      this.running.delete(key);
    }
    this.updateJob(key, {
      lastRun: started,
      lastResult: result && result.ok === false ? `Failed: ${result.error || 'error'}` : (result && result.summary) || 'Done',
      lastOk: !(result && result.ok === false),
      missed: false,
      nextRun: nextRunOf(job.schedule, Date.now(), started),
    });
    return result;
  }
}

module.exports = { Scheduler, cleanSchedule, nextRunOf, describe };
