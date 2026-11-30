/**
 * Runs once when the Next.js server starts. In server mode (WHITTLE_ACCESS_TOKEN set) it starts the scheduler, so
 * scheduled runs fire after a restart without waiting for the first request. Local mode starts it on first request.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || !process.env.WHITTLE_ACCESS_TOKEN?.trim()) return;
  const { ensureScheduler } = await import("./lib/server/schedules");
  ensureScheduler();
}
