'use strict';

// firebaseAdmin calls credential.cert() at require-time, which rejects the fake
// key from test/setupEnv.js. Nothing here touches Firestore, so mock the app
// away rather than ship a real-looking private key in the repo. Same approach
// as slackService.test.js and configController.test.js.
jest.mock('../firebaseAdmin', () => ({
  firestore: jest.fn(),
  auth: jest.fn(),
  database: jest.fn(),
}));

jest.mock('../../services/remoteConfigService', () => ({ getString: jest.fn() }));

const remoteConfig = require('../../services/remoteConfigService');
const {
  computeWarehouseStatus, resolveClosedUntil, resolveForceOpenUntil, clientPlatform,
} = require('../warehouseStatus');
const { parseSchedule, FALLBACK_SCHEDULE } = require('../storeSchedule');

// Mon 10:00 IST — inside business hours, so the schedule alone would be open.
// This isolates the manual-close behaviour.
const DURING_HOURS = new Date('2026-06-29T04:30:00Z');
// Mon 07:00 IST — before the 08:45 open.
const BEFORE_OPEN = new Date('2026-06-29T01:30:00Z');
// Mon 21:00 IST — after the 19:30 close.
const AFTER_CLOSE = new Date('2026-06-29T15:30:00Z');
// Sun 10:00 IST — a closed day under the default schedule.
const SUNDAY = new Date('2026-06-28T04:30:00Z');

// Pass the schedule explicitly so these never touch Remote Config.
const SCHEDULE = FALLBACK_SCHEDULE;

describe('computeWarehouseStatus — manual close', () => {
  test('open during hours with no manual close', async () => {
    await expect(computeWarehouseStatus({}, DURING_HOURS, SCHEDULE))
      .resolves.toEqual({ isOpen: true, closedMessage: '' });
  });

  test('indefinite manual close stays closed', async () => {
    const res = await computeWarehouseStatus({ warehouseOpen: false }, DURING_HOURS, SCHEDULE);
    expect(res.isOpen).toBe(false);
    expect(res.closedUntil).toBeUndefined();
  });

  test('timed close in the future stays closed and reports closedUntil', async () => {
    const until = '2026-06-29T05:30:00Z'; // 1h later
    const res = await computeWarehouseStatus(
      { warehouseOpen: false, warehouseClosedUntil: until }, DURING_HOURS, SCHEDULE);
    expect(res.isOpen).toBe(false);
    expect(res.closedUntil).toBe(until);
    expect(res.closedMessage).toMatch(/maintenance/i);
  });

  test('timed close in the past has expired — schedule resumes, store reopens', async () => {
    const until = '2026-06-29T03:00:00Z'; // already passed
    const res = await computeWarehouseStatus(
      { warehouseOpen: false, warehouseClosedUntil: until }, DURING_HOURS, SCHEDULE);
    expect(res.isOpen).toBe(true);
  });

  test('malformed closedUntil fails safe (stays closed)', async () => {
    const res = await computeWarehouseStatus(
      { warehouseOpen: false, warehouseClosedUntil: 'not-a-date' }, DURING_HOURS, SCHEDULE);
    expect(res.isOpen).toBe(false);
  });

  test('custom closedMessage overrides the default maintenance text', async () => {
    const res = await computeWarehouseStatus(
      { warehouseOpen: false, warehouseClosedUntil: '2026-06-29T05:30:00Z', warehouseClosedMessage: 'Back after lunch' },
      DURING_HOURS,
      SCHEDULE
    );
    expect(res.closedMessage).toBe('Back after lunch');
  });

  test('manual close wins over an open schedule', async () => {
    const res = await computeWarehouseStatus({ warehouseOpen: false }, DURING_HOURS, SCHEDULE);
    expect(res.isOpen).toBe(false);
  });
});

describe('computeWarehouseStatus — force-open', () => {
  test('indefinite force-open opens the store on a closed day', async () => {
    const res = await computeWarehouseStatus({ warehouseForceOpen: true }, SUNDAY, SCHEDULE);
    expect(res.isOpen).toBe(true);
    expect(res.forcedOpen).toBe(true);
  });

  test('force-open does not add forcedOpen when the schedule was already open', async () => {
    const res = await computeWarehouseStatus({ warehouseForceOpen: true }, DURING_HOURS, SCHEDULE);
    expect(res.isOpen).toBe(true);
    expect(res.forcedOpen).toBeUndefined();
  });

  test('timed force-open in the future opens the store', async () => {
    const until = '2026-06-28T05:30:00Z'; // 1h after SUNDAY
    const res = await computeWarehouseStatus(
      { warehouseForceOpen: true, warehouseForceOpenUntil: until }, SUNDAY, SCHEDULE);
    expect(res.isOpen).toBe(true);
  });

  test('timed force-open in the past has expired — schedule resumes, store stays closed', async () => {
    const until = '2026-06-28T03:00:00Z'; // already passed
    const res = await computeWarehouseStatus(
      { warehouseForceOpen: true, warehouseForceOpenUntil: until }, SUNDAY, SCHEDULE);
    expect(res.isOpen).toBe(false);
  });

  test('malformed warehouseForceOpenUntil fails safe (NOT forced open)', async () => {
    const res = await computeWarehouseStatus(
      { warehouseForceOpen: true, warehouseForceOpenUntil: 'not-a-date' }, SUNDAY, SCHEDULE);
    expect(res.isOpen).toBe(false);
  });

  test('a manual close always wins over a force-open', async () => {
    const res = await computeWarehouseStatus(
      { warehouseOpen: false, warehouseForceOpen: true }, SUNDAY, SCHEDULE);
    expect(res.isOpen).toBe(false);
    expect(res.closedReason).toBe('manual');
  });

  test('closedReason is "schedule" when closed with no overrides active', async () => {
    const res = await computeWarehouseStatus({}, SUNDAY, SCHEDULE);
    expect(res.closedReason).toBe('schedule');
  });
});

describe('computeWarehouseStatus — schedule boundaries', () => {
  test('closed before opening time', async () => {
    const res = await computeWarehouseStatus({}, BEFORE_OPEN, SCHEDULE);
    expect(res.isOpen).toBe(false);
    expect(res.closedMessage).toMatch(/we open at/i);
  });

  test('closed after closing time', async () => {
    const res = await computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE);
    expect(res.isOpen).toBe(false);
    expect(res.closedMessage).toMatch(/closed for the day/i);
  });

  test('closed all day Sunday', async () => {
    const res = await computeWarehouseStatus({}, SUNDAY, SCHEDULE);
    expect(res.isOpen).toBe(false);
    expect(res.closedMessage).toMatch(/closed today/i);
  });
});

describe('computeWarehouseStatus — RC-driven schedule', () => {
  test('custom per-day hours are honoured', async () => {
    // Monday opens late at 11:00 IST — 10:00 should now read closed.
    const schedule = parseSchedule(JSON.stringify({
      days: { mon: ['11:00', '19:30'] },
    }));
    const res = await computeWarehouseStatus({}, DURING_HOURS, schedule);
    expect(res.isOpen).toBe(false);
    expect(res.closedMessage).toMatch(/11:00 AM/);
  });

  test('a day set to null is closed all day', async () => {
    const schedule = parseSchedule(JSON.stringify({ days: { mon: null } }));
    const res = await computeWarehouseStatus({}, DURING_HOURS, schedule);
    expect(res.isOpen).toBe(false);
  });

  test('a holiday closes an otherwise-open day', async () => {
    const schedule = parseSchedule(JSON.stringify({
      days: { mon: ['08:45', '19:30'] },
      holidays: ['2026-06-29'],
    }));
    const res = await computeWarehouseStatus({}, DURING_HOURS, schedule);
    expect(res.isOpen).toBe(false);
    expect(res.closedMessage).toMatch(/holiday/i);
  });

  test('a non-matching holiday leaves the day open', async () => {
    const schedule = parseSchedule(JSON.stringify({
      days: { mon: ['08:45', '19:30'] },
      holidays: ['2026-08-15'],
    }));
    const res = await computeWarehouseStatus({}, DURING_HOURS, schedule);
    expect(res.isOpen).toBe(true);
  });

  test('extended hours open the store outside default business hours', async () => {
    const schedule = parseSchedule(JSON.stringify({
      days: { mon: ['06:00', '23:00'] },
    }));
    const res = await computeWarehouseStatus({}, BEFORE_OPEN, SCHEDULE);
    expect(res.isOpen).toBe(false); // default schedule: still closed at 07:00
    const extended = await computeWarehouseStatus({}, BEFORE_OPEN, schedule);
    expect(extended.isOpen).toBe(true); // extended schedule: open at 07:00
  });
});

describe('parseSchedule — fail-safe on bad input', () => {
  // A broken schedule must never widen the store's hours, so anything
  // untrustworthy falls back to the known-good business hours.
  const badInputs = {
    'malformed JSON': '{not json',
    'empty string': '',
    'missing days': JSON.stringify({ holidays: [] }),
    'non-object': JSON.stringify('nope'),
    'bad time string': JSON.stringify({ days: { mon: ['8.45', '19:30'] } }),
    'close before open': JSON.stringify({ days: { mon: ['19:30', '08:45'] } }),
    'close equal to open': JSON.stringify({ days: { mon: ['08:45', '08:45'] } }),
    'wrong tuple length': JSON.stringify({ days: { mon: ['08:45'] } }),
    'out-of-range hour': JSON.stringify({ days: { mon: ['25:00', '26:00'] } }),
  };

  for (const [label, raw] of Object.entries(badInputs)) {
    test(`${label} → fallback schedule`, () => {
      const parsed = parseSchedule(raw);
      expect(parsed.usedFallback).toBe(true);
      expect(parsed.days).toEqual(FALLBACK_SCHEDULE.days);
    });
  }

  test('a valid schedule is not flagged as fallback', () => {
    const parsed = parseSchedule(JSON.stringify({
      days: { mon: ['08:45', '19:30'], sun: null },
      holidays: ['2026-08-15'],
    }));
    expect(parsed.usedFallback).toBe(false);
    expect(parsed.days.mon).toEqual([525, 1170]);
    expect(parsed.holidays).toEqual(['2026-08-15']);
  });

  test('malformed holiday entries are dropped, not fatal', () => {
    const parsed = parseSchedule(JSON.stringify({
      days: { mon: ['08:45', '19:30'] },
      holidays: ['2026-08-15', 'garbage', 42, null],
    }));
    expect(parsed.usedFallback).toBe(false);
    expect(parsed.holidays).toEqual(['2026-08-15']);
  });
});

describe('resolveClosedUntil', () => {
  const now = new Date('2026-06-29T04:30:00Z');

  test('closedForMinutes computes a future expiry', () => {
    const { until, error } = resolveClosedUntil({ closedForMinutes: 120 }, now);
    expect(error).toBeUndefined();
    expect(Date.parse(until)).toBe(now.getTime() + 120 * 60_000);
  });

  test('rejects non-positive or non-numeric closedForMinutes', () => {
    expect(resolveClosedUntil({ closedForMinutes: -5 }, now).error).toBeTruthy();
    expect(resolveClosedUntil({ closedForMinutes: 'abc' }, now).error).toBeTruthy();
  });

  test('accepts a valid future closedUntil', () => {
    const { until } = resolveClosedUntil({ closedUntil: '2026-06-29T06:00:00Z' }, now);
    expect(until).toBe('2026-06-29T06:00:00.000Z');
  });

  test('rejects past or malformed closedUntil', () => {
    expect(resolveClosedUntil({ closedUntil: '2026-06-29T04:00:00Z' }, now).error).toBeTruthy();
    expect(resolveClosedUntil({ closedUntil: 'garbage' }, now).error).toBeTruthy();
  });

  test('returns empty when no expiry provided (indefinite close)', () => {
    expect(resolveClosedUntil({}, now)).toEqual({});
  });
});

describe('resolveForceOpenUntil', () => {
  const now = new Date('2026-06-29T04:30:00Z');

  test('forceOpenForMinutes computes a future expiry', () => {
    const { until, error } = resolveForceOpenUntil({ forceOpenForMinutes: 90 }, now);
    expect(error).toBeUndefined();
    expect(Date.parse(until)).toBe(now.getTime() + 90 * 60_000);
  });

  test('rejects non-positive or non-numeric forceOpenForMinutes', () => {
    expect(resolveForceOpenUntil({ forceOpenForMinutes: -5 }, now).error).toBeTruthy();
    expect(resolveForceOpenUntil({ forceOpenForMinutes: 'abc' }, now).error).toBeTruthy();
  });

  test('accepts a valid future forceOpenUntil', () => {
    const { until } = resolveForceOpenUntil({ forceOpenUntil: '2026-06-29T06:00:00Z' }, now);
    expect(until).toBe('2026-06-29T06:00:00.000Z');
  });

  test('rejects past or malformed forceOpenUntil', () => {
    expect(resolveForceOpenUntil({ forceOpenUntil: '2026-06-29T04:00:00Z' }, now).error).toBeTruthy();
    expect(resolveForceOpenUntil({ forceOpenUntil: 'garbage' }, now).error).toBeTruthy();
  });

  test('returns empty when no expiry provided (indefinite force-open)', () => {
    expect(resolveForceOpenUntil({}, now)).toEqual({});
  });
});


// App Review runs on US Pacific hours, which land at 10:30pm-7:30am IST: a
// reviewer never sees the store open by chance, so the app is rejected for a
// feature that is only out of hours. Two Remote Config keys answer that, and
// the difference between them is the whole point of these tests:
//
//   store_open_platforms      open regardless of the schedule OR the flag
//   schedule_exempt_platforms past the schedule only; the flag still closes
describe('platform overrides', () => {
  // Per-key mock: the override reads three keys, so one blanket return value
  // would quietly make store_open_until mean whatever the platform list says.
  const rc = (values = {}) => {
    remoteConfig.getString.mockImplementation(async (key, fallback) =>
      (key in values ? values[key] : fallback));
  };
  const openFor = (platforms, until) => rc({
    store_open_platforms: platforms,
    ...(until === undefined ? {} : { store_open_until: until }),
  });
  const exempt = (csv = 'ios') => rc({ schedule_exempt_platforms: csv });

  beforeEach(() => {
    jest.clearAllMocks();
    rc();
  });

  describe('clientPlatform', () => {
    test.each([
      ['ios', 'ios'], ['iOS', 'ios'], ['  IOS  ', 'ios'], ['android', 'android'],
    ])('%s normalises to %s', (sent, want) => {
      expect(clientPlatform({ headers: { 'x-client-platform': sent } })).toBe(want);
    });

    test.each([
      ['no header', { headers: {} }],
      ['no headers at all', {}],
      ['no request', undefined],
    ])('%s gives an empty platform', (_name, req) => {
      expect(clientPlatform(req)).toBe('');
    });
  });

  // store_open_platforms: the store is open for this platform, full stop.
  describe('store_open_platforms', () => {
    test.each([
      ['before opening', BEFORE_OPEN],
      ['after closing', AFTER_CLOSE],
      ['all day Sunday', SUNDAY],
    ])('a listed platform is open %s', async (_when, now) => {
      openFor('ios');
      const res = await computeWarehouseStatus({}, now, SCHEDULE, 'ios');
      expect(res).toMatchObject({ isOpen: true, platformOpen: true });
      expect(res.closedReason).toBeUndefined();
    });

    // The reason this key exists: prod closes via the manual flag, not the
    // schedule, so a schedule-only exemption never engaged.
    test.each([
      ['an indefinite manual close', { warehouseOpen: false }],
      ['a timed manual close', { warehouseOpen: false, warehouseClosedUntil: '2026-06-30T00:00:00Z' }],
    ])('%s does not close a listed platform', async (_name, settings) => {
      openFor('ios');
      const res = await computeWarehouseStatus(settings, AFTER_CLOSE, SCHEDULE, 'ios');
      expect(res).toMatchObject({ isOpen: true, platformOpen: true });
    });

    test('a manual close still closes every other platform', async () => {
      openFor('ios');
      const res = await computeWarehouseStatus({ warehouseOpen: false }, DURING_HOURS, SCHEDULE, 'android');
      expect(res.isOpen).toBe(false);
      expect(res.closedReason).toBe('manual');
    });

    test('inside hours it changes nothing, and is not reported', async () => {
      openFor('ios');
      const res = await computeWarehouseStatus({}, DURING_HOURS, SCHEDULE, 'ios');
      expect(res).toEqual({ isOpen: true, closedMessage: '' });
    });

    test.each([
      ['a platform not on the list', 'android', 'ios'],
      ['a misspelling', 'IOSS', 'ios'],
      ['an empty key — the default', 'ios', ''],
    ])('%s stays on the schedule', async (_name, platform, csv) => {
      openFor(csv);
      const res = await computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, platform);
      expect(res.isOpen).toBe(false);
      expect(res.closedReason).toBe('schedule');
    });

    test('the list tolerates spacing and case', async () => {
      openFor(' IOS , Android ');
      for (const platform of ['ios', 'android']) {
        await expect(computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, platform))
          .resolves.toMatchObject({ isOpen: true, platformOpen: true });
      }
    });

    test('a caller with no platform never even reads the config', async () => {
      const res = await computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE);
      expect(res.isOpen).toBe(false);
      expect(remoteConfig.getString).not.toHaveBeenCalled();
    });
  });

  // store_open_until is the safety property: the override cannot outlive the
  // review even if everyone forgets about it.
  describe('store_open_until', () => {
    test('a future date keeps the override live', async () => {
      openFor('ios', '2026-12-31');
      await expect(computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios'))
        .resolves.toMatchObject({ isOpen: true, platformOpen: true });
    });

    test('a past date retires it, with no deploy', async () => {
      openFor('ios', '2026-06-28');
      const res = await computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios');
      expect(res.isOpen).toBe(false);
      expect(res.closedReason).toBe('schedule');
    });

    // A bare date must cover the whole of that IST day, or an override set to
    // "until the 29th" would die at 5:30am on the 29th (midnight UTC).
    test('a bare date covers the end of that IST day', async () => {
      openFor('ios', '2026-06-29');
      await expect(computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios'))
        .resolves.toMatchObject({ isOpen: true, platformOpen: true });
      // ...and not the next IST morning.
      await expect(computeWarehouseStatus({}, new Date('2026-06-30T01:30:00Z'), SCHEDULE, 'ios'))
        .resolves.toMatchObject({ isOpen: false });
    });

    test('a full timestamp is honoured as given', async () => {
      openFor('ios', '2026-06-29T20:00:00+05:30');  // 20:00 IST, after the 21:00 test clock
      await expect(computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios'))
        .resolves.toMatchObject({ isOpen: false });
    });

    test('no expiry set means it runs until the list is cleared', async () => {
      openFor('ios', '');
      await expect(computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios'))
        .resolves.toMatchObject({ isOpen: true, platformOpen: true });
    });

    // Fails CLOSED: this override widens access, so a typo must not silently
    // hold the store open forever.
    test.each(['not a date', '31-12-2026', '2026-13-45'])('%s is treated as expired', async (value) => {
      openFor('ios', value);
      await expect(computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios'))
        .resolves.toMatchObject({ isOpen: false });
    });

    test('the expiry does not touch anyone else', async () => {
      openFor('ios', '2026-06-28');
      await expect(computeWarehouseStatus({}, DURING_HOURS, SCHEDULE, 'android'))
        .resolves.toEqual({ isOpen: true, closedMessage: '' });
    });
  });

  // The old key stays wired up so switching keys needs no coordinated release:
  // there is no window in which iOS breaks mid-review.
  describe('schedule_exempt_platforms (legacy)', () => {
    test.each([
      ['before opening', BEFORE_OPEN],
      ['after closing', AFTER_CLOSE],
      ['all day Sunday', SUNDAY],
    ])('an exempt platform is open %s', async (_when, now) => {
      exempt();
      const res = await computeWarehouseStatus({}, now, SCHEDULE, 'ios');
      expect(res).toMatchObject({ isOpen: true, scheduleExempt: true });
      expect(res.platformOpen).toBeUndefined();
    });

    test('a manual close still beats it — that is why the new key exists', async () => {
      exempt();
      const res = await computeWarehouseStatus({ warehouseOpen: false }, AFTER_CLOSE, SCHEDULE, 'ios');
      expect(res.isOpen).toBe(false);
      expect(res.closedReason).toBe('manual');
      expect(res.scheduleExempt).toBeUndefined();
    });

    test('a manual close beats it during business hours too', async () => {
      exempt();
      const res = await computeWarehouseStatus({ warehouseOpen: false }, DURING_HOURS, SCHEDULE, 'ios');
      expect(res.isOpen).toBe(false);
    });

    test('inside hours it changes nothing, and is not reported', async () => {
      exempt();
      const res = await computeWarehouseStatus({}, DURING_HOURS, SCHEDULE, 'ios');
      expect(res).toEqual({ isOpen: true, closedMessage: '' });
    });

    // Both keys set: the stronger one wins, and only one marker is reported.
    test('the new key wins when both list the platform', async () => {
      rc({ store_open_platforms: 'ios', schedule_exempt_platforms: 'ios' });
      const res = await computeWarehouseStatus({ warehouseOpen: false }, AFTER_CLOSE, SCHEDULE, 'ios');
      expect(res).toMatchObject({ isOpen: true, platformOpen: true });
      expect(res.scheduleExempt).toBeUndefined();
    });

    // An expired new key must fall back to the old one rather than to nothing,
    // so a stale expiry cannot be worse than not having set the key at all.
    test('an expired new key falls back to the legacy exemption', async () => {
      rc({
        store_open_platforms: 'ios',
        store_open_until: '2026-06-28',
        schedule_exempt_platforms: 'ios',
      });
      const res = await computeWarehouseStatus({}, AFTER_CLOSE, SCHEDULE, 'ios');
      expect(res).toMatchObject({ isOpen: true, scheduleExempt: true });
    });
  });
});
