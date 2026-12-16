/**
 * Background jobs that touch Postgres must all run at the same moments.
 *
 * Neon's free plan suspends the compute after 5 minutes without queries and
 * bills compute only while it is awake (100 CU-hours a month). A job that
 * queries every minute, or several jobs on different offsets, keep the compute
 * awake 24/7 (~180 CU-hours a month at 0.25 CU), which used up the allowance
 * mid-month and took the database offline.
 *
 * setAlignedInterval runs a job on wall-clock boundaries of its period
 * (for 30 minutes: hh:00 and hh:30, UTC), so every scheduler wakes the
 * database together and it can sleep in between.
 */
export const HALF_HOUR_MS = 30 * 60 * 1000;

export function setAlignedInterval(
  job: () => unknown,
  periodMs: number = HALF_HOUR_MS,
): void {
  const run = () => {
    Promise.resolve()
      .then(job)
      .catch((err) => console.error("[aligned-interval] job failed:", err));
  };
  const delay = periodMs - (Date.now() % periodMs);
  setTimeout(() => {
    run();
    setInterval(run, periodMs).unref();
  }, delay).unref();
}
