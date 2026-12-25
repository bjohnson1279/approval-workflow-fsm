import { isCalendarDate } from './shared.js';
import type { Weekday, WorkCalendar } from './types.js';

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/** Bounds the work for absurd timestamps. A longer wait counts as its first five years. */
const MAX_COUNTED_DAYS = 5 * 366;

const WEEKDAYS: readonly Weekday[] = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const DEFAULT_WORK_DAYS: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
const DEFAULT_HOURS = { start: '09:00', end: '17:00' };
const TIME_OF_DAY = /^(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$/;

const toMinutes = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const toDateString = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const toUtcMidnight = (date: string): number => Date.parse(`${date}T00:00:00.000Z`);

/** Finds calendars that could never work, or that name a time zone nobody can resolve. */
export function findCalendarError(calendar: WorkCalendar | undefined): string | null {
  if (!calendar) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: calendar.timeZone });
  } catch {
    return `Calendar time zone '${calendar.timeZone}' is not known.`;
  }
  if (calendar.workDays?.length === 0) return 'Calendar needs at least one work day.';
  const { start, end } = calendar.hours ?? DEFAULT_HOURS;
  if (!TIME_OF_DAY.test(start) || !TIME_OF_DAY.test(end) || toMinutes(start) >= toMinutes(end)) {
    return `Calendar hours must run from an earlier to a later time, not '${start}' to '${end}'.`;
  }
  const badHoliday = calendar.holidays?.find((date) => !isCalendarDate(date));
  return badHoliday === undefined ? null : `Holiday '${badHoliday}' is not a YYYY-MM-DD date.`;
}

function createWorkDayCheck(calendar: WorkCalendar): (utcMidnight: number) => boolean {
  const workDays = new Set(calendar.workDays ?? DEFAULT_WORK_DAYS);
  const holidays = new Set(calendar.holidays);
  return (utcMidnight) =>
    workDays.has(WEEKDAYS[new Date(utcMidnight).getUTCDay()]!) &&
    !holidays.has(toDateString(utcMidnight));
}

/** Returns the zone's wall-clock time as if it were UTC, so plain date arithmetic works on it. */
function createLocalClock(timeZone: string): (ms: number) => number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric'
  });
  return (ms) => {
    const parts: Record<string, number> = {};
    for (const { type, value } of format.formatToParts(ms)) parts[type] = Number(value);
    const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts;
    return Date.UTC(year, month - 1, day, hour, minute, second);
  };
}

/** The calendar date in the calendar's own time zone. */
export function getLocalDate(calendar: WorkCalendar, ms: number): string {
  return toDateString(createLocalClock(calendar.timeZone)(ms));
}

/**
 * Builds a function that counts the working milliseconds between two instants. Days are cached,
 * so reuse it for repeated checks against the same calendar.
 */
export function createWorkTimeCounter(
  calendar: WorkCalendar
): (fromMs: number, toMs: number) => number {
  const toLocal = createLocalClock(calendar.timeZone);
  const isWorkDay = createWorkDayCheck(calendar);
  const { start, end } = calendar.hours ?? DEFAULT_HOURS;
  const cache = new Map<number, readonly [number, number]>();

  // The second pass corrects the offset when the first guess lands across a clock change.
  const toInstant = (local: number): number => {
    const guess = local - (toLocal(local) - local);
    return local - (toLocal(guess) - guess);
  };
  const getHours = (day: number): readonly [number, number] => {
    let hours = cache.get(day);
    if (!hours) {
      hours = [
        toInstant(day + toMinutes(start) * MS_PER_MINUTE),
        toInstant(day + toMinutes(end) * MS_PER_MINUTE)
      ];
      cache.set(day, hours);
    }
    return hours;
  };

  return (fromMs, toMs) => {
    const firstDay = toUtcMidnight(toDateString(toLocal(fromMs)));
    let total = 0;
    for (let i = 0; i < MAX_COUNTED_DAYS; i++) {
      const day = firstDay + i * MS_PER_DAY;
      // Local dates are at most a day away from UTC ones.
      if (day > toMs + MS_PER_DAY) break;
      if (!isWorkDay(day)) continue;
      const [opens, closes] = getHours(day);
      total += Math.max(0, Math.min(closes, toMs) - Math.max(opens, fromMs));
    }
    return total;
  };
}

/**
 * Moves a date by working days. Zero gives the date itself, or the next working day if it isn't
 * one. Other offsets don't count the starting date.
 */
export function addWorkDays(calendar: WorkCalendar, date: string, offset: number): string {
  const isWorkDay = createWorkDayCheck(calendar);
  const step = offset < 0 ? -MS_PER_DAY : MS_PER_DAY;
  let day = toUtcMidnight(date);
  if (offset === 0) {
    while (!isWorkDay(day)) day += step;
  }
  for (let left = Math.abs(offset); left > 0; ) {
    day += step;
    if (isWorkDay(day)) left--;
  }
  return toDateString(day);
}
