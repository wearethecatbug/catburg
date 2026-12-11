function pad(value: number) { return String(value).padStart(2, '0'); }
function padYear(value: number) { return String(value).padStart(4, '0'); }

/** Returns true only for a lossless UTC ISO timestamp accepted by persistence. */
export function isCanonicalIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value;
}

/** Converts a browser datetime-local value to a canonical UTC instant. */
export function parseLocalDateTime(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second = '00', fraction = ''] = match;
  const local = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}`);
  if (
    !Number.isFinite(local.getTime()) ||
    local.getFullYear() !== Number(year) ||
    local.getMonth() !== Number(month) - 1 ||
    local.getDate() !== Number(day) ||
    local.getHours() !== Number(hour) ||
    local.getMinutes() !== Number(minute) ||
    local.getSeconds() !== Number(second)
  ) return null;
  return local.toISOString();
}

/** Formats a canonical instant for a datetime-local control in the viewer's local time. */
export function formatLocalDateTime(instant: string | undefined): string {
  if (!isCanonicalIsoTimestamp(instant)) return '';
  const date = new Date(instant);
  return `${padYear(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Formats a canonical instant in the current viewer's local calendar. */
export function formatTaskDate(instant: string | undefined, now = new Date(), language: 'en' | 'ru' = 'en'): string {
  if (!instant) return '';
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) return '';
  const calendarKey = (value: Date) => `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  const todayKey = calendarKey(now);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const dayKey = calendarKey(date);
  const locale = language === 'ru' ? 'ru-RU' : 'en-GB';
  const label = dayKey === todayKey ? (language === 'ru' ? 'Сегодня' : 'Today') : dayKey === calendarKey(tomorrow) ? (language === 'ru' ? 'Завтра' : 'Tomorrow') : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
  return `${label}, ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
