'use client';

import React, { forwardRef } from 'react';
import { useTasks } from '@/store';
import { CloseIcon, IconBase } from '@/shared/icons';
import { useTranslation } from 'react-i18next';
import styles from './SearchInput.module.css';

function SearchGlyph() {
  return (
    <IconBase size="sm" aria-hidden>
      <circle cx="11" cy="11" r="8" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} />
      <path d="m21 21-4.3-4.3" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} />
    </IconBase>
  );
}

export const SearchInput = forwardRef<HTMLInputElement>(
  function SearchInput(_props, ref) {
    const { state, setSearch } = useTasks();
    const { t } = useTranslation();

    return (
      <div className={`${styles.search} timetag-task-search`}>
        <SearchGlyph />
        <input
          ref={ref}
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
            onClick={() => setSearch('')}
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

