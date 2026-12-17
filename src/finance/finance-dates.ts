// Finance reports and due dates follow the office calendar in Asia/Jakarta.
// Jakarta is UTC+7 all year (no daylight saving), so a fixed offset is exact.
export const FINANCE_TIMEZONE = 'Asia/Jakarta';

export const DAY_MS = 24 * 60 * 60 * 1000;
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Jakarta calendar date of an instant, as UTC midnight of that date. */
export function jakartaDay(instant: Date) {
  return new Date(
    Math.floor((instant.getTime() + JAKARTA_OFFSET_MS) / DAY_MS) * DAY_MS,
  );
}

/** First instant of a Jakarta calendar date (the date given as UTC midnight). */
export function jakartaDayStart(day: Date) {
  return new Date(day.getTime() - JAKARTA_OFFSET_MS);
}

export function addDays(day: Date, days: number) {
  return new Date(day.getTime() + days * DAY_MS);
}

/** Monday of the week that contains `day`. */
export function startOfWeek(day: Date) {
  const weekday = day.getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

export function startOfMonth(day: Date) {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));
}

export function startOfNextMonth(day: Date) {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1));
}

/** `YYYY-MM-DD` of a calendar date given as UTC midnight. */
export function dayKey(day: Date) {
  return day.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (both calendar dates as UTC midnight). */
export function daysBetween(from: Date, to: Date) {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}
