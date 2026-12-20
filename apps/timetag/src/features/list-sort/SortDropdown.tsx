'use client';

import React, { useRef, useState } from 'react';
import { CheckIcon, Dropdown, ChevronDownIcon, IconBase } from '@/shared';
import { Tooltip } from '@/shared/ui';
import { useTasks } from '@/store';
import type { SortField, SortDirection } from '@/domain/task.types';
import styles from './SortDropdown.module.css';
import { useTranslation } from 'react-i18next';

interface SortDropdownProps {
  isOrderEditing?: boolean;
  onOrderEditingChange?: (editing: boolean, restoreFocus?: boolean) => void;
  editDisabled?: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  compact?: boolean;
}

function SortGlyph() {
  return (
    <IconBase size="sm" aria-hidden>
      <path d="M4 7h10M4 12h7M4 17h4M18 4v16m-3-3 3 3 3-3" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
    </IconBase>
  );
}

export function SortDropdown({ isOrderEditing = false, onOrderEditingChange, editDisabled = false, triggerRef: externalTriggerRef, compact = false }: SortDropdownProps) {
  const { state, setSort } = useTasks();
  const { t } = useTranslation();
  const [sortOpen, setSortOpen] = useState(false);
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
      return;
    }
    onOrderEditingChange?.(false);
    const direction: SortDirection =
      state.sort.field === option.field
        ? state.sort.direction === 'asc' ? 'desc' : 'asc'
        : option.defaultDirection;
    setSort({ field: option.field, direction });
  };

  const handleEditOrder = () => {
    if (isOrderEditing) {
      onOrderEditingChange?.(false, true);
      return;
    }
    if (editDisabled) return;
    if (state.sort.field !== 'myOrder' || state.viewTarget) {
      setSort({ field: 'myOrder', direction: 'asc' });
    }
    onOrderEditingChange?.(true);
  };

  const currentOption = sortOptions.find((option) => option.field === state.sort.field) ?? sortOptions[0];
  const currentLabel = currentOption.labels[state.sort.direction];
  const dockLabel = compact ? t(`mobileDock.sort.${currentOption.field}.${state.sort.direction}`) : currentLabel;
  const triggerLabel = `${t('toolbar.sort')}: ${currentLabel}${compact && !currentLabel.includes(dockLabel) ? `, ${dockLabel}` : ''}`;

  return (
    <>
      <Dropdown
      trigger={
        <span className={`${styles.trigger} timetag-task-toolbar-control`} data-active={isOrderEditing || undefined}>
          <SortGlyph />
          <span className={styles.sortLabel}>{t('toolbar.sort')}</span>
          <span className={styles.currentLabel}>{dockLabel}</span>
          {!compact && <ChevronDownIcon size="xs" aria-hidden />}
        </span>
      }
      align="left"
      className={compact ? `${styles.dropdown} ${styles.compact}` : styles.dropdown}
      menuClassName={styles.menu}
      triggerRef={triggerRef}
      triggerAriaLabel={triggerLabel}
      triggerDescribedBy={compact || sortOpen ? undefined : 'timetag-sort-current'}
      isOpen={sortOpen}
      onOpen={() => setSortOpen(true)}
      onClose={() => setSortOpen(false)}
    >
      {sortOptions.map((option) => {
        const selected = state.sort.field === option.field;
        return (
          <button
            key={option.field}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            className="timetag-menu-item w-full"
            onClick={() => handleSort(option)}
          >
            <span className={`${styles.item}${selected ? ` ${styles.optionSelected}` : ''}`}>
              {option.labels[selected ? state.sort.direction : option.defaultDirection]}
              {selected && (
                <CheckIcon size="sm" aria-hidden />
              )}
            </span>
          </button>
        );
      })}
      <div className={styles.divider} role="separator" />
      <button
        type="button"
        role="menuitem"
        className={`timetag-menu-item w-full ${styles.editOrder}`}
        disabled={editDisabled && !isOrderEditing}
        aria-disabled={editDisabled && !isOrderEditing || undefined}
        onClick={handleEditOrder}
      >
        {isOrderEditing ? t('plannerText.finishEditingOrder') : t('plannerText.editOrder')}
      </button>
      </Dropdown>
      {!compact && (
        <Tooltip anchorRef={triggerRef} id="timetag-sort-current" placement="bottom" disabled={sortOpen}>
          {currentLabel}
        </Tooltip>
      )}
    </>
  );
}

