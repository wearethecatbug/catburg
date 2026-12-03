'use client';

import React from 'react';
import { Dropdown, DropdownItem, DropdownDivider, MenuIcon } from '@/shared';
import { useTasks } from '@/store';

interface BulkDropdownProps {
  onDeleteSelected: () => void;
  onMarkDone: () => void;
  onArchive: () => void;
}

export function BulkDropdown({ onDeleteSelected, onMarkDone, onArchive }: BulkDropdownProps) {
  const {
    hasSelection,
    state,
    selectAll,
    clearSelection,
    pauseSelected,
    playSelected,
    resetSelected,
  } = useTasks();
  const selectedCount = state.selectedIds.size;

  return (
    <Dropdown
      trigger={
        <span
          className={`flex items-center gap-1 px-3 py-1.5 text-sm border rounded-lg text-gray-700 bg-white border-gray-300 hover:bg-gray-50 ${
            hasSelection ? 'font-medium' : ''
          }`}
        >
          <MenuIcon size="sm" />
          <span>
            Bulk · {selectedCount}
            <span className="hidden sm:inline"> selected</span>
            <span className="sr-only sm:hidden"> selected</span>
          </span>
        </span>
      }
      align="right"
    >
      <DropdownItem onClick={selectAll}>Select visible</DropdownItem>
      {hasSelection && <DropdownItem onClick={clearSelection}>Clear selection</DropdownItem>}

      {hasSelection && <DropdownDivider />}

      {hasSelection && <DropdownItem onClick={pauseSelected}>Pause selected</DropdownItem>}
      {hasSelection && <DropdownItem onClick={playSelected}>Play selected</DropdownItem>}
      {hasSelection && <DropdownItem onClick={resetSelected}>Reset selected</DropdownItem>}

      {hasSelection && <DropdownDivider />}

      {hasSelection && <DropdownItem onClick={onMarkDone}>Mark done</DropdownItem>}
      {hasSelection && <DropdownItem onClick={onArchive}>Archive</DropdownItem>}

      {hasSelection && <DropdownDivider />}

      {hasSelection && <DropdownItem onClick={onDeleteSelected} danger>Delete selected</DropdownItem>}
    </Dropdown>
  );
}

