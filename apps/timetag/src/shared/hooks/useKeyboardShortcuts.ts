'use client';

import { useEffect, useCallback, useRef } from 'react';

interface KeyboardShortcuts {
  enabled?: boolean;
  onAddFocus?: () => void;
  onSearchFocus?: () => void;
  onSearchClear?: () => void;
  onEscape?: () => void;
}

/**
 * Keyboard shortcuts:
 * - Ctrl+K / Cmd+K: Focus search
 * - Ctrl+N / Cmd+N: Focus add input
 * - Esc: Clear search / close modals
 */
export function useKeyboardShortcuts({
  enabled = true,
  onAddFocus,
  onSearchFocus,
  onSearchClear,
  onEscape,
}: KeyboardShortcuts) {
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!enabled || event.defaultPrevented) return;

      if ((event.ctrlKey || event.metaKey) && event.key === 'k') {
        event.preventDefault();
        onSearchFocus?.();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape?.();
        onSearchClear?.();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'n') {
        event.preventDefault();
        onAddFocus?.();
        return;
      }
    },
    [enabled, onAddFocus, onSearchFocus, onSearchClear, onEscape],
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);
}

/**
 * Hook to get a ref that can be focused programmatically
 */
export function useFocusRef<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const focus = useCallback(() => ref.current?.focus(), []);
  return { ref, focus };
}

