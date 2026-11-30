"use strict";

/**
 * The longest delay a Node timer keeps: 2^31 - 1 ms, about 24.8 days. A
 * longer one runs after 1 ms instead, with a TimeoutOverflowWarning.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * A delay setTimeout keeps as asked. A caller whose wait is longer must check
 * again when the timer fires and schedule the rest, as the idle checks do.
 *
 * @param {number} ms
 * @returns {number}
 */
function clampTimerDelay(ms) {
  return Math.min(Math.max(0, ms), MAX_TIMER_DELAY_MS);
}

module.exports = { MAX_TIMER_DELAY_MS, clampTimerDelay };
