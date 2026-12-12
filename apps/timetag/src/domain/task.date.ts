import { formatCalendarDateInput, parseCalendarDateInput } from './calendar-date-input';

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

/** Formats an app-local deadline value for manual entry without changing its ISO representation. */
export function formatLocalDateTimeInput(value: string, language: string | undefined): string {
  if (!language?.toLowerCase().startsWith('ru')) return value;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)$/.exec(value);
  if (!match) return value;
  const [, date, time] = match;
  return `${formatCalendarDateInput(date, language)} ${time}`;
}

/**
 * Converts a deadline entered in the current interface language to its app-local
 * ISO form. A date without a time retains the current picker or editor time.
 */
export function parseLocalDateTimeInput(value: string, language: string | undefined, fallback: string): string | null {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(trimmed)) {
    const normalized = trimmed.length === 16 ? `${trimmed}:00` : trimmed;
    return parseLocalDateTime(normalized) ? normalized : null;
  }
  const match = /^(.*?)(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  if (!match) return null;
  const [, rawDate, rawHour, rawMinute, rawSecond] = match;
  const date = parseCalendarDateInput(rawDate, language);
  if (!date) return null;
  const fallbackTime = /T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(fallback);
  const hour = rawHour ?? fallbackTime?.[1] ?? '00';
  const minute = rawMinute ?? fallbackTime?.[2] ?? '00';
  const second = rawSecond ?? fallbackTime?.[3] ?? '00';
  const normalized = `${date}T${hour.padStart(2, '0')}:${minute}:${second}`;
  return parseLocalDateTime(normalized) ? normalized : null;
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
