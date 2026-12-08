import type { PomodoroConfig, Task } from './task.types';

// ============================================================================
// Timer State Machine (pure, deterministic)
// ============================================================================

export type TimerEvent = 'toggle' | 'reset' | 'tick';
export interface TimerPhaseBoundary { kind: 'work-ended' | 'break-ended'; at: string; }

const MAX_POMODORO_CYCLES = 10;
const MAX_WORK_MINUTES = 60;
const MAX_SHORT_BREAK_MINUTES = 30;
const MAX_LONG_BREAK_MINUTES = 60;

export interface ActivePomodoroConfig extends PomodoroConfig {
  currentCycle: number;
  isBreak: boolean;
}

function isBoundedPositiveInteger(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maximum;
}

/**
 * Return only the Pomodoro records the current composer can create. Older
 * records without phase fields start at work cycle zero; malformed persisted
 * records deliberately keep the established generic-timer behavior.
 */
export function getActivePomodoroConfig(
  config: PomodoroConfig | undefined,
): ActivePomodoroConfig | null {
  if (
    !config ||
    !isBoundedPositiveInteger(config.cycles, MAX_POMODORO_CYCLES) ||
    !isBoundedPositiveInteger(config.workDurationMin, MAX_WORK_MINUTES) ||
    !isBoundedPositiveInteger(config.shortBreakMin, MAX_SHORT_BREAK_MINUTES) ||
    !isBoundedPositiveInteger(config.longBreakMin, MAX_LONG_BREAK_MINUTES)
  ) {
    return null;
  }

  const currentCycle = config.currentCycle ?? 0;
  const isBreak = config.isBreak ?? false;
  if (
    !Number.isInteger(currentCycle) ||
    currentCycle < 0 ||
    currentCycle > config.cycles ||
    typeof isBreak !== 'boolean' ||
    (isBreak && currentCycle === 0) ||
    (!isBreak && currentCycle >= config.cycles)
  ) {
    return null;
  }

  return {
    ...config,
    currentCycle,
    isBreak,
    // Before Timer Mode existed every phase advanced automatically. Retain
    // that behavior for task records which do not have the new snapshots.
    autoStartBreakAfterFocus: config.autoStartBreakAfterFocus ?? true,
    autoStartFocusAfterBreak: config.autoStartFocusAfterBreak ?? true,
  };
}

function getPomodoroPhaseDurationSec(config: ActivePomodoroConfig): number {
  if (!config.isBreak) return config.workDurationMin * 60;
  return (config.currentCycle % 4 === 0 ? config.longBreakMin : config.shortBreakMin) * 60;
}

export function getDeadlineRemainingSec(
  targetAt: string | undefined,
  nowIso: string,
  allowOverdue: boolean,
): number | null {
  const target = targetAt ? new Date(targetAt).getTime() : Number.NaN;
  const now = new Date(nowIso).getTime();
  if (!Number.isFinite(target) || !Number.isFinite(now)) return null;

  const secondsUntilTarget = (target - now) / 1000;
  const remainingSec = secondsUntilTarget > 0
    ? Math.ceil(secondsUntilTarget)
    : Math.floor(secondsUntilTarget);

  return allowOverdue ? remainingSec : Math.max(0, remainingSec);
}

function getPausedRemainderMs(nowIso: string, anchorIso: string | undefined): number {
  const now = new Date(nowIso).getTime();
  const anchor = anchorIso ? new Date(anchorIso).getTime() : Number.NaN;
  if (!Number.isFinite(now) || !Number.isFinite(anchor)) return 0;

  const remainder = Math.floor((now - anchor) % 1000);
  return Math.min(999, Math.max(0, remainder));
}

function getStoredPausedRemainderMs(remainderMs: number | undefined): number {
  if (
    typeof remainderMs !== 'number' ||
    !Number.isInteger(remainderMs) ||
    remainderMs < 0 ||
    remainderMs > 999
  ) {
    return 0;
  }
  return remainderMs;
}

function getResumeAnchor(nowIso: string, remainderMs: number): string {
  if (remainderMs === 0) return nowIso;

  const now = new Date(nowIso).getTime();
  return Number.isFinite(now) ? new Date(now - remainderMs).toISOString() : nowIso;
}

export function shouldTickTimer(task: Task): boolean {
  if (task.timerMode === 'deadline') {
    const targetAt = task.targetAt ? new Date(task.targetAt).getTime() : Number.NaN;
    return (
      task.status === 'active' &&
      Number.isFinite(targetAt) &&
      (task.timerStatus !== 'expired' || Boolean(task.timerControls?.allowOverdue))
    );
  }

  return task.timerStatus === 'running';
}

export interface TimerToggleResult {
  patch: Partial<Task>;
  boundaries: TimerPhaseBoundary[];
  didAdvance: boolean;
}

/**
 * Compute the next timer state and retain any phase boundaries crossed by an
 * explicit user pause. The caller decides whether the transition is observable.
 */
export function toggleTimerWithBoundaries(task: Task, nowIso: string): TimerToggleResult {
  if (task.timerMode === 'deadline') return { patch: {}, boundaries: [], didAdvance: false };
  if (task.timerStatus === 'expired') return { patch: {}, boundaries: [], didAdvance: false };

  if (task.timerStatus === 'running') {
    const { patch: elapsedPatch, boundaries } = tickTimerWithBoundaries(task, nowIso);
    const didAdvance = elapsedPatch !== null;
    if (elapsedPatch?.timerStatus === 'expired') return { patch: elapsedPatch, boundaries, didAdvance };
    // A manual phase boundary may already have paused the new full phase.
    // Do not calculate a fractional remainder from the completed phase's
    // stale anchor when the user happened to toggle at that instant.
    if (elapsedPatch?.timerStatus === 'paused') {
      return { patch: { ...elapsedPatch, updatedAt: nowIso }, boundaries, didAdvance };
    }

    const pausedTimerRemainderMs = getPausedRemainderMs(
      nowIso,
      elapsedPatch?.lastTimerUpdateAt ?? task.lastTimerUpdateAt,
    );

    return {
      patch: {
        ...elapsedPatch,
        timerStatus: 'paused',
        lastTimerUpdateAt: undefined,
        pausedTimerRemainderMs,
        updatedAt: nowIso,
      },
      boundaries,
      didAdvance,
    };
  }

  const pausedTimerRemainderMs = getStoredPausedRemainderMs(task.pausedTimerRemainderMs);

  return {
    patch: {
      timerStatus: 'running',
      lastTimerUpdateAt: getResumeAnchor(nowIso, pausedTimerRemainderMs),
      pausedTimerRemainderMs: undefined,
      updatedAt: nowIso,
    },
    boundaries: [],
    didAdvance: false,
  };
}

/**
 * Compatibility wrapper for state owners that intentionally keep a toggle
 * silent, such as lifecycle reconciliation.
 */
export function toggleTimerState(task: Task, nowIso: string): Partial<Task> {
  return toggleTimerWithBoundaries(task, nowIso).patch;
}

/**
 * Reset timer to original duration.
 */
export function resetTimerState(task: Task, nowIso: string): Partial<Task> {
  if (task.timerMode === 'deadline') return {};
  const pomodoro = task.timerMode === 'pomodoro'
    ? getActivePomodoroConfig(task.pomodoro)
    : null;
  if (pomodoro) {
    const initialPomodoro = { ...pomodoro, currentCycle: 0, isBreak: false };
    const workDurationSec = initialPomodoro.workDurationMin * 60;
    return {
      remainingSec: workDurationSec,
      originalDurationSec: workDurationSec,
      pomodoro: initialPomodoro,
      timerStatus: 'idle',
      lastTimerUpdateAt: undefined,
      pausedTimerRemainderMs: undefined,
      updatedAt: nowIso,
    };
  }

  return {
    remainingSec: task.originalDurationSec,
    timerStatus: 'idle',
    lastTimerUpdateAt: undefined,
    pausedTimerRemainderMs: undefined,
    updatedAt: nowIso,
  };
}

/**
 * Reconcile a timer with an injected wall clock.
 */
function tickTimerInternal(task: Task, nowIso: string, boundaries?: TimerPhaseBoundary[]): Partial<Task> | null {
  const now = new Date(nowIso).getTime();
  if (!Number.isFinite(now)) return null;

  if (task.timerMode === 'deadline') {
    if (task.status !== 'active') return null;
    const allowOverdue = task.timerControls?.allowOverdue ?? false;
    const remainingSec = getDeadlineRemainingSec(task.targetAt, nowIso, allowOverdue);
    if (remainingSec === null) return null;
    const timerStatus = remainingSec <= 0 ? 'expired' : 'idle';

    if (remainingSec === task.remainingSec && timerStatus === task.timerStatus) return null;

    return { remainingSec, timerStatus };
  }

  if (!shouldTickTimer(task)) return null;

  if (task.timerStatus !== 'running') return null;

  const anchor = task.lastTimerUpdateAt ? new Date(task.lastTimerUpdateAt).getTime() : Number.NaN;
  if (!Number.isFinite(anchor)) {
    return { lastTimerUpdateAt: nowIso };
  }

  const elapsedSec = Math.floor((now - anchor) / 1000);
  if (elapsedSec <= 0) return null;

  const pomodoro = task.timerMode === 'pomodoro'
    ? getActivePomodoroConfig(task.pomodoro)
    : null;
  if (pomodoro && Number.isFinite(task.remainingSec) && task.remainingSec >= 0) {
    let remainingSec = Math.floor(task.remainingSec);
    let remainingElapsedSec = elapsedSec;
    let currentPomodoro = pomodoro;
    let originalDurationSec = task.originalDurationSec;
    // The validated configuration has at most ten work/break pairs, and each
    // iteration strictly advances a phase toward the terminal final break.
    while (remainingElapsedSec >= remainingSec) {
      const boundaryAt = new Date(anchor + (elapsedSec - remainingElapsedSec + remainingSec) * 1000).toISOString();
      remainingElapsedSec -= remainingSec;

      if (!currentPomodoro.isBreak) {
        boundaries?.push({ kind: 'work-ended', at: boundaryAt });
        const completedWork = currentPomodoro.currentCycle + 1;
        currentPomodoro = { ...currentPomodoro, currentCycle: completedWork, isBreak: true };
        remainingSec = getPomodoroPhaseDurationSec(currentPomodoro);
        originalDurationSec = remainingSec;
        if (!currentPomodoro.autoStartBreakAfterFocus) {
          return {
            remainingSec,
            originalDurationSec,
            pomodoro: currentPomodoro,
            timerStatus: 'paused',
            lastTimerUpdateAt: undefined,
            pausedTimerRemainderMs: undefined,
            updatedAt: nowIso,
          };
        }
        continue;
      }

      if (currentPomodoro.currentCycle >= currentPomodoro.cycles) {
        boundaries?.push({ kind: 'break-ended', at: boundaryAt });
        return {
          remainingSec: 0,
          originalDurationSec,
          pomodoro: currentPomodoro,
          timerStatus: 'expired',
          lastTimerUpdateAt: undefined,
        };
      }

      currentPomodoro = { ...currentPomodoro, isBreak: false };
      boundaries?.push({ kind: 'break-ended', at: boundaryAt });
      remainingSec = getPomodoroPhaseDurationSec(currentPomodoro);
      originalDurationSec = remainingSec;
      if (!currentPomodoro.autoStartFocusAfterBreak) {
        return {
          remainingSec,
          originalDurationSec,
          pomodoro: currentPomodoro,
          timerStatus: 'paused',
          lastTimerUpdateAt: undefined,
          pausedTimerRemainderMs: undefined,
          updatedAt: nowIso,
        };
      }
    }

    return {
      remainingSec: remainingSec - remainingElapsedSec,
      originalDurationSec,
      pomodoro: currentPomodoro,
      timerStatus: 'running',
      lastTimerUpdateAt: new Date(anchor + elapsedSec * 1000).toISOString(),
    };
  }

  const allowOverdue = task.timerControls?.allowOverdue ?? false;
  const autoReset = task.timerControls?.autoReset ?? false;
  const nextAnchor = new Date(anchor + elapsedSec * 1000).toISOString();

  if (autoReset && task.originalDurationSec > 0 && task.remainingSec > 0 && elapsedSec >= task.remainingSec) {
    const overflowSec = elapsedSec - task.remainingSec;
    return {
      remainingSec: task.originalDurationSec - (overflowSec % task.originalDurationSec),
      timerStatus: 'running',
      lastTimerUpdateAt: nextAnchor,
    };
  }

  const remainingSec = allowOverdue
    ? task.remainingSec - elapsedSec
    : Math.max(0, task.remainingSec - elapsedSec);
  const isExpired = !allowOverdue && remainingSec === 0;

  return {
    remainingSec,
    timerStatus: isExpired ? 'expired' : 'running',
    lastTimerUpdateAt: isExpired ? undefined : nextAnchor,
  };
}

/** Existing patch API for all non-notification timer consumers. */
export function tickTimer(task: Task, nowIso: string): Partial<Task> | null {
  return tickTimerInternal(task, nowIso);
}

/** One authoritative advance with its crossed Pomodoro boundaries. */
export function tickTimerWithBoundaries(task: Task, nowIso: string): { patch: Partial<Task> | null; boundaries: TimerPhaseBoundary[] } {
  const boundaries: TimerPhaseBoundary[] = [];
  return { patch: tickTimerInternal(task, nowIso, boundaries), boundaries };
}

function samePomodoroState(left: Task, right: Task): boolean {
  const leftPomodoro = getActivePomodoroConfig(left.pomodoro);
  const rightPomodoro = getActivePomodoroConfig(right.pomodoro);
  if (!leftPomodoro || !rightPomodoro) return false;
  return leftPomodoro.cycles === rightPomodoro.cycles
    && leftPomodoro.workDurationMin === rightPomodoro.workDurationMin
    && leftPomodoro.shortBreakMin === rightPomodoro.shortBreakMin
    && leftPomodoro.longBreakMin === rightPomodoro.longBreakMin
    && leftPomodoro.currentCycle === rightPomodoro.currentCycle
    && leftPomodoro.isBreak === rightPomodoro.isBreak
    && leftPomodoro.autoStartBreakAfterFocus === rightPomodoro.autoStartBreakAfterFocus
    && leftPomodoro.autoStartFocusAfterBreak === rightPomodoro.autoStartFocusAfterBreak;
}

/**
 * Recover Pomodoro phase boundaries from an accepted live peer snapshot only
 * when replaying the local running timer reaches that exact peer timer state.
 * This keeps snapshot reconciliation from treating a reset or edited timer as
 * an elapsed phase transition.
 */
export function recoverPomodoroBoundariesFromSnapshot(previous: Task, snapshot: Task, liveNowIso: string): TimerPhaseBoundary[] {
  if (
    previous.id !== snapshot.id ||
    previous.status !== 'active' ||
    snapshot.status !== 'active' ||
    previous.timerMode !== 'pomodoro' ||
    snapshot.timerMode !== 'pomodoro' ||
    previous.timerStatus !== 'running'
  ) return [];

  const liveNow = Date.parse(liveNowIso);
  // Running snapshots retain their authoritative timer anchor. A phase that
  // intentionally stops after its boundary records the same instant in
  // updatedAt instead. An expired snapshot can use the receiving live clock
  // only when its unchanged update timestamp proves the same timer lineage.
  const endpoint = snapshot.lastTimerUpdateAt
    ?? (snapshot.timerStatus === 'paused'
      ? snapshot.updatedAt
      : snapshot.timerStatus === 'expired' && snapshot.updatedAt === previous.updatedAt
        ? liveNowIso
        : undefined);
  if (!endpoint || !Number.isFinite(Date.parse(endpoint)) || !Number.isFinite(liveNow) || Date.parse(endpoint) > liveNow) return [];

  const result = tickTimerWithBoundaries(previous, endpoint);
  if (!result.patch || result.boundaries.length === 0) return [];
  const derived = { ...previous, ...result.patch };
  if (
    derived.remainingSec !== snapshot.remainingSec ||
    derived.originalDurationSec !== snapshot.originalDurationSec ||
    derived.timerStatus !== snapshot.timerStatus ||
    derived.lastTimerUpdateAt !== snapshot.lastTimerUpdateAt ||
    derived.pausedTimerRemainderMs !== snapshot.pausedTimerRemainderMs ||
    !samePomodoroState(derived, snapshot)
  ) return [];

  return result.boundaries;
}

export function formatMmSs(totalSec: number): string {
  const isNegative = totalSec < 0;
  const sec = Math.abs(Math.floor(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const formatted = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return isNegative ? `-${formatted}` : formatted;
}

/**
 * Для “длительности” обычно лучше ceil, чтобы 61s не превращались в "1m" или "0m" неожиданно.
 * Если originalDurationSec у тебя всегда кратно 60 — можно оставить round.
 */
export function formatMinutes(totalSec: number): string {
  const m = Math.max(1, Math.ceil(Math.max(0, totalSec) / 60));
  return `${m}m`;
}

/**
 * Label for the “chip” in the list (like on the left screenshot):
 * - running/paused/expired: show remaining as MM:SS
 * - idle: show original duration as Xm
 */
export function getRowTimerLabel(task: Task): string {
  if (
      task.timerStatus === 'running' ||
      task.timerStatus === 'paused' ||
      task.timerStatus === 'expired'
  ) {
    return formatMmSs(task.remainingSec);
  }

  return formatMinutes(task.originalDurationSec);
}
