import { DEFAULT_STUDY_CUTOFF_HOUR, DEFAULT_STUDY_TZ } from '../types/domain.js';

export interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function getWallClockParts(utcMs: number, timeZone: string = DEFAULT_STUDY_TZ): WallClockParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const lookup = (type: Intl.DateTimeFormatPartTypes): number => {
    const entry = parts.find((p) => p.type === type);
    if (!entry) {
      throw new Error(`Failed to extract ${type} for timezone ${timeZone}`);
    }
    return Number(entry.value);
  };
  const hourRaw = lookup('hour');
  return {
    year: lookup('year'),
    month: lookup('month'),
    day: lookup('day'),
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: lookup('minute'),
    second: lookup('second'),
  };
}

export function formatCalendarDate(year: number, month: number, day: number): string {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseCalendarDate(dayKey: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) {
    throw new Error(`Invalid dayKey format: ${dayKey}`);
  }
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

export function addCalendarDays(dayKey: string, deltaDays: number): string {
  const { year, month, day } = parseCalendarDate(dayKey);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatCalendarDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

export function diffCalendarDays(fromDayKey: string, toDayKey: string): number {
  const a = parseCalendarDate(fromDayKey);
  const b = parseCalendarDate(toDayKey);
  const utcA = Date.UTC(a.year, a.month - 1, a.day);
  const utcB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((utcB - utcA) / 86_400_000);
}

/**
 * Computes MemoFlow's study day key (YYYY-MM-DD) using the database's IANA timezone
 * and 04:00 wall-clock cutoff (hours < cutoffHour belong to the previous calendar day).
 */
export function computeStudyDayKey(
  utcMs: number,
  timeZone: string = DEFAULT_STUDY_TZ,
  cutoffHour: number = DEFAULT_STUDY_CUTOFF_HOUR,
): string {
  const wall = getWallClockParts(utcMs, timeZone);
  const calendarKey = formatCalendarDate(wall.year, wall.month, wall.day);
  if (wall.hour < cutoffHour) {
    return addCalendarDays(calendarKey, -1);
  }
  return calendarKey;
}

/**
 * Computes the exact UTC timestamp (ms) corresponding to `dayKey` at `cutoffHour:00:00`
 * in `timeZone` (DST-safe via iterative wall-clock convergence).
 */
export function studyDayStartUtcMs(
  dayKey: string,
  timeZone: string = DEFAULT_STUDY_TZ,
  cutoffHour: number = DEFAULT_STUDY_CUTOFF_HOUR,
): number {
  const { year, month, day } = parseCalendarDate(dayKey);
  const targetNaiveUtc = Date.UTC(year, month - 1, day, cutoffHour, 0, 0, 0);
  let guess = targetNaiveUtc;

  for (let i = 0; i < 4; i++) {
    const wall = getWallClockParts(guess, timeZone);
    const actualNaiveUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second, 0);
    const diff = targetNaiveUtc - actualNaiveUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/**
 * Computes the last millisecond (exclusive - 1) of a study day, i.e., next study day start - 1.
 */
export function studyDayEndUtcMs(
  dayKey: string,
  timeZone: string = DEFAULT_STUDY_TZ,
  cutoffHour: number = DEFAULT_STUDY_CUTOFF_HOUR,
): number {
  const nextDayKey = addCalendarDays(dayKey, 1);
  return studyDayStartUtcMs(nextDayKey, timeZone, cutoffHour) - 1;
}
