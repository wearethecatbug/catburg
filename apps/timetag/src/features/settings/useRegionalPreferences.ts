'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_NEW_TASK_DEFAULT_MODE,
  DEFAULT_WEEK_START,
  NEW_TASK_DEFAULT_MODE_STORAGE_KEY,
  readNewTaskDefaultMode,
  readWeekStart,
  WEEK_START_STORAGE_KEY,
  type NewTaskDefaultMode,
  type WeekStart,
} from '@/features/data/backup-preferences';
import {
  onPlannerStorageChange,
  readPlannerValue,
  writePlannerValue,
} from '@/features/data/planner-storage';

export interface RegionalPreferences {
  weekStart: WeekStart;
  newTaskDefaultMode: NewTaskDefaultMode;
  /** False until the browser has read the active planner generation. */
  ready: boolean;
  /** The visible selection may be temporary if its durable write failed. */
  storageError: boolean;
  setWeekStart: (value: WeekStart) => void;
  setNewTaskDefaultMode: (value: NewTaskDefaultMode) => void;
}

/**
 * Small generation-aware settings owner shared by calendar and composer
 * consumers. Server and first client render deliberately use stable defaults.
 */
export function useRegionalPreferences(): RegionalPreferences {
  const [weekStart, setWeekStartState] = useState<WeekStart>(DEFAULT_WEEK_START);
  const [newTaskDefaultMode, setNewTaskDefaultModeState] = useState<NewTaskDefaultMode>(DEFAULT_NEW_TASK_DEFAULT_MODE);
  const [ready, setReady] = useState(false);
  const [storageError, setStorageError] = useState(false);

  useEffect(() => {
    const restore = () => {
      setWeekStartState(readWeekStart(readPlannerValue(WEEK_START_STORAGE_KEY)));
      setNewTaskDefaultModeState(readNewTaskDefaultMode(readPlannerValue(NEW_TASK_DEFAULT_MODE_STORAGE_KEY)));
      setReady(true);
    };
    restore();
    return onPlannerStorageChange((change) => {
      if (change.keys.length === 0 ||
        change.keys.includes(WEEK_START_STORAGE_KEY) ||
        change.keys.includes(NEW_TASK_DEFAULT_MODE_STORAGE_KEY)) {
        restore();
        setStorageError(false);
      }
    });
  }, []);

  const setWeekStart = useCallback((next: WeekStart) => {
    setWeekStartState(next);
    setStorageError(false);
    void writePlannerValue(WEEK_START_STORAGE_KEY, next).catch(() => setStorageError(true));
  }, []);
  const setNewTaskDefaultMode = useCallback((next: NewTaskDefaultMode) => {
    setNewTaskDefaultModeState(next);
    setStorageError(false);
    void writePlannerValue(NEW_TASK_DEFAULT_MODE_STORAGE_KEY, next).catch(() => setStorageError(true));
  }, []);

  return { weekStart, newTaskDefaultMode, ready, storageError, setWeekStart, setNewTaskDefaultMode };
}
