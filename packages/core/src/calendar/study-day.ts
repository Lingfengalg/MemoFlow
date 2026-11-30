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

export function addCalendarDays(dayKey: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) {
    throw new Error(`Invalid dayKey format: ${dayKey}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatCalendarDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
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
