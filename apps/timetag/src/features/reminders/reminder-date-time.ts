import { buildReminderSchedule, parseCalendarDate } from '@/domain/reminder.contract';

export interface ReminderDateTimeDefaults {
  date: string;
  time: string;
}

function localPartsAt(instant: number, timeZone: string): ReminderDateTimeDefaults {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instant));
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return { date: `${read('year')}-${read('month')}-${read('day')}`, time: `${read('hour')}:${read('minute')}` };
}

/** Gives a new reminder a useful future wall-clock time without changing an edited schedule. */
export function futureReminderDefaults(timeZone: string, nowMs = Date.now()): ReminderDateTimeDefaults {
  const roundedStart = Math.ceil((nowMs + 15 * 60_000) / (5 * 60_000)) * (5 * 60_000);
  for (let instant = roundedStart; instant < roundedStart + 3 * 60 * 60_000; instant += 5 * 60_000) {
    try {
      const candidate = localPartsAt(instant, timeZone);
      const schedule = buildReminderSchedule({ cadence: 'once', localDate: candidate.date, localTime: candidate.time, timeZone }, new Date(nowMs).toISOString());
      if (schedule && Date.parse(schedule.nextOccurrenceAt) >= roundedStart) return candidate;
    } catch {
      // The editor will show its ordinary validation error if the zone itself is invalid.
      break;
    }
  }
  try {
    return localPartsAt(roundedStart, timeZone);
  } catch {
    const fallback = new Date(roundedStart);
    return { date: fallback.toISOString().slice(0, 10), time: fallback.toISOString().slice(11, 16) };
  }
}

/** Converts a completed compact time entry to the canonical 24-hour form. */
export function normalizeReminderTime(value: string): string | null {
  const compact = /^(\d{3,4})$/.exec(value.trim());
  const separated = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  const hours = compact ? Number(compact[1].slice(0, -2)) : separated ? Number(separated[1]) : Number.NaN;
  const minutes = compact ? Number(compact[1].slice(-2)) : separated ? Number(separated[2]) : Number.NaN;
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** Keeps reminder dates in ISO for scheduling while presenting the Russian convention in the editor. */
export function formatReminderDateInput(value: string, language: string | undefined): string {
  if (!language?.toLowerCase().startsWith('ru') || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return `${value.slice(8, 10)}.${value.slice(5, 7)}.${value.slice(0, 4)}`;
}

/** Accepts the shown locale format and returns the canonical date used by reminder scheduling. */
export function parseReminderDateInput(value: string, language: string | undefined): string | null {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return parseCalendarDate(trimmed) ? trimmed : null;
  if (!language?.toLowerCase().startsWith('ru')) return null;
  const russian = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(trimmed) ?? /^(\d{2})(\d{2})(\d{4})$/.exec(trimmed);
  if (!russian) return null;
  const [, day, month, year] = russian;
  const normalized = `${year}-${month}-${day}`;
  return parseCalendarDate(normalized) ? normalized : null;
}
