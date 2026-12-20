'use client';

import React, { forwardRef, useImperativeHandle, useRef } from 'react';
import { useTasks } from '@/store';
import { CloseIcon, IconBase } from '@/shared/icons';
import { useTranslation } from 'react-i18next';
import styles from './SearchInput.module.css';

export function SearchGlyph() {
  return (
    <IconBase size="sm" aria-hidden>
      <circle cx="11" cy="11" r="8" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} />
      <path d="m21 21-4.3-4.3" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} />
    </IconBase>
  );
}

type SearchInputProps = { onEscape?: () => void };

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  function SearchInput({ onEscape }, ref) {
    const { state, setSearch } = useTasks();
    const { t } = useTranslation();
    const inputRef = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => inputRef.current!, []);

    const clear = () => {
      setSearch('');
      if (onEscape) inputRef.current?.focus({ preventScroll: true });
    };

    return (
      <div className={`${styles.search} timetag-task-search`} onKeyDown={(event) => {
        if (event.key !== 'Escape' || !onEscape) return;
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (state.searchQuery) clear();
        else onEscape();
      }}>
        <SearchGlyph />
        <input
          ref={inputRef}
          type="text"
          value={state.searchQuery}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('plannerText.searchTasks')}
          className="timetag-task-search-input"
          aria-label={t('plannerText.searchTasks')}
          aria-keyshortcuts="Control+K Meta+K"
        />
        {state.searchQuery && (
          <button
            type="button"
            onClick={clear}
            className="timetag-task-search-clear"
            aria-label={t('plannerText.clearSearch')}
          >
            <CloseIcon size="sm" />
          </button>
        )}
      </div>
    );
  },
);

