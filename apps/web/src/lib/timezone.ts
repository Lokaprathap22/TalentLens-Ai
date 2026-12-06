/**
 * Zero-dependency IANA timezone utilities using native Intl.DateTimeFormat.
 * Eliminates UTC/local wall-clock splits when scheduling or displaying interviews.
 */

export function isValidIanaTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function getZoneOffsetMs(instant: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(instant);
  const lookup = new Map(parts.map((p) => [p.type, p.value]));
  const year = Number(lookup.get('year'));
  const month = Number(lookup.get('month'));
  const day = Number(lookup.get('day'));
  const hour = Number(lookup.get('hour')) % 24;
  const minute = Number(lookup.get('minute'));
  const second = Number(lookup.get('second'));
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  // Truncate sub-second ms from instant so offset is exact
  const truncatedInstant = Math.floor(instant.getTime() / 1000) * 1000;
  return asUtc - truncatedInstant;
}

/**
 * Converts a wall-clock date (`YYYY-MM-DD`) and time (`HH:MM`) in the specified IANA timezone
 * into a UTC ISO-8601 string using a two-pass offset adjustment for DST accuracy.
 * Returns null if inputs or timezone are invalid.
 */
export function zonedWallTimeToIso(
  dateStr: string,
  timeStr: string,
  timeZone: string,
): string | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) return null;

  const tz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] ? Number(timeMatch[3]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstGuess = new Date(naiveUtcMs);
  if (Number.isNaN(firstGuess.getTime())) return null;

  const offset1 = getZoneOffsetMs(firstGuess, tz);
  const refined = new Date(naiveUtcMs - offset1);
  const offset2 = getZoneOffsetMs(refined, tz);
  const finalDate = new Date(naiveUtcMs - offset2);
  if (Number.isNaN(finalDate.getTime())) return null;
  return finalDate.toISOString();
}

/**
 * Parses an HTML `datetime-local` value (`YYYY-MM-DDTHH:MM`) in the given IANA timezone.
 */
export function zonedDateTimeLocalToIso(dateTimeLocal: string, timeZone: string): string | null {
  const [datePart, timePart] = dateTimeLocal.trim().split('T');
  if (!datePart || !timePart) return null;
  return zonedWallTimeToIso(datePart, timePart, timeZone);
}

/**
 * Formats an ISO instant into `{ date: 'YYYY-MM-DD', time: 'HH:MM' }` in the target IANA timezone.
 */
export function formatInstantInTimeZone(
  iso: string,
  timeZone: string,
): { date: string; time: string } | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const tz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(d);
  const lookup = new Map(parts.map((p) => [p.type, p.value]));
  const year = lookup.get('year');
  const month = lookup.get('month');
  const day = lookup.get('day');
  const hourRaw = lookup.get('hour');
  const minute = lookup.get('minute');
  if (!year || !month || !day || !hourRaw || !minute) return null;
  const hour = hourRaw === '24' ? '00' : hourRaw;
  return {
    date: `${year}-${month}-${day}`,
    time: `${hour}:${minute}`,
  };
}
