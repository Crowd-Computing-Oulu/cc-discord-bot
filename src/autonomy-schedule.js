import moment from 'moment-timezone';
import {
  AUTONOMY_TIMEZONE, WAKE_INTERVAL_MS, WAKE_JITTER_MS,
  QUIET_HOURS_START, QUIET_HOURS_END, QUIET_END_JITTER_MS,
} from './autonomy-config.js';

// Quiet hours wrap past midnight (e.g. 23 -> 8), so "quiet" is: at/after start OR before end.
export function isQuietHours(now) {
  const hour = moment(now).tz(AUTONOMY_TIMEZONE).hour();
  return hour >= QUIET_HOURS_START || hour < QUIET_HOURS_END;
}

// Midnight (Helsinki) starting the calendar day that contains `now`.
export function startOfHelsinkiDay(now) {
  return moment(now).tz(AUTONOMY_TIMEZONE).startOf('day').toDate();
}

// The first instant after `at` when quiet hours are over.
function quietHoursEnd(at) {
  const end = moment(at).tz(AUTONOMY_TIMEZONE).startOf('day').hour(QUIET_HOURS_END);
  if (!end.isAfter(at)) end.add(1, 'day');
  return end.toDate();
}

// If `at` falls inside quiet hours, move it to just after they end (with a
// random offset so the morning wake isn't always at exactly the same minute).
export function deferPastQuietHours(at, rng = Math.random) {
  if (!isQuietHours(at)) return at;
  return new Date(quietHoursEnd(at).getTime() + rng() * QUIET_END_JITTER_MS);
}

// Next wake after `from`: WAKE_INTERVAL_MS +/- WAKE_JITTER_MS, never in quiet hours.
export function scheduleNextWake(from, rng = Math.random) {
  const jitter = (rng() * 2 - 1) * WAKE_JITTER_MS;
  return deferPastQuietHours(new Date(from.getTime() + WAKE_INTERVAL_MS + jitter), rng);
}
