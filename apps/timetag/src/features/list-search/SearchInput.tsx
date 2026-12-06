'use client';

import React, { forwardRef } from 'react';
import { useTasks } from '@/store';
import { SearchIcon, CloseIcon } from '@/shared/icons';

export const SearchInput = forwardRef<HTMLInputElement>(
  function SearchInput(_props, ref) {
    const { state, setSearch } = useTasks();

    return (
      <div className="timetag-task-search">
        <SearchIcon size="sm" aria-hidden />
        <input
          ref={ref}
          type="text"
          value={state.searchQuery}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search tasks"
          className="timetag-task-search-input"
          aria-label="Search tasks"
          aria-keyshortcuts="Control+K Meta+K"
        />
        {state.searchQuery && (
          <button
            type="button"
            onClick={() => setSearch('')}
            className="timetag-task-search-clear"
            aria-label="Clear search"
          >
            <CloseIcon size="sm" />
          </button>
        )}
      </div>
    );
  },
);

