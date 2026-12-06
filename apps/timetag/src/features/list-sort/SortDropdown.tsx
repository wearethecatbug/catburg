'use client';

import React from 'react';
import { CheckIcon, Dropdown, DropdownItem, ChevronDownIcon } from '@/shared';
import { useTasks } from '@/store';
import type { SortField, SortDirection } from '@/domain/task.types';
import styles from './SortDropdown.module.css';

const SORT_OPTIONS: { field: SortField; labels: Record<SortDirection, string>; defaultDirection: SortDirection }[] = [
  { field: 'myOrder', labels: { asc: 'My order', desc: 'My order' }, defaultDirection: 'asc' },
  { field: 'createdAt', labels: { asc: 'Created: oldest', desc: 'Created: newest' }, defaultDirection: 'desc' },
  { field: 'updatedAt', labels: { asc: 'Updated: oldest', desc: 'Updated: newest' }, defaultDirection: 'desc' },
  { field: 'remainingSec', labels: { asc: 'Time left', desc: 'Time left: most' }, defaultDirection: 'asc' },
  { field: 'title', labels: { asc: 'Title A–Z', desc: 'Title Z–A' }, defaultDirection: 'asc' },
];

export function SortDropdown() {
  const { state, setSort } = useTasks();

  const handleSort = (option: (typeof SORT_OPTIONS)[number]) => {
    if (option.field === 'myOrder') {
      setSort({ field: option.field, direction: state.sort.direction });
      return;
    }
    const direction: SortDirection =
      state.sort.field === option.field
        ? state.sort.direction === 'asc' ? 'desc' : 'asc'
        : option.defaultDirection;
    setSort({ field: option.field, direction });
  };

  const currentOption = SORT_OPTIONS.find((option) => option.field === state.sort.field) ?? SORT_OPTIONS[0];
  const currentLabel = currentOption.labels[state.sort.direction];

  return (
    <Dropdown
      trigger={
        <span className={`${styles.trigger} timetag-task-toolbar-control`}>
          {currentLabel}
          <ChevronDownIcon size="xs" aria-hidden />
        </span>
      }
      align="left"
      className={styles.dropdown}
      menuClassName={styles.menu}
    >
      {SORT_OPTIONS.map((option) => (
        <DropdownItem key={option.field} onClick={() => handleSort(option)}>
          <span className={styles.item}>
            {option.labels[state.sort.field === option.field ? state.sort.direction : option.defaultDirection]}
            {state.sort.field === option.field && (
              <>
                <CheckIcon size="sm" aria-hidden />
                <span className="sr-only">, selected</span>
              </>
            )}
          </span>
        </DropdownItem>
      ))}
    </Dropdown>
  );
}

