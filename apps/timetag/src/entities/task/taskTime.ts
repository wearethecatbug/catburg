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
