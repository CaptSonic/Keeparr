import { isServerConfigured } from './settings';
import { dueJobs, runJob } from './jobs';
import { logEvent, markInterruptedArchiveRuns, resetInterruptedJobs } from './queries';

let started = false;

/**
 * Background scheduler. Every minute it asks which refresh jobs are due (per
 * their configured interval) and queues each one (single-flight, fire-and-forget).
 * Idempotent: only one scheduler per process.
 */
export function startScheduler(): void {
  if (started) return;
  started = true;

  // A job killed mid-run (restart/OOM) left its 'running' row behind, which
  // gates it out of the scheduler AND manual runs forever — clear it now.
  try {
    const n = resetInterruptedJobs();
    if (n > 0) {
      logEvent('warn', 'scheduler', `Reset ${n} running/queued job(s) interrupted by restart.`);
    }
  } catch {
    /* never block boot */
  }
  try {
    const n = markInterruptedArchiveRuns();
    if (n > 0) logEvent('warn', 'scheduler', `Marked ${n} interrupted archive run(s) for review; archive locks retained.`);
  } catch {
    // The executing rows still block another run if the database update fails.
  }

  const tick = () => {
    try {
      if (!isServerConfigured()) return;
      for (const id of dueJobs()) {
        void runJob(id).catch(() => {
          /* error recorded in job_state */
        });
      }
    } catch {
      /* never let the scheduler crash the process */
    }
  };

  // First check shortly after boot, then every minute.
  setTimeout(tick, 15_000);
  setInterval(tick, 60_000);
}
