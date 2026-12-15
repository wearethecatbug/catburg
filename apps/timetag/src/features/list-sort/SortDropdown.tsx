'use client';

import React, { useRef } from 'react';
import { CheckIcon, Dropdown, DropdownItem, ChevronDownIcon, SortIcon } from '@/shared';
import { Tooltip } from '@/shared/ui';
import { useTasks } from '@/store';
import type { SortField, SortDirection } from '@/domain/task.types';
import styles from './SortDropdown.module.css';
import { useTranslation } from 'react-i18next';

interface SortDropdownProps {
  isOrderEditing?: boolean;
  onOrderEditingChange?: (editing: boolean) => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

export function SortDropdown({ isOrderEditing = false, onOrderEditingChange, triggerRef: externalTriggerRef }: SortDropdownProps) {
  const { state, setSort } = useTasks();
  const { t } = useTranslation();
  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? localTriggerRef;
  const sortOptions: { field: SortField; labels: Record<SortDirection, string>; defaultDirection: SortDirection }[] = [
    { field: 'myOrder', labels: { asc: t('plannerText.myOrder'), desc: t('plannerText.myOrder') }, defaultDirection: 'asc' },
    { field: 'createdAt', labels: { asc: t('plannerText.createdOldest'), desc: t('plannerText.createdNewest') }, defaultDirection: 'desc' },
    { field: 'updatedAt', labels: { asc: t('plannerText.updatedOldest'), desc: t('plannerText.updatedNewest') }, defaultDirection: 'desc' },
    { field: 'remainingSec', labels: { asc: t('plannerText.timeLeft'), desc: t('plannerText.timeLeftMost') }, defaultDirection: 'asc' },
    { field: 'title', labels: { asc: t('plannerText.titleAz'), desc: t('plannerText.titleZa') }, defaultDirection: 'asc' },
  ];

  const handleSort = (option: (typeof sortOptions)[number]) => {
    if (option.field === 'myOrder') {
      if (state.sort.field !== 'myOrder' || state.viewTarget) {
        setSort({ field: option.field, direction: state.sort.direction });
      }
      onOrderEditingChange?.(!isOrderEditing);
      return;
    }
    onOrderEditingChange?.(false);
    const direction: SortDirection =
      state.sort.field === option.field
        ? state.sort.direction === 'asc' ? 'desc' : 'asc'
        : option.defaultDirection;
    setSort({ field: option.field, direction });
  };

  const currentOption = sortOptions.find((option) => option.field === state.sort.field) ?? sortOptions[0];
  const currentLabel = currentOption.labels[state.sort.direction];

  return (
    <>
      <Dropdown
      trigger={
        <span className={`${styles.trigger} timetag-task-toolbar-control`} data-active={isOrderEditing || undefined}>
          <SortIcon size="sm" aria-hidden />
          <span className={styles.sortLabel}>{t('toolbar.sort')}</span>
          <span className={styles.currentLabel}>{currentLabel}</span>
          <ChevronDownIcon size="xs" aria-hidden />
        </span>
      }
      align="left"
      className={styles.dropdown}
      menuClassName={styles.menu}
      triggerRef={triggerRef}
      triggerAriaLabel={`${t('toolbar.sort')}: ${currentLabel}`}
      triggerDescribedBy="timetag-sort-current"
    >
      {sortOptions.map((option) => (
        <DropdownItem key={option.field} onClick={() => handleSort(option)}>
          <span className={styles.item}>
            {option.labels[state.sort.field === option.field ? state.sort.direction : option.defaultDirection]}
            {state.sort.field === option.field && (
              <>
                <CheckIcon size="sm" aria-hidden />
                <span className="sr-only">, {t('plannerText.selected')}</span>
              </>
            )}
          </span>
        </DropdownItem>
      ))}
      </Dropdown>
      <Tooltip anchorRef={triggerRef} id="timetag-sort-current" placement="bottom">
        {currentLabel}
      </Tooltip>
    </>
  );
}

