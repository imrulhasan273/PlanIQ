function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats an ISO/RFC3339 timestamp string or Date in the user's local timezone
 * as "YYYY-MM-DD HH:MM:SS" (or "YYYY-MM-DD HH:MM" when includeSeconds is false).
 */
export function formatLocalDateTime(value?: string | Date | null, includeSeconds = true): string {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    return typeof value === 'string' && value.trim() ? value : '—';
  }
  const datePart = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const timePart = includeSeconds
    ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return `${datePart} ${timePart}`;
}

/**
 * Returns a short label for the current local UTC offset, e.g. "UTC+6" or "UTC+5:30".
 */
export function getLocalUtcOffsetLabel(d = new Date()): string {
  const offsetMins = -d.getTimezoneOffset();
  if (offsetMins === 0) return 'UTC';
  const sign = offsetMins > 0 ? '+' : '-';
  const absMins = Math.abs(offsetMins);
  const hours = Math.floor(absMins / 60);
  const mins = absMins % 60;
  return mins === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${pad2(mins)}`;
}

/**
 * Formats a PostgreSQL recovery_target_time string in local time with explicit offset
 * (e.g. "2026-11-28 18:05:00+06:00").
 */
export function formatLocalPitrTimestamp(d = new Date()): string {
  const offsetMins = -d.getTimezoneOffset();
  const sign = offsetMins >= 0 ? '+' : '-';
  const absMins = Math.abs(offsetMins);
  const offH = pad2(Math.floor(absMins / 60));
  const offM = pad2(absMins % 60);
  return `${formatLocalDateTime(d, true)}${sign}${offH}:${offM}`;
}
