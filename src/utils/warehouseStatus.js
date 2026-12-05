'use strict';

const { getScheduleStatus, scheduleClosedMessage, parseSchedule, formatISTTime } = require('./storeSchedule');
const remoteConfig = require('../services/remoteConfigService');

const DEFAULT_CLOSED_MESSAGE = 'We are currently closed. You can add items to cart and place your order when we reopen.';

// Whether an admin manual close is currently in effect. A manual close can be
// indefinite (warehouseOpen === false, no expiry) or timed (warehouseClosedUntil
// set): once the timed window passes, the close expires and the schedule resumes
// automatically — no need for the admin to reopen. A malformed timestamp fails
// safe (stays closed).
function isManuallyClosed(settings, now) {
  if (settings.warehouseOpen !== false) return false;
  const until = settings.warehouseClosedUntil;
  if (!until) return true; // indefinite
  const untilMs = Date.parse(until);
  if (Number.isNaN(untilMs)) return true;
  return now.getTime() < untilMs; // still within the maintenance window
}

// Read the store schedule from Remote Config. Falls back to the hardcoded
// business hours if the key is missing or malformed — remoteConfigService
// already caches the template and never throws, so this stays cheap per request.
async function loadSchedule() {
  const raw = await remoteConfig.getString('warehouse_schedule', '');
  return parseSchedule(raw);
}

// Whether an admin force-open is currently in effect. Mirrors isManuallyClosed:
// indefinite (warehouseForceOpen === true, no expiry) or timed
// (warehouseForceOpenUntil set), expiring back to schedule-driven behaviour
// once the window passes. A malformed timestamp fails safe (NOT forced open) —
// the opposite failure direction from isManuallyClosed, since this flag widens
// hours rather than narrowing them.
function isForceOpen(settings, now) {
  if (settings.warehouseForceOpen !== true) return false;
  const until = settings.warehouseForceOpenUntil;
  if (!until) return true; // indefinite
  const untilMs = Date.parse(until);
  if (Number.isNaN(untilMs)) return false;
  return now.getTime() < untilMs;
}

// A platform may be exempted from the SCHEDULE — never from a manual close.
//
// Why this exists: App Review runs largely on US Pacific hours, which fall at
// 10:30pm–7:30am IST — precisely when the store is shut. A reviewer therefore
// never sees a working storefront by chance, and the app gets rejected for a
// feature that is merely out of hours. Listing "ios" lets that build past the
// schedule while Android and web stay on real business hours.
//
// It is a LIST, not an `ios` flag, so the default is "nobody exempt": a
// missing, unknown or misspelled platform can never be mistaken for an exempt
// one. It lives in Remote Config rather than in code so it can be switched off
// the day iOS goes live — no deploy, no app update, no App Store round trip.
//
// It deliberately cannot bypass a manual close: warehouseOpen:false is the
// emergency kill-switch, and no client may punch through it.
//
// The header is spoofable, which is accepted. This is a business rule, not a
// security boundary — the worst a forged header buys is an order placed out of
// hours, which lands in Review for staff to accept like any other.
const PLATFORM_HEADER = 'x-client-platform';

/** The calling client's platform, normalised. '' when the header is absent. */
function clientPlatform(req) {
  return String(req?.headers?.[PLATFORM_HEADER] || '').trim().toLowerCase();
}

/**
 * Whether this platform is exempt from the schedule, per the Remote Config key
 * `schedule_exempt_platforms` (CSV, e.g. "ios").
 *
 * Short-circuits when there is no platform, so every web and admin caller —
 * and every existing caller that passes none — costs no Remote Config read.
 */
async function isScheduleExempt(platform) {
  if (!platform) return false;
  const raw = await remoteConfig.getString('schedule_exempt_platforms', '');
  return String(raw)
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(platform);
}

/**
 * Combine the IST schedule with the admin overrides. The store is open when
 * (the schedule says so, OR an admin force-open is in effect) AND no manual
 * close is in effect. A manual close always wins over both the schedule and a
 * force-open, so the store can still be shut for maintenance or an emergency
 * no matter what else is configured.
 *
 * force-open is a deliberate policy bypass — it lets the store accept orders
 * outside its configured hours, which normally means no one is staffed to
 * fulfil them. Use it only when someone is actually on hand to pack/dispatch.
 *
 * The result is a pure function of the clock and the two config sources, so it
 * is correct the instant the schedule boundary passes — no propagation delay.
 *
 * @param {Object} settings   Firestore settings doc (warehouseOpen, warehouseClosedUntil, warehouseForceOpen, warehouseForceOpenUntil, ...).
 * @param {Date} [now]        Injectable clock for testing.
 * @param {Object} [schedule] Injectable parsed schedule; loaded from RC when omitted.
 * @param {string} [platform] Calling client's platform, from clientPlatform(req).
 */
async function computeWarehouseStatus(settings, now = new Date(), schedule = null, platform = '') {
  const resolved = schedule || await loadSchedule();
  const manualClosed = isManuallyClosed(settings, now);
  const status = getScheduleStatus(now, resolved);
  const forceOpen = isForceOpen(settings, now);
  const scheduleExempt = await isScheduleExempt(platform);
  // A manual close overrides the schedule, a force-open and a platform
  // exemption alike — it's always the final word, regardless of what else is
  // configured.
  const isOpen = (status.open || forceOpen || scheduleExempt) && !manualClosed;

  const data = { isOpen, closedMessage: '' };
  if (isOpen && forceOpen && !status.open) {
    data.forcedOpen = true;
  }
  // Reported only when the exemption is what actually opened the store, so the
  // iOS team can confirm it is working and we can see when it stops mattering.
  if (isOpen && scheduleExempt && !status.open) {
    data.scheduleExempt = true;
  }
  if (!isOpen) {
    // Exposes *why* the store is closed (admin kill-switch vs. schedule) so
    // callers like the admin portal can explain that a manual "Open" toggle
    // clears the admin close but can never override the schedule — without
    // this, both causes look identical (isOpen: false + a message) and an
    // admin toggling Open outside business hours sees no visible effect with
    // no indication why.
    data.closedReason = manualClosed ? 'manual' : 'schedule';
    if (manualClosed) {
      const until = settings.warehouseClosedUntil;
      if (until && !Number.isNaN(Date.parse(until))) {
        data.closedUntil = until;
        data.closedMessage = settings.warehouseClosedMessage
          || `We're temporarily closed for maintenance. We'll reopen around ${formatISTTime(new Date(until))} IST.`;
      } else {
        data.closedMessage = settings.warehouseClosedMessage || DEFAULT_CLOSED_MESSAGE;
      }
    } else {
      data.closedMessage = scheduleClosedMessage(status);
    }
  }
  return data;
}

// Resolve an optional expiry for a timed maintenance close from the request body.
// Accepts `closedForMinutes` (relative) or `closedUntil` (absolute ISO string).
// Returns { until } on success, { error } on invalid input, or {} if neither given.
function resolveClosedUntil(body, now) {
  const { closedForMinutes, closedUntil } = body;
  if (closedForMinutes !== undefined && closedForMinutes !== null) {
    const mins = Number(closedForMinutes);
    if (!Number.isFinite(mins) || mins <= 0) {
      return { error: 'closedForMinutes must be a positive number' };
    }
    return { until: new Date(now.getTime() + mins * 60_000).toISOString() };
  }
  if (closedUntil !== undefined && closedUntil !== null) {
    const ms = Date.parse(closedUntil);
    if (Number.isNaN(ms)) return { error: 'closedUntil must be a valid ISO timestamp' };
    if (ms <= now.getTime()) return { error: 'closedUntil must be in the future' };
    return { until: new Date(ms).toISOString() };
  }
  return {};
}

// Resolve an optional expiry for a timed force-open from the request body.
// Same shape as resolveClosedUntil — accepts `forceOpenForMinutes` (relative)
// or `forceOpenUntil` (absolute ISO string). Returns { until } on success,
// { error } on invalid input, or {} (indefinite) if neither is given.
function resolveForceOpenUntil(body, now) {
  const { forceOpenForMinutes, forceOpenUntil } = body;
  if (forceOpenForMinutes !== undefined && forceOpenForMinutes !== null) {
    const mins = Number(forceOpenForMinutes);
    if (!Number.isFinite(mins) || mins <= 0) {
      return { error: 'forceOpenForMinutes must be a positive number' };
    }
    return { until: new Date(now.getTime() + mins * 60_000).toISOString() };
  }
  if (forceOpenUntil !== undefined && forceOpenUntil !== null) {
    const ms = Date.parse(forceOpenUntil);
    if (Number.isNaN(ms)) return { error: 'forceOpenUntil must be a valid ISO timestamp' };
    if (ms <= now.getTime()) return { error: 'forceOpenUntil must be in the future' };
    return { until: new Date(ms).toISOString() };
  }
  return {};
}

module.exports = {
  computeWarehouseStatus,
  clientPlatform,
  isScheduleExempt,
  resolveClosedUntil,
  resolveForceOpenUntil,
  isManuallyClosed,
  isForceOpen,
  loadSchedule,
  DEFAULT_CLOSED_MESSAGE,
};
