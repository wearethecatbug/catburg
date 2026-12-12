import { parseCalendarDate } from './reminder.contract';

/** Presents a canonical calendar day in the format used by the active interface. */
export function formatCalendarDateInput(value: string, language: string | undefined): string {
  if (!language?.toLowerCase().startsWith('ru') || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return `${value.slice(8, 10)}.${value.slice(5, 7)}.${value.slice(0, 4)}`;
}

/** Accepts the ISO, dotted Russian, and compact Russian forms for one calendar day. */
export function parseCalendarDateInput(value: string, language: string | undefined): string | null {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return parseCalendarDate(trimmed) ? trimmed : null;
  if (!language?.toLowerCase().startsWith('ru')) return null;
  const dotted = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(trimmed);
  const compact = /^(\d{2})(\d{2})(\d{4})$/.exec(trimmed);
  const parts = dotted ?? compact;
  if (!parts) return null;
  const [, day, month, year] = parts;
  const canonical = `${year}-${month}-${day}`;
  return parseCalendarDate(canonical) ? canonical : null;
}
