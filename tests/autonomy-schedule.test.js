import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import moment from 'moment-timezone';
import { isQuietHours, startOfHelsinkiDay, deferPastQuietHours, scheduleNextWake } from '../src/autonomy-schedule.js';
import {
  AUTONOMY_TIMEZONE, WAKE_INTERVAL_MS, WAKE_JITTER_MS, QUIET_END_JITTER_MS, QUIET_HOURS_END,
} from '../src/autonomy-config.js';

const helsinki = date => moment(date).tz(AUTONOMY_TIMEZONE).format('YYYY-MM-DD HH:mm');
const at = isoUtc => new Date(isoUtc);

describe('isQuietHours (Helsinki time, wraps midnight)', () => {
  const cases = [
    // winter (EET, UTC+2)
    ['2026-12-14T08:00:00Z', false, '10:00 winter'],
    ['2026-12-14T20:59:00Z', false, '22:59 winter'],
    ['2026-12-14T21:00:00Z', true, '23:00 winter'],
    ['2026-12-14T22:30:00Z', true, '00:30 winter'],
    ['2026-12-15T05:59:00Z', true, '07:59 winter'],
    ['2026-12-15T06:00:00Z', false, '08:00 winter'],
    // summer (EEST, UTC+3): the same UTC hour is a different Helsinki hour
    ['2026-07-14T20:30:00Z', true, '23:30 summer (would be 22:30 if DST were ignored)'],
    ['2026-07-15T04:59:00Z', true, '07:59 summer'],
    ['2026-07-15T05:00:00Z', false, '08:00 summer'],
  ];
  for (const [iso, expected, label] of cases) {
    test(`${label} -> ${expected ? 'quiet' : 'awake'}`, () => {
      assert.equal(isQuietHours(at(iso)), expected, `${iso} is ${helsinki(at(iso))} Helsinki`);
    });
  }
});

describe('startOfHelsinkiDay', () => {
  test('10:00Z on 14 Dec is the Helsinki day that started 13 Dec 22:00Z', () => {
    assert.equal(startOfHelsinkiDay(at('2026-12-14T10:00:00Z')).toISOString(), '2026-12-13T22:00:00.000Z');
  });

  test('00:30 Helsinki still belongs to the new Helsinki day (not the UTC day)', () => {
    assert.equal(startOfHelsinkiDay(at('2026-12-14T22:30:00Z')).toISOString(), '2026-12-14T22:00:00.000Z');
  });
});

describe('deferPastQuietHours', () => {
  test('a daytime moment is returned unchanged', () => {
    const noon = at('2026-12-14T10:00:00Z');
    assert.equal(deferPastQuietHours(noon, () => 0.5).getTime(), noon.getTime());
  });

  test('03:00 moves to 08:00 plus the random offset, the same morning', () => {
    const result = deferPastQuietHours(at('2026-12-15T01:00:00Z'), () => 0.5);
    console.log('  deferred to', helsinki(result));
    assert.equal(result.getTime(), at('2026-12-15T06:00:00Z').getTime() + 0.5 * QUIET_END_JITTER_MS);
  });

  test('23:30 moves to 08:00 the NEXT morning', () => {
    const result = deferPastQuietHours(at('2026-12-14T21:30:00Z'), () => 0);
    assert.equal(helsinki(result), '2026-12-15 08:00');
  });
});

describe('scheduleNextWake', () => {
  const from = at('2026-12-14T08:00:00Z'); // 10:00 Helsinki

  test('jitter spans the configured window around the interval', () => {
    const earliest = scheduleNextWake(from, () => 0).getTime() - from.getTime();
    const latest = scheduleNextWake(from, () => 1).getTime() - from.getTime();
    const middle = scheduleNextWake(from, () => 0.5).getTime() - from.getTime();
    console.log(`  earliest=${earliest / 60000}min middle=${middle / 60000}min latest=${latest / 60000}min`);
    assert.equal(earliest, WAKE_INTERVAL_MS - WAKE_JITTER_MS);
    assert.equal(middle, WAKE_INTERVAL_MS);
    assert.equal(latest, WAKE_INTERVAL_MS + WAKE_JITTER_MS);
  });

  test('never schedules inside quiet hours, whatever the random draw, from any hour of the day', () => {
    for (let hour = 0; hour < 24; hour++) {
      for (const draw of [0, 0.25, 0.5, 0.75, 0.999]) {
        const result = scheduleNextWake(new Date(Date.UTC(2026, 11, 14, hour, 0)), () => draw);
        assert.equal(isQuietHours(result), false, `from ${hour}:00Z draw=${draw} landed in quiet hours at ${helsinki(result)}`);
      }
    }
  });

  test('an evening wake rolls over to the next morning, after quiet hours end', () => {
    const evening = at('2026-12-14T19:00:00Z'); // 21:00 Helsinki; +2h = 23:00 -> quiet
    const result = scheduleNextWake(evening, () => 0.5);
    console.log('  evening 21:00 ->', helsinki(result));
    assert.equal(helsinki(result).slice(0, 10), '2026-12-15');
    assert.ok(moment(result).tz(AUTONOMY_TIMEZONE).hour() >= QUIET_HOURS_END);
  });
});
