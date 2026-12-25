import type { Reminder } from './task.types';

export type ReminderCadence = 'once' | 'daily' | 'weekly' | 'monthly' | 'monthly-last-day' | 'yearly';
export type MissingDatePolicy = 'skip' | 'last-day';
export type ReminderRemoteState = 'pending' | 'active' | 'cancelled' | 'failed' | 'already-delivered';
export type ReminderOperation =
  | 'create'
  | 'update'
  | 'cancel'
  | 'task-done'
  | 'task-delete'
  | 'task-undo-delete'
  | 'task-reopen'
  | 'subscription-register'
  | 'subscription-update'
  | 'subscription-revoke';

export interface ReminderSchedule {
  cadence: ReminderCadence;
  localDate: string;
  localTime: string;
  timeZone: string;
  /** Original user-selected day. It remains stable while a shortened month is clamped. */
  anchorDate?: string;
  /** Missing calendar dates skip by default. The explicit alternative is the last day of that month. */
  missingDatePolicy?: MissingDatePolicy;
  /** The exact next instant chosen for this wall-clock schedule. */
  nextOccurrenceAt: string;
}

function zoneParts(instant: number, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(instant));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` };
}
function localInstant(date: string, time: string, timeZone: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const [year, month, day] = date.split('-').map(Number); const [hour, minute] = time.split(':').map(Number);
  if (![year, month, day, hour, minute].every(Number.isFinite) || hour > 23 || minute > 59 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  let candidate = Date.UTC(year, month - 1, day, hour, minute);
  try {
    for (let iteration = 0; iteration < 4; iteration += 1) {
      const actual = zoneParts(candidate, timeZone); if (actual.date === date && actual.time === time) return candidate;
      const desiredUtc = Date.UTC(year, month - 1, day, hour, minute);
      const [actualYear, actualMonth, actualDay] = actual.date.split('-').map(Number); const [actualHour, actualMinute] = actual.time.split(':').map(Number);
      const actualUtc = Date.UTC(actualYear, actualMonth - 1, actualDay, actualHour, actualMinute);
      candidate += desiredUtc - actualUtc;
    }
  } catch {
    return null;
  }
  return null; // DST gap has no matching local instant; caller rejects it.
}
function validLocalTime(time: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(time)) return false;
  const [hour, minute] = time.split(':').map(Number);
  return Number.isFinite(hour) && Number.isFinite(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}
function validTimeZone(timeZone: string): boolean {
  try {
    zoneParts(0, timeZone);
    return true;
  } catch {
    return false;
  }
}
function addCalendarDays(date: string, days: number): string { const [year, month, day] = date.split('-').map(Number); const result = new Date(Date.UTC(year, month - 1, day + days)); return result.toISOString().slice(0, 10); }

export function parseCalendarDate(date: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText); const month = Number(monthText); const day = Number(dayText);
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day ? { year, month, day } : null;
}
function formatCalendarDate(year: number, month: number, day: number) { return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`; }
function lastCalendarDay(year: number, month: number) { return new Date(Date.UTC(year, month, 0)).getUTCDate(); }
function isCalendarCadence(cadence: ReminderCadence) { return cadence === 'monthly' || cadence === 'monthly-last-day' || cadence === 'yearly'; }

function occurrenceDate(cadence: ReminderCadence, anchorDate: string, year: number, month: number, policy: MissingDatePolicy): string | null {
  const anchor = parseCalendarDate(anchorDate);
  if (!anchor) return null;
  const lastDay = lastCalendarDay(year, month);
  if (cadence === 'monthly-last-day') return formatCalendarDate(year, month, lastDay);
  const requestedDay = anchor.day;
  if (requestedDay <= lastDay) return formatCalendarDate(year, month, requestedDay);
  return policy === 'last-day' ? formatCalendarDate(year, month, lastDay) : null;
}

function nextCalendarOccurrence(schedule: ReminderSchedule, now: number): ReminderSchedule | null {
  const anchorDate = schedule.anchorDate ?? schedule.localDate;
  const currentDate = parseCalendarDate(schedule.localDate);
  const anchor = parseCalendarDate(anchorDate);
  if (!currentDate || !anchor) return null;
  const policy = schedule.missingDatePolicy ?? 'skip';
  let year = currentDate.year;
  let month = currentDate.month;
  for (let attempts = 0; attempts < 4800; attempts += 1) {
    const candidateMonth = schedule.cadence === 'yearly' ? anchor.month : month;
    const localDate = occurrenceDate(schedule.cadence, anchorDate, year, candidateMonth, policy);
    const persisted = Date.parse(schedule.nextOccurrenceAt);
    if (localDate === schedule.localDate && Number.isFinite(persisted) && persisted > now) {
      try {
        const actual = zoneParts(persisted, schedule.timeZone);
        // A valid later fallback-fold instant is deliberately retained, but
        // only for the anchor-derived calendar date and selected wall time.
        if (actual.date === schedule.localDate && actual.time === schedule.localTime) return schedule;
      } catch {
        return null;
      }
    }
    const candidate = localDate === null ? null : localInstant(localDate, schedule.localTime, schedule.timeZone);
    if (localDate !== null && candidate !== null && candidate > now) return {
      ...schedule,
      localDate,
      anchorDate,
      ...(schedule.cadence === 'monthly-last-day' ? {} : { missingDatePolicy: policy }),
      nextOccurrenceAt: new Date(candidate).toISOString(),
    };
    if (schedule.cadence === 'yearly') year += 1;
    else { month += 1; if (month > 12) { month = 1; year += 1; } }
  }
  return null;
}
export function nextFutureOccurrence(schedule: ReminderSchedule, nowIso: string): ReminderSchedule | null {
  const now = Date.parse(nowIso); if (!Number.isFinite(now)) return null;
  if (schedule.cadence === 'once') return Date.parse(schedule.nextOccurrenceAt) > now ? schedule : null;
  // Calendar schedules must validate the persisted wall date against their
  // immutable anchor too.  A future ISO instant alone is not sufficient:
  // clamped/skip rules may otherwise silently change the selected ordinal.
  if (isCalendarCadence(schedule.cadence)) return nextCalendarOccurrence(schedule, now);
  // A persisted instant can deliberately be the later occurrence in a fall-back
  // fold. Retain that exact choice while it is still future; localInstant() is
  // only used when selecting a new recurring occurrence.
  const persisted = Date.parse(schedule.nextOccurrenceAt);
  if (Number.isFinite(persisted) && persisted > now) {
    try {
      const actual = zoneParts(persisted, schedule.timeZone);
      if (actual.date === schedule.localDate && actual.time === schedule.localTime) return schedule;
    } catch {
      return null;
    }
  }
  let localDate = schedule.localDate;
  let candidate = localInstant(localDate, schedule.localTime, schedule.timeZone);
  const step = schedule.cadence === 'daily' ? 1 : 7;
  if (candidate === null || candidate <= now) {
    // A local calendar day is 23 or 25 hours around DST. Start conservatively,
    // then walk local dates so a fall-back day cannot skip an eligible occurrence.
    // A historical spring-forward gap has no instant to subtract from `now`.
    // Compare calendar days in the selected zone instead: UTC midnight can be
    // one local day ahead in negative offsets (for example America/Nuuk).
    let missed: number;
    if (candidate === null) {
      const anchorDay = Date.parse(`${localDate}T00:00:00.000Z`);
      try {
        const zonedToday = Date.parse(`${zoneParts(now, schedule.timeZone).date}T00:00:00.000Z`);
        missed = Math.max(1, Math.floor((zonedToday - anchorDay) / (step * 86_400_000)));
      } catch {
        return null;
      }
    } else {
      missed = Math.max(1, Math.floor((now - candidate) / (step * 86_400_000)));
    }
    localDate = addCalendarDays(localDate, missed * step);
    candidate = localInstant(localDate, schedule.localTime, schedule.timeZone);
  }
  // Missing wall-clock times on spring-forward dates are not occurrences. Bound
  // the walk after the coarse calendar estimate so malformed data cannot loop.
  for (let attempts = 0; attempts < 8; attempts += 1) {
    if (candidate !== null && candidate > now) return { ...schedule, localDate, nextOccurrenceAt: new Date(candidate).toISOString() };
    localDate = addCalendarDays(localDate, step);
    candidate = localInstant(localDate, schedule.localTime, schedule.timeZone);
  }
  return null;
}

/**
 * Builds the persisted wall-clock schedule used by the Reminders form.  This
 * deliberately shares the contract's DST and IANA-zone resolution rather than
 * letting a UI caller manufacture an ISO instant in the browser's zone.
 */
export function buildReminderSchedule(
  input: Pick<ReminderSchedule, 'cadence' | 'localDate' | 'localTime' | 'timeZone' | 'missingDatePolicy' | 'anchorDate'>,
  nowIso = new Date().toISOString(),
): ReminderSchedule | null {
  const { cadence, localDate, localTime, timeZone } = input;
  if (!['once', 'daily', 'weekly', 'monthly', 'monthly-last-day', 'yearly'].includes(cadence)) return null;
  const calendar = isCalendarCadence(cadence);
  const anchorDate = calendar ? input.anchorDate ?? localDate : undefined;
  if (anchorDate !== undefined && !parseCalendarDate(anchorDate)) return null;
  if (!parseCalendarDate(localDate) || !validLocalTime(localTime) || !validTimeZone(timeZone)) return null;
  const initialDate = cadence === 'monthly-last-day'
    ? (() => { const parsed = parseCalendarDate(localDate); return parsed ? formatCalendarDate(parsed.year, parsed.month, lastCalendarDay(parsed.year, parsed.month)) : localDate; })()
    : localDate;
  const initialInstant = localInstant(initialDate, localTime, timeZone);
  // A one-time reminder has no later opportunity when its selected local time
  // does not exist. Recurrences, however, may legitimately use a historical
  // spring-forward gap as their anchor: nextFutureOccurrence() walks to the
  // next real wall-clock occurrence under the selected cadence.
  if (initialInstant === null && cadence === 'once') return null;
  const schedule: ReminderSchedule = {
    cadence,
    localDate: initialDate,
    localTime,
    timeZone,
    ...(anchorDate === undefined ? {} : { anchorDate }),
    ...(calendar && cadence !== 'monthly-last-day' ? { missingDatePolicy: input.missingDatePolicy ?? 'skip' } : {}),
    // The sentinel is never persisted for a recurrence: nextFutureOccurrence
    // replaces it with an actual future instant, or rejects an invalid input.
    nextOccurrenceAt: initialInstant === null ? nowIso : new Date(initialInstant).toISOString(),
  };
  return nextFutureOccurrence(schedule, nowIso);
}

/** Previewed occurrences use the same timezone and calendar rules as delivery. */
export function previewFutureOccurrences(schedule: ReminderSchedule, nowIso: string, count = 3): ReminderSchedule[] {
  const preview: ReminderSchedule[] = [];
  let current = nextFutureOccurrence(schedule, nowIso);
  while (current && preview.length < count) {
    preview.push(current);
    current = current.cadence === 'once' ? null : nextFutureOccurrence(current, new Date(Date.parse(current.nextOccurrenceAt) + 1).toISOString());
  }
  return preview;
}

export interface ReminderRemote {
  state: ReminderRemoteState;
  scheduleId?: string;
  version?: number;
  pendingOperation?: ReminderOperation;
  idempotencyKey?: string;
  occurrenceId?: string;
  /** Persisted local identity for a pending intent; absent in older snapshots. */
  intentSequence?: number;
  issuedAt?: string;
}

export interface ScheduledReminderRecord {
  id: string;
  /** User-facing copy for an independent reminder. Older records omit it. */
  title?: string;
  taskId?: string;
  enabled: boolean;
  /** A local one-occurrence deferral. It never changes the recurring anchor. */
  snoozedUntil?: string;
  /** Persisted open-tab receipt, used to avoid replaying an occurrence after reload. */
  lastFiredOccurrenceId?: string;
  lastFiredAt?: string;
  /** One snooze is available per observed occurrence. */
  snoozedForOccurrenceId?: string;
  snoozeConsumedOccurrenceId?: string;
  /** A cancellation tombstone kept only until a real transport can reconcile it. */
  deleted?: boolean;
  kind: 'scheduled';
  schedule: ReminderSchedule;
  remote: ReminderRemote;
}

/** A historical Task.reminders marker. It is deliberately not a schedule. */
export interface LegacyReminderRecord {
  id: string;
  markerId: string;
  taskId: string;
  enabled: boolean;
  kind: 'legacy-marker';
  remote: Pick<ReminderRemote, 'state'>;
}

export type ReminderRecord = ScheduledReminderRecord | LegacyReminderRecord;

export interface ReminderSubscription {
  endpoint: string;
  keys: { auth: string; p256dh: string };
  expirationTime?: number | null;
}

export type ReminderCommand =
  | {
      operation: Exclude<ReminderOperation, 'subscription-register' | 'subscription-update' | 'subscription-revoke'>;
      reminderId: string;
      /** Required for create; replacement draft for update. */
      reminder?: ScheduledReminderRecord;
      taskId?: string;
      scheduleId?: string;
      expectedVersion?: number;
      occurrenceId?: string;
      /** Monotonically increasing local intent order while no server version exists. */
      intentSequence?: number;
      idempotencyKey: string;
      issuedAt: string;
    }
  | {
      operation: 'subscription-register' | 'subscription-update' | 'subscription-revoke';
      subscription: ReminderSubscription;
      idempotencyKey: string;
      issuedAt: string;
    };

export type ReminderCommandResult =
  | { kind: 'success'; reminder?: ReminderRecord; nextOccurrenceAt?: string }
  | { kind: 'conflict'; current: ReminderRecord }
  | { kind: 'retryable'; code: 'offline' | 'timeout' }
  | { kind: 'rejected'; code: string };

export interface ReminderContractEmulator {
  execute(command: ReminderCommand): Promise<ReminderCommandResult>;
  snapshot(): ReminderRecord[];
}

/** Creates the intent stored locally before a controlled transport acknowledges it. */
export function createReminderCommand(
  record: ReminderRecord,
  operation: Exclude<ReminderOperation, 'subscription-register' | 'subscription-update' | 'subscription-revoke'>,
  issuedAt: string,
  idempotencyKey: string,
): ReminderCommand {
  const remote = record.remote as ReminderRemote;
  return {
    operation,
    reminderId: record.id,
    ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
    ...(remote.scheduleId !== undefined ? { scheduleId: remote.scheduleId } : {}),
    ...(remote.version !== undefined ? { expectedVersion: remote.version } : {}),
    ...(remote.occurrenceId !== undefined ? { occurrenceId: remote.occurrenceId } : {}),
    ...((operation === 'create' || operation === 'update') && record.kind === 'scheduled' ? { reminder: clone(record) } : {}),
    ...((operation !== 'create' && operation !== 'update' && record.kind === 'scheduled' && remote.scheduleId === undefined) ? { reminder: clone(record) } : {}),
    ...(remote.intentSequence !== undefined ? { intentSequence: remote.intentSequence } : {}),
    idempotencyKey,
    issuedAt,
  };
}

/** Applies a receipt only to the still-current local intent. Late receipts are inert. */
export function applyReminderCommandResult(
  record: ReminderRecord,
  command: ReminderCommand,
  result: ReminderCommandResult,
): ReminderRecord {
  if ('subscription' in command || command.reminderId !== record.id || (record.remote as ReminderRemote).idempotencyKey !== command.idempotencyKey) return record;
  const currentVersion = (record.remote as ReminderRemote).version;
  const sameIdentity = (received: ReminderRecord): boolean => {
    if (received.id !== record.id || received.kind !== record.kind || received.taskId !== record.taskId) return false;
    return record.kind !== 'scheduled' || received.kind !== 'scheduled' || record.remote.scheduleId === undefined || received.remote.scheduleId === record.remote.scheduleId;
  };
  if (result.kind === 'success' && result.reminder && sameIdentity(result.reminder)) {
    const acknowledgedVersion = (result.reminder.remote as ReminderRemote).version;
    if (acknowledgedVersion === undefined || (currentVersion !== undefined && acknowledgedVersion <= currentVersion)) return record;
    if (record.kind !== 'scheduled' || result.reminder.kind !== 'scheduled') return result.reminder;
    // Acknowledge remote scheduling fields while retaining local delivery
    // state that may have changed while the request was in flight. Snooze is
    // intentionally device-only and must not be rolled back by its earlier
    // schedule receipt.
    const applied = { ...result.reminder };
    const localDeliveryFields: Array<keyof Pick<ScheduledReminderRecord,
      'snoozedUntil' | 'lastFiredOccurrenceId' | 'lastFiredAt' | 'snoozedForOccurrenceId' | 'snoozeConsumedOccurrenceId'>> = [
        'snoozedUntil', 'lastFiredOccurrenceId', 'lastFiredAt', 'snoozedForOccurrenceId', 'snoozeConsumedOccurrenceId',
      ];
    for (const field of localDeliveryFields) {
      if (record[field] === undefined) delete applied[field];
      else applied[field] = record[field];
    }
    return applied;
  }
  if (result.kind === 'retryable') return record;
  if (result.kind === 'conflict') {
    const conflictVersion = (result.current.remote as ReminderRemote).version;
    if (!sameIdentity(result.current) || conflictVersion === undefined || currentVersion === undefined || conflictVersion <= currentVersion) return record;
    // The server accepted an older intent. Keep the user's newer pending intent,
    // but rebase it on the authoritative revision and give that changed request a new key.
    return {
      ...record,
      remote: {
        ...record.remote,
        version: conflictVersion,
        occurrenceId: (result.current.remote as ReminderRemote).occurrenceId,
        intentSequence: ((record.remote as ReminderRemote).intentSequence ?? 0) + 1,
        idempotencyKey: `${command.idempotencyKey}:rebase:${((record.remote as ReminderRemote).intentSequence ?? 0) + 1}:${conflictVersion}`,
      },
    } as ReminderRecord;
  }
  return { ...record, remote: { ...record.remote, state: 'failed', pendingOperation: undefined } } as ReminderRecord;
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${stableValue(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function commandFingerprint(command: ReminderCommand): string { return stableValue(command); }

export function hasCoherentSchedule(schedule: ReminderSchedule): boolean {
  try {
    if (!schedule || !['once', 'daily', 'weekly', 'monthly', 'monthly-last-day', 'yearly'].includes(schedule.cadence) || typeof schedule.localDate !== 'string' || typeof schedule.localTime !== 'string' || typeof schedule.timeZone !== 'string' || typeof schedule.nextOccurrenceAt !== 'string') return false;
    if (schedule.anchorDate !== undefined && !parseCalendarDate(schedule.anchorDate)) return false;
    if (schedule.missingDatePolicy !== undefined && schedule.missingDatePolicy !== 'skip' && schedule.missingDatePolicy !== 'last-day') return false;
    if (isCalendarCadence(schedule.cadence) && !parseCalendarDate(schedule.anchorDate ?? schedule.localDate)) return false;
    if (!isCalendarCadence(schedule.cadence) && (schedule.anchorDate !== undefined || schedule.missingDatePolicy !== undefined)) return false;
    const instant = Date.parse(schedule.nextOccurrenceAt);
    if (!Number.isFinite(instant) || new Date(instant).toISOString() !== schedule.nextOccurrenceAt) return false;
    if (localInstant(schedule.localDate, schedule.localTime, schedule.timeZone) === null) return false;
    const atInstant = zoneParts(instant, schedule.timeZone);
    return atInstant.date === schedule.localDate && atInstant.time === schedule.localTime;
  } catch {
    return false;
  }
}

function validSchedule(schedule: ReminderSchedule, nowIso: string): boolean {
  return hasCoherentSchedule(schedule) && Date.parse(schedule.nextOccurrenceAt) > Date.parse(nowIso);
}

function validSubscription(subscription: ReminderSubscription, nowIso: string, allowExpired = false): boolean {
  if (!subscription.endpoint || !subscription.keys.auth || !subscription.keys.p256dh) return false;
  return allowExpired || subscription.expirationTime === undefined || subscription.expirationTime === null || (Number.isFinite(subscription.expirationTime) && subscription.expirationTime > Date.parse(nowIso));
}

/**
 * Deterministic transport substitute for the client contract. It has no network
 * or platform effects; callers inject the clock and may wrap execute for faults.
 */
export function createReminderContractEmulator(
  options: { initial?: ReminderRecord[]; now: () => string },
): ReminderContractEmulator {
  const reminders = new Map((options.initial ?? []).map((reminder) => [reminder.id, clone(reminder)]));
  const receipts = new Map<string, { fingerprint: string; result: ReminderCommandResult }>();
  const subscriptions = new Map<string, ReminderSubscription>();

  const remember = (command: ReminderCommand, result: ReminderCommandResult): ReminderCommandResult => {
    receipts.set(command.idempotencyKey, { fingerprint: commandFingerprint(command), result: clone(result) });
    return clone(result);
  };

  return {
    async execute(command) {
      const prior = receipts.get(command.idempotencyKey);
      if (prior) return prior.fingerprint === commandFingerprint(command) ? clone(prior.result) : { kind: 'rejected', code: 'idempotency_key_reused' };
      if ('subscription' in command) {
        for (const [endpoint, subscription] of subscriptions) {
          if (subscription.expirationTime !== undefined && subscription.expirationTime !== null && subscription.expirationTime <= Date.parse(options.now())) subscriptions.delete(endpoint);
        }
        if (!validSubscription(command.subscription, options.now(), command.operation === 'subscription-revoke')) {
          const receipt: ReminderCommandResult = { kind: 'rejected', code: 'invalid_subscription' };
          return remember(command, receipt);
        }
        if (command.operation === 'subscription-update' && !subscriptions.has(command.subscription.endpoint)) return remember(command, { kind: 'rejected', code: 'subscription_not_found' });
        if (command.operation === 'subscription-revoke') subscriptions.delete(command.subscription.endpoint);
        else subscriptions.set(command.subscription.endpoint, clone(command.subscription));
        const receipt: ReminderCommandResult = { kind: 'success' };
        return remember(command, receipt);
      }
      const current = reminders.get(command.reminderId);
      if (command.operation === 'create') {
        if (!command.reminder || command.reminder.kind !== 'scheduled' || command.reminder.id !== command.reminderId || command.taskId !== command.reminder.taskId || reminders.has(command.reminderId) || !validSchedule(command.reminder.schedule, options.now())) {
          const receipt: ReminderCommandResult = { kind: 'rejected', code: 'invalid_create' };
          return remember(command, receipt);
        }
        const created: ReminderRecord = { ...clone(command.reminder), remote: { ...command.reminder.remote, state: 'active', scheduleId: command.reminder.remote.scheduleId ?? `schedule-${command.reminder.id}`, occurrenceId: command.reminder.remote.occurrenceId ?? `occurrence-${command.reminder.id}:${command.reminder.schedule.nextOccurrenceAt}`, version: 1, pendingOperation: undefined, idempotencyKey: undefined } };
        reminders.set(created.id, created);
        const receipt: ReminderCommandResult = { kind: 'success', reminder: clone(created), nextOccurrenceAt: created.schedule.nextOccurrenceAt };
        return remember(command, receipt);
      }
      if (!current) {
        const cancellingWithoutReceipt = command.operation === 'cancel' || command.operation === 'task-done' || command.operation === 'task-delete';
        const restoringWithoutReceipt = command.operation === 'task-undo-delete' || command.operation === 'task-reopen';
        const draft = command.reminder;
        const coherentDraft = draft?.kind === 'scheduled'
          && draft.id === command.reminderId
          && draft.taskId === command.taskId
          && hasCoherentSchedule(draft.schedule);
        if (cancellingWithoutReceipt && coherentDraft) {
          const tombstone: ScheduledReminderRecord = {
            ...clone(draft),
            ...(command.operation === 'cancel' ? { enabled: false } : {}),
            remote: {
              ...draft.remote,
              state: 'cancelled',
              scheduleId: draft.remote.scheduleId ?? `schedule-${draft.id}`,
              occurrenceId: draft.remote.occurrenceId ?? `occurrence-${draft.id}:${draft.schedule.nextOccurrenceAt}`,
              version: 1,
              intentSequence: command.intentSequence,
              pendingOperation: undefined,
              idempotencyKey: undefined,
            },
          };
          reminders.set(tombstone.id, tombstone);
          return remember(command, { kind: 'success', reminder: clone(tombstone), nextOccurrenceAt: tombstone.schedule.nextOccurrenceAt });
        }
        if (restoringWithoutReceipt && coherentDraft) {
          const restoredSchedule = nextFutureOccurrence(draft.schedule, options.now());
          if (!draft.enabled || !restoredSchedule) return remember(command, { kind: 'rejected', code: 'restore_ineligible' });
          const restored: ScheduledReminderRecord = {
            ...clone(draft),
            schedule: clone(restoredSchedule),
            remote: {
              ...draft.remote,
              state: 'active',
              scheduleId: draft.remote.scheduleId ?? `schedule-${draft.id}`,
              occurrenceId: draft.remote.occurrenceId ?? `occurrence-${draft.id}:${restoredSchedule.nextOccurrenceAt}`,
              version: 1,
              intentSequence: command.intentSequence,
              pendingOperation: undefined,
              idempotencyKey: undefined,
            },
          };
          reminders.set(restored.id, restored);
          return remember(command, { kind: 'success', reminder: clone(restored), nextOccurrenceAt: restored.schedule.nextOccurrenceAt });
        }
        const receipt: ReminderCommandResult = { kind: 'rejected', code: 'reminder_not_found' };
        return remember(command, receipt);
      }
      if (current.kind === 'legacy-marker') {
        const receipt: ReminderCommandResult = { kind: 'rejected', code: 'legacy_marker' };
        return remember(command, receipt);
      }
      // A schedule may be reassigned (or made standalone) by an explicit update.
      // Other operations remain bound to the current task identity.
      if ((command.operation !== 'update' && command.taskId !== undefined && command.taskId !== current.taskId) ||
        (command.operation === 'update' && command.reminder?.taskId !== command.taskId) ||
        (command.scheduleId !== undefined && command.scheduleId !== current.remote.scheduleId)) {
        const receipt: ReminderCommandResult = { kind: 'rejected', code: 'task_owner_mismatch' };
        return remember(command, receipt);
      }
      if (command.intentSequence !== undefined && current.remote.intentSequence !== undefined && command.intentSequence < current.remote.intentSequence) {
        return remember(command, { kind: 'rejected', code: 'stale_intent' });
      }
      if (command.expectedVersion !== undefined && (current.remote as ReminderRemote).version !== command.expectedVersion) {
        const receipt: ReminderCommandResult = { kind: 'conflict', current: clone(current) };
        return remember(command, receipt);
      }
      if (command.occurrenceId !== undefined && current.remote.occurrenceId !== undefined && command.occurrenceId !== current.remote.occurrenceId) {
        const receipt: ReminderCommandResult = { kind: 'rejected', code: 'task_owner_mismatch' };
        return remember(command, receipt);
      }
      if (command.operation === 'update' && (!command.reminder || command.reminder.kind !== 'scheduled' || command.reminder.id !== current.id || !validSchedule(command.reminder.schedule, options.now()))) return remember(command, { kind: 'rejected', code: 'invalid_update' });
      const restoring = command.operation === 'task-undo-delete' || command.operation === 'task-reopen';
      const cancelling = command.operation === 'cancel' || command.operation === 'task-done' || command.operation === 'task-delete';
      if (cancelling && current.remote.state === 'already-delivered' && current.schedule.cadence === 'once') return remember(command, { kind: 'rejected', code: 'already_delivered' });
      const restoredSchedule = restoring ? nextFutureOccurrence(current.schedule, options.now()) : current.schedule;
      const acknowledgedSchedule = command.operation === 'update' && command.reminder ? command.reminder.schedule : restoredSchedule;
      if (restoring && (!current.enabled || !restoredSchedule || (current.remote.state !== 'cancelled' && current.remote.state !== 'active' && (current.remote.state !== 'already-delivered' || current.schedule.cadence === 'once')))) {
        const receipt: ReminderCommandResult = { kind: 'rejected', code: 'restore_ineligible' };
        return remember(command, receipt);
      }
      const next: ReminderRecord = {
            ...(command.operation === 'update' && command.reminder ? clone(command.reminder) : current),
            ...(command.operation === 'cancel' ? { enabled: false } : {}),
            schedule: clone(acknowledgedSchedule ?? current.schedule),
            remote: {
              ...current.remote,
              state: cancelling
                ? 'cancelled'
                : 'active',
              occurrenceId: acknowledgedSchedule && acknowledgedSchedule.cadence !== 'once' && acknowledgedSchedule.nextOccurrenceAt !== current.schedule.nextOccurrenceAt
                ? `occurrence-${current.id}:${acknowledgedSchedule.nextOccurrenceAt}`
                : current.remote.occurrenceId,
              pendingOperation: undefined,
              idempotencyKey: undefined,
              intentSequence: command.intentSequence ?? current.remote.intentSequence,
              version: ((current.remote as ReminderRemote).version ?? 0) + 1,
            },
          };
      reminders.set(next.id, next);
      const receipt: ReminderCommandResult = {
        kind: 'success',
        reminder: clone(next),
        ...(next.kind === 'scheduled' ? { nextOccurrenceAt: next.schedule.nextOccurrenceAt } : {}),
      };
      return remember(command, receipt);
    },
    snapshot: () => [...reminders.values()].map(clone),
  };
}

export function reminderMarker(record: ReminderRecord): Reminder {
  return { id: record.kind === 'legacy-marker' ? record.markerId : record.id, enabled: record.enabled };
}
