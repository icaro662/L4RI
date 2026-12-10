/*
In-memory cooldown window.

Usage:
  const cooldown = createCooldown(45_000);

  cooldown.remainingMs();      // 0 when a request is allowed
  cooldown.start();            // open a new window from now
  cooldown.sync(12_000);       // replace the estimate with a server delay

The window is not a timer: it stores the timestamp at which the next request
is allowed and derives the remaining time on demand. This avoids drift and
timer leaks, and it keeps working correctly when the process is idle.
*/

/**
 * Creates a timestamp-based cooldown gate.
 *
 * @param {number} windowMs Minimum time, in milliseconds, between allowed calls.
 * @returns {{
 *   remainingMs: () => number,
 *   start: () => void,
 *   sync: (retryInMs: number) => void,
 * }}
 */
export function createCooldown(windowMs) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('createCooldown: windowMs must be a positive number.');
  }

  let nextAllowedAt = 0;

  return {
    /**
     * Milliseconds left before the next allowed call.
     *
     * @returns {number} 0 when the window is closed/expired.
     */
    remainingMs() {
      return Math.max(0, nextAllowedAt - Date.now());
    },

    /**
     * Opens a new window starting now. It never shortens a longer pending
     * window, so a server-synced delay cannot be accidentally reduced.
     */
    start() {
      nextAllowedAt = Math.max(nextAllowedAt, Date.now() + windowMs);
    },

    /**
     * Replaces the local estimate with an authoritative server delay
     * (for example, the `Retry-After` of a 402/429 response).
     *
     * @param {number} retryInMs Delay reported by the server, in milliseconds.
     */
    sync(retryInMs) {
      nextAllowedAt = Date.now() + Math.max(0, retryInMs);
    },
  };
}
