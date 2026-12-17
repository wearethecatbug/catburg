import type { Task, WorkspaceType } from "@/domain/task.types";
import { formatTimeFull } from "@/shared/utils/formatTime";
import { formatMmSs, getActivePomodoroConfig } from "@/domain/timer.logic";
import { DEFAULT_WORKSPACES, getWorkspaceLabel, type WorkspaceEntry } from "@/domain/workspaces";
import { isCanonicalIsoTimestamp } from "@/domain/task.date";

export interface TaskClockFormatters {
  day: (count: number) => string;
  hour: (count: number) => string;
  minute: (count: number) => string;
}

export interface CompactTaskClockFormatters extends TaskClockFormatters {
  month: (count: number) => string;
  year: (count: number) => string;
}

export interface TaskTimeCopy {
  breakCycle: (current: number, total: number) => string;
  workCycle: (current: number, total: number) => string;
  pomodoroSummary: (values: { phase: string; time: string; cycles: number; workMinutes: number; shortBreakMinutes: number; longBreakMinutes: number }) => string;
  overtime: (time: string) => string;
  deadlineUnset: string;
  formatDuration: (seconds: number) => string;
}

const defaultClockFormatters: TaskClockFormatters = {
  day: (count) => `${count}d`,
  hour: (count) => `${count}h`,
  minute: (count) => `${count}m`,
};

const defaultCompactClockFormatters: CompactTaskClockFormatters = {
  ...defaultClockFormatters,
  month: (count) => `${count}mo`,
  year: (count) => `${count}y`,
};

const DAY_SECONDS = 86_400;
const APPROXIMATE_MONTH_DAYS = 30;
const APPROXIMATE_YEAR_MONTHS = 12;

function addCalendarMonthsClamped(source: Date, count: number) {
  // A zero-month anniversary must be an exact copy: re-setting its local
  // fields can choose a different instant in an autumn DST overlap.
  if (count === 0) return new Date(source);

  const rawMonth = source.getMonth() + count;
  const targetYear = source.getFullYear() + Math.floor(rawMonth / APPROXIMATE_YEAR_MONTHS);
  const targetMonth = ((rawMonth % APPROXIMATE_YEAR_MONTHS) + APPROXIMATE_YEAR_MONTHS) % APPROXIMATE_YEAR_MONTHS;
  const daysInTargetMonth = targetMonth === 1
    ? (targetYear % 4 === 0 && (targetYear % 100 !== 0 || targetYear % 400 === 0) ? 29 : 28)
    : [3, 5, 8, 10].includes(targetMonth) ? 30 : 31;

  // Update the final local date fields in one operation. Moving the source
  // through day one first can normalize an otherwise valid hour when that
  // intermediate date is a DST transition.
  const result = new Date(source);
  result.setFullYear(targetYear, targetMonth, Math.min(source.getDate(), daysInTargetMonth));
  return result;
}

function getCalendarParts(from: Date, to: Date, totalSeconds: number) {
  let totalMonths = Math.max(0, (to.getFullYear() - from.getFullYear()) * APPROXIMATE_YEAR_MONTHS + to.getMonth() - from.getMonth());
  let anniversary = addCalendarMonthsClamped(from, totalMonths);
  while (totalMonths > 0 && anniversary > to) {
    totalMonths -= 1;
    anniversary = addCalendarMonthsClamped(from, totalMonths);
  }

  // Derive the residual from the same rounded task seconds the row displays.
  // That keeps a Deadline exactly at the 24-hour threshold from flickering to
  // “0d 23h” because the wall clock still has fractional milliseconds.
  const consumedSeconds = Math.floor((anniversary.getTime() - from.getTime()) / 1000);
  const remainingSeconds = Math.max(0, totalSeconds - consumedSeconds);
  return {
    years: Math.floor(totalMonths / APPROXIMATE_YEAR_MONTHS),
    months: totalMonths % APPROXIMATE_YEAR_MONTHS,
    days: Math.floor(remainingSeconds / DAY_SECONDS),
    hours: Math.floor((remainingSeconds % DAY_SECONDS) / 3600),
  };
}

function getFixedDurationParts(seconds: number) {
  let remainingDays = Math.floor(seconds / DAY_SECONDS);
  const years = Math.floor(remainingDays / (APPROXIMATE_MONTH_DAYS * APPROXIMATE_YEAR_MONTHS));
  remainingDays %= APPROXIMATE_MONTH_DAYS * APPROXIMATE_YEAR_MONTHS;
  const months = Math.floor(remainingDays / APPROXIMATE_MONTH_DAYS);
  remainingDays %= APPROXIMATE_MONTH_DAYS;
  return {
    years,
    months,
    days: remainingDays,
    hours: Math.floor((seconds % DAY_SECONDS) / 3600),
  };
}

function formatCompactParts(
  parts: { years: number; months: number; days: number; hours: number },
  formatters: CompactTaskClockFormatters,
) {
  if (parts.years > 0) return `${formatters.year(parts.years)} ${formatters.month(parts.months)} ${formatters.day(parts.days)}`;
  if (parts.months > 0) return `${formatters.month(parts.months)} ${formatters.day(parts.days)} ${formatters.hour(parts.hours)}`;
  return `${formatters.day(parts.days)} ${formatters.hour(parts.hours)}`;
}

/** Keeps unknown stored IDs intelligible without altering workspace identity. */
export function getReadableWorkspaceLabel(
  id: WorkspaceType,
  entries: readonly WorkspaceEntry[] = DEFAULT_WORKSPACES,
  unknownWorkspace: (id: WorkspaceType) => string = (unknownId) => `Unknown workspace (${unknownId})`,
): string {
  const label = getWorkspaceLabel(id, entries);
  const isKnown = entries.some((entry) => entry.id === id) ||
    DEFAULT_WORKSPACES.some((entry) => entry.id === id);
  return isKnown ? label : unknownWorkspace(id);
}

export function getTaskClock(
  task: Task,
  surface: "row" | "pinned" = "row",
  formatters: TaskClockFormatters = defaultClockFormatters,
): string {
  if (task.timerMode === "deadline" && !isCanonicalIsoTimestamp(task.targetAt)) return "—";
  if (task.timerMode === "pomodoro") return formatMmSs(task.remainingSec);
  if (
    task.remainingSec === 0 &&
    task.timerStatus === "expired" &&
    (task.timerMode === "duration" || task.timerMode === "deadline")
  ) return "00:00";
  const durationOvertime = task.timerMode === "duration" && task.remainingSec < 0;
  if (task.timerMode === "deadline" && task.remainingSec >= 86400) {
    const seconds = Math.trunc(task.remainingSec);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const clock = `${formatters.day(days)} ${formatters.hour(hours)}`;

    // Rows prioritize scanning while the Pinned card has room for the extra minute.
    return surface === "pinned" ? `${clock} ${formatters.minute(minutes)}` : clock;
  }
  const seconds = Math.abs(Math.trunc(task.remainingSec));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const clock =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
      : `${minutes}:${String(remainder).padStart(2, "0")}`;
  if (durationOvertime) {
    const overtimeClock = hours > 0
      ? clock
      : `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
    return `+${overtimeClock}`;
  }
  return task.remainingSec < 0 ? `-${clock}` : clock;
}

/**
 * Compact, scan-friendly clock for the mid-width task list. The default row
 * and Pinned clocks deliberately retain their existing precision contracts.
 * Deadline months/years follow the viewer's calendar; fixed durations use the
 * explicit 30-day/12-month approximation of the fixed seconds it stores.
 */
export function getCompactTaskClock(
  task: Task,
  formatters: CompactTaskClockFormatters = defaultCompactClockFormatters,
  now = new Date(),
): string {
  if (task.timerMode === 'deadline' && !isCanonicalIsoTimestamp(task.targetAt)) return '—';
  if (task.timerMode === 'pomodoro') return formatMmSs(task.remainingSec);
  if (
    task.remainingSec === 0
    && task.timerStatus === 'expired'
    && (task.timerMode === 'duration' || task.timerMode === 'deadline')
  ) return '00:00';

  const seconds = Math.abs(Math.trunc(task.remainingSec));
  if (seconds < DAY_SECONDS) return getTaskClock(task);

  const durationOvertime = task.timerMode === 'duration' && task.remainingSec < 0;
  const deadlineOverdue = task.timerMode === 'deadline' && task.remainingSec < 0;
  const calendarTarget = task.timerMode === 'deadline' ? new Date(task.targetAt ?? '') : null;
  const calendarReference = calendarTarget && Number.isFinite(calendarTarget.getTime())
    ? task.status === 'active'
      ? now
      : new Date(calendarTarget.getTime() - task.remainingSec * 1000)
    : null;
  const parts = calendarTarget && calendarReference && Number.isFinite(calendarReference.getTime())
    ? getCalendarParts(
      calendarTarget < calendarReference ? calendarTarget : calendarReference,
      calendarTarget < calendarReference ? calendarReference : calendarTarget,
      seconds,
    )
    : getFixedDurationParts(seconds);
  const clock = formatCompactParts(parts, formatters);
  const approximate = task.timerMode === 'duration' && (parts.years > 0 || parts.months > 0) ? '≈' : '';
  return durationOvertime ? `+${approximate}${clock}` : deadlineOverdue ? `-${clock}` : `${approximate}${clock}`;
}

export function getTaskTimeDescription(task: Task, copy?: TaskTimeCopy): string {
  const pomodoro =
    task.timerMode === "pomodoro"
      ? getActivePomodoroConfig(task.pomodoro)
      : null;
  if (pomodoro) {
    if (!copy) {
      const phase = pomodoro.isBreak
        ? `Break ${pomodoro.currentCycle}/${pomodoro.cycles}`
        : `Work ${pomodoro.currentCycle + 1}/${pomodoro.cycles}`;
      return `${phase}: ${formatMmSs(task.remainingSec)}. ${pomodoro.cycles} cycles: ${pomodoro.workDurationMin}m work, ${pomodoro.shortBreakMin}m break, ${pomodoro.longBreakMin}m long break`;
    }
    const phase = pomodoro.isBreak
      ? copy.breakCycle(pomodoro.currentCycle, pomodoro.cycles)
      : copy.workCycle(pomodoro.currentCycle + 1, pomodoro.cycles);
    return copy.pomodoroSummary({
      phase,
      time: formatMmSs(task.remainingSec),
      cycles: pomodoro.cycles,
      workMinutes: pomodoro.workDurationMin,
      shortBreakMinutes: pomodoro.shortBreakMin,
      longBreakMinutes: pomodoro.longBreakMin,
    });
  }
  if (task.timerMode === "duration" && task.remainingSec < 0)
    return copy
      ? copy.overtime(copy.formatDuration(-task.remainingSec))
      : `Overtime: ${formatTimeFull(-task.remainingSec)}`;
  if (task.timerMode === "deadline" && !isCanonicalIsoTimestamp(task.targetAt))
    return copy?.deadlineUnset ?? "Deadline date and time are not set";
  return copy ? copy.formatDuration(task.remainingSec) : formatTimeFull(task.remainingSec);
}
