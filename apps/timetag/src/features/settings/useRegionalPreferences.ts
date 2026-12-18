'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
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
  capturePlannerWriteIntent,
  onPlannerStorageChange,
  readPlannerValueStrict,
  reconcilePlannerWriteIntent,
  writePlannerValue,
} from '@/features/data/planner-storage';

export interface RegionalPreferences {
  weekStart: WeekStart;
  newTaskDefaultMode: NewTaskDefaultMode;
  /** False until the browser has read the active planner generation. */
  ready: boolean;
  /** The most recent selection could not be saved and was restored. */
  storageError: boolean;
  setWeekStart: (value: WeekStart) => void;
  setNewTaskDefaultMode: (value: NewTaskDefaultMode) => void;
}

type DurableRegionalPreferences = Pick<RegionalPreferences, 'weekStart' | 'newTaskDefaultMode'>;

function readDurableRegionalPreferences(): DurableRegionalPreferences | null {
  try {
    return {
      weekStart: readWeekStart(readPlannerValueStrict(WEEK_START_STORAGE_KEY)),
      newTaskDefaultMode: readNewTaskDefaultMode(readPlannerValueStrict(NEW_TASK_DEFAULT_MODE_STORAGE_KEY)),
    };
  } catch {
    return null;
  }
}

/**
 * Small generation-aware settings owner shared by calendar and composer
 * consumers. Server and first client render deliberately use stable defaults.
 */
export function useRegionalPreferences(): RegionalPreferences {
  const [weekStart, setWeekStartState] = useState<WeekStart>(DEFAULT_WEEK_START);
  const [newTaskDefaultMode, setNewTaskDefaultModeState] = useState<NewTaskDefaultMode>(DEFAULT_NEW_TASK_DEFAULT_MODE);
  const [ready, setReady] = useState(false);
  const [storageErrors, setStorageErrors] = useState({ weekStart: false, newTaskDefaultMode: false });
  const latestUpdateRef = useRef({ weekStart: 0, newTaskDefaultMode: 0 });

  useEffect(() => {
    const restore = () => {
      const durable = readDurableRegionalPreferences();
      if (!durable) return false;
      setWeekStartState(durable.weekStart);
      setNewTaskDefaultModeState(durable.newTaskDefaultMode);
      setReady(true);
      return true;
    };
    restore();
    return onPlannerStorageChange((change) => {
      const replacesAllPreferences = change.keys.length === 0;
      const changedWeekStart = change.keys.includes(WEEK_START_STORAGE_KEY);
      const changedNewTaskDefaultMode = change.keys.includes(NEW_TASK_DEFAULT_MODE_STORAGE_KEY);
      if (replacesAllPreferences || changedWeekStart || changedNewTaskDefaultMode) {
        if (!restore()) return;
        if (replacesAllPreferences) {
          setStorageErrors({ weekStart: false, newTaskDefaultMode: false });
        } else {
          setStorageErrors((current) => ({
            weekStart: changedWeekStart ? false : current.weekStart,
            newTaskDefaultMode: changedNewTaskDefaultMode ? false : current.newTaskDefaultMode,
          }));
        }
      }
    });
  }, []);

  const setWeekStart = useCallback((next: WeekStart) => {
    const update = ++latestUpdateRef.current.weekStart;
    const write = writePlannerValue(WEEK_START_STORAGE_KEY, next);
    const intent = capturePlannerWriteIntent(WEEK_START_STORAGE_KEY);
    void write.catch(() => {
      if (latestUpdateRef.current.weekStart !== update) return;
      try {
        const durableValue = readPlannerValueStrict(WEEK_START_STORAGE_KEY);
        setWeekStartState(readWeekStart(durableValue));
        if (intent && reconcilePlannerWriteIntent(WEEK_START_STORAGE_KEY, intent, durableValue)) {
          setStorageErrors((current) => ({ ...current, weekStart: true }));
        }
      } catch {
        // Keep the last confirmed view and the export guard when storage cannot be read.
        setStorageErrors((current) => ({ ...current, weekStart: true }));
      }
    });
  }, []);
  const setNewTaskDefaultMode = useCallback((next: NewTaskDefaultMode) => {
    const update = ++latestUpdateRef.current.newTaskDefaultMode;
    const write = writePlannerValue(NEW_TASK_DEFAULT_MODE_STORAGE_KEY, next);
    const intent = capturePlannerWriteIntent(NEW_TASK_DEFAULT_MODE_STORAGE_KEY);
    void write.catch(() => {
      if (latestUpdateRef.current.newTaskDefaultMode !== update) return;
      try {
        const durableValue = readPlannerValueStrict(NEW_TASK_DEFAULT_MODE_STORAGE_KEY);
        setNewTaskDefaultModeState(readNewTaskDefaultMode(durableValue));
        if (intent && reconcilePlannerWriteIntent(NEW_TASK_DEFAULT_MODE_STORAGE_KEY, intent, durableValue)) {
          setStorageErrors((current) => ({ ...current, newTaskDefaultMode: true }));
        }
      } catch {
        // Keep the last confirmed view and the export guard when storage cannot be read.
        setStorageErrors((current) => ({ ...current, newTaskDefaultMode: true }));
      }
    });
  }, []);

  return {
    weekStart,
    newTaskDefaultMode,
    ready,
    storageError: storageErrors.weekStart || storageErrors.newTaskDefaultMode,
    setWeekStart,
    setNewTaskDefaultMode,
  };
}
