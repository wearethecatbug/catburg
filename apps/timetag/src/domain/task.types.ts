// ============================================================================
// Task Status
// ============================================================================
export type TaskStatus = 'active' | 'done' | 'archived';

// ============================================================================
// Timer Status (state machine states)
// ============================================================================
export type TimerStatus = 'running' | 'paused' | 'idle' | 'expired';

// ============================================================================
// Timer Mode
// ============================================================================
export type TimerMode = 'duration' | 'pomodoro' | 'deadline';

// ============================================================================
// Urgency Level (derived from remaining time)
// ============================================================================
export type UrgencyLevel = 'normal' | 'warn' | 'danger' | 'overdue';

// ============================================================================
// Workspace
// ============================================================================
export type DefaultWorkspaceType = 'work' | 'home';
// Keep predefined tabs while allowing user-created workspace ids.
export type WorkspaceType = 'all' | DefaultWorkspaceType | (string & {});

// ============================================================================
// Timer Controls
// ============================================================================
export interface TimerControls {
  autoStart: boolean;
  autoPlay: boolean;
  autoReset: boolean;
  allowOverdue: boolean;
}

// ============================================================================
// Pomodoro Config
// ============================================================================
export interface PomodoroConfig {
  cycles: number;
  workDurationMin: number;
  shortBreakMin: number;
  longBreakMin: number;
  currentCycle?: number;
  isBreak?: boolean;
  autoStart?: boolean;
  autoPlay?: boolean;
  /** Starts the break immediately after a completed focus interval. */
  autoStartBreakAfterFocus?: boolean;
  /** Starts the next focus interval immediately after a completed break. */
  autoStartFocusAfterBreak?: boolean;
}

// ============================================================================
// Reminder
// ============================================================================
/** Compatibility projection of a canonical reminder record onto its Task. */
export interface Reminder {
  id: string;
  enabled: boolean;
}

// ============================================================================
// Task Entity
// ============================================================================
export interface Task {
  id: string;
  title: string;
  workspace: WorkspaceType;
  status: TaskStatus;
  timerMode: TimerMode;
  /** Target time as ISO string (for deadline mode) */
  targetAt?: string;
  /** Optional calendar due time, independent from timer state. */
  dueAt?: string;
  /** Remaining seconds (for duration mode) */
  remainingSec: number;
  /** Original duration in seconds (for reset) */
  originalDurationSec: number;
  /** Last wall-clock point accounted for while a duration timer is running. */
  lastTimerUpdateAt?: string;
  /** Fractional active time retained while a non-deadline timer is paused. */
  pausedTimerRemainderMs?: number;
  timerStatus: TimerStatus;
  timerControls?: TimerControls;
  pomodoro?: PomodoroConfig;
  reminders: Reminder[];
  /** User-selected membership of the local pinned task panel. */
  pinned?: boolean;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Task Creation Input
// ============================================================================
export interface CreateTaskInput {
  title: string;
  workspace?: WorkspaceType;
  timerMode?: TimerMode;
  targetAt?: string;
  dueAt?: string;
  durationSec?: number;
  timerControls?: TimerControls;
  pomodoro?: PomodoroConfig;
  reminders?: Reminder[];
}

// ============================================================================
// Filter State
// ============================================================================
export type TaskStatusFilter = TaskStatus | 'all';

export interface FilterState {
  status: TaskStatusFilter;
  urgency: {
    normal: boolean;
    warn: boolean;
    danger: boolean;
    overdue: boolean;
  };
  approachingRed: {
    enabled: boolean;
    // User-configurable in app settings (not limited to preset chips).
    windowMinutes: number;
  };
  mode: {
    duration: boolean;
    pomodoro: boolean;
    deadline: boolean;
  };
  hasReminders?: 'any' | 'yes' | 'no';
  /** Restricts results to actively running timers without changing timer state. */
  runningOnly?: boolean;
  /** Matches a valid effective date: Deadline targetAt, otherwise dueAt. */
  hasDueDate?: boolean;
  /** Query-only remaining-time range. */
  timeBand?: TaskTimeBand;
}

export type TaskTimeBand =
  | 'any'
  | 'within15Minutes'
  | 'withinHour'
  | 'expired'
  | 'critical'
  | 'approachingCritical';

// ============================================================================
// Sort Options
// ============================================================================
export type SortField = 'myOrder' | 'createdAt' | 'updatedAt' | 'remainingSec' | 'title';
export type SortDirection = 'asc' | 'desc';

export interface SortState {
  field: SortField;
  direction: SortDirection;
}
