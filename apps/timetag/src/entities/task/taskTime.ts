import type { Task } from "@/domain/task.types";
import { getTimeDisplay } from "@/shared/utils/formatTime";
import { formatMmSs, getActivePomodoroConfig } from "@/domain/timer.logic";

export function getTaskClock(task: Task): string {
  if (task.timerMode === "pomodoro") return formatMmSs(task.remainingSec);
  if (task.timerMode === "deadline" && task.remainingSec > 86400)
    return getTimeDisplay(task.remainingSec).short;
  const seconds = Math.abs(Math.trunc(task.remainingSec));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  const clock =
    hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
      : `${minutes}:${String(remainder).padStart(2, "0")}`;
  return task.remainingSec < 0 ? `-${clock}` : clock;
}

export function getTaskTimeDescription(task: Task): string {
  const pomodoro =
    task.timerMode === "pomodoro"
      ? getActivePomodoroConfig(task.pomodoro)
      : null;
  if (pomodoro) {
    const phase = pomodoro.isBreak
      ? `Break ${pomodoro.currentCycle}/${pomodoro.cycles}`
      : `Work ${pomodoro.currentCycle + 1}/${pomodoro.cycles}`;
    return `${phase}: ${formatMmSs(task.remainingSec)}. ${pomodoro.cycles} cycles: ${pomodoro.workDurationMin}m work, ${pomodoro.shortBreakMin}m break, ${pomodoro.longBreakMin}m long break`;
  }
  return getTimeDisplay(task.remainingSec).full;
}
