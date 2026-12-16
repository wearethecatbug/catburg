'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { CheckIcon, ChevronDownIcon } from '@/shared/icons';
import { useMenuPlacement } from './useMenuPlacement';

export interface ThemedSelectOption {
  value: string;
  label: string;
  /** Consecutive options with the same group are exposed as one semantic group. */
  group?: string;
  disabled?: boolean;
}

export interface ThemedSelectProps {
  ariaLabel: string;
  value: string;
  options: readonly ThemedSelectOption[];
  /** Optional compact visual label; assistive status still announces the option label. */
  selectedLabel?: string;
  /** Optional icon displayed before the selected value. */
  leadingIcon?: ReactNode;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  menuClassName?: string;
  /** Filter-only option presentation; default callers retain their existing text UI. */
  showSelectedCheck?: boolean;
  useSvgChevron?: boolean;
  /** Existing opt-in fixed placement for legacy consumers. */
  viewportPositioned?: boolean;
}

/**
 * Theme-owned single-value combobox. Arrow navigation previews an option while
 * the trigger retains focus. Enter or Space commits it, Escape cancels it.
 */
export function ThemedSelect({
  ariaLabel,
  value,
  options,
  selectedLabel,
  leadingIcon,
  onValueChange,
  disabled = false,
  className = '',
  menuClassName = '',
  showSelectedCheck = false,
  useSvgChevron = false,
  viewportPositioned = false,
}: ThemedSelectProps) {
  const [open, setOpen] = useState(false);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const [activeIndex, setActiveIndex] = useState(selectedIndex);
  const rootRef = useRef<HTMLDivElement>(null);
  const { triggerRef: buttonRef, menuRef, style: viewportStyle } = useMenuPlacement(open && viewportPositioned);
  const listboxId = useId();
  const optionIdPrefix = useId();
  const selected = options[selectedIndex];
  const active = options[activeIndex] ?? selected;

  const moveActive = (fromIndex: number, direction: 1 | -1) => {
    for (let offset = 1; offset <= options.length; offset += 1) {
      const nextIndex = (fromIndex + direction * offset + options.length) % options.length;
      if (!options[nextIndex]?.disabled) {
        setActiveIndex(nextIndex);
        return;
      }
    }
  };

  const openAtSelection = () => {
    setActiveIndex(selectedIndex);
    setOpen(true);
  };

  const close = () => setOpen(false);
  const restoreTriggerFocus = () => requestAnimationFrame(() => buttonRef.current?.focus({ preventScroll: viewportPositioned }));
  const commitActive = () => {
    if (!active || active.disabled) return;
    onValueChange(active.value);
    close();
  };

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [menuRef, open]);

  useEffect(() => {
    if (!open || !viewportPositioned) return;
    const frame = requestAnimationFrame(() => {
      const listbox = menuRef.current;
      const activeOption = listbox?.querySelector<HTMLElement>('[data-active="true"]');
      if (!listbox || !activeOption) return;
      const optionTop = activeOption.offsetTop;
      const optionBottom = optionTop + activeOption.offsetHeight;
      if (optionTop < listbox.scrollTop) listbox.scrollTop = optionTop;
      else if (optionBottom > listbox.scrollTop + listbox.clientHeight) {
        listbox.scrollTop = optionBottom - listbox.clientHeight;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [activeIndex, menuRef, open, viewportPositioned, viewportStyle.maxHeight]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab' && open) {
      close();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const fromIndex = open ? activeIndex : selectedIndex;
      if (!open) setOpen(true);
      moveActive(fromIndex, event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (!open) openAtSelection();
      const firstEnabled = options.findIndex((option) => !option.disabled);
      const lastEnabled = options.length - 1 - [...options].reverse().findIndex((option) => !option.disabled);
      setActiveIndex(event.key === 'Home' ? Math.max(0, firstEnabled) : Math.max(0, lastEnabled));
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (open) commitActive();
      else openAtSelection();
    }
  };

  const renderOption = (option: ThemedSelectOption, index: number) => (
    <button
      key={option.value}
      id={`${optionIdPrefix}-${option.value}`}
      type="button"
      role="option"
      aria-selected={option.value === value}
      disabled={option.disabled}
      className="timetag-value-select-option"
      data-active={index === activeIndex || undefined}
      onPointerMove={() => !option.disabled && setActiveIndex(index)}
      onClick={() => {
        if (option.disabled) return;
        onValueChange(option.value);
        close();
        restoreTriggerFocus();
      }}
    >
      <span>{option.label}</span>
      {showSelectedCheck && option.value === value && <CheckIcon className="timetag-value-select-check" size="sm" aria-hidden />}
    </button>
  );

  const groupedOptions = options.reduce<Array<{ label?: string; options: Array<{ option: ThemedSelectOption; index: number }> }>>((groups, option, index) => {
    const previous = groups.at(-1);
    if (previous && previous.label === option.group) previous.options.push({ option, index });
    else groups.push({ label: option.group, options: [{ option, index }] });
    return groups;
  }, []);

  const listbox = (
    <div
      ref={viewportPositioned ? menuRef : undefined}
      id={listboxId}
      className={`timetag-value-select-list ${menuClassName}`}
      role="listbox"
      aria-label={ariaLabel}
      style={viewportPositioned ? { inset: 'auto', ...viewportStyle } : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
        restoreTriggerFocus();
      }}
    >
      {groupedOptions.map((group) => group.label ? (
        <div key={`${group.label}-${group.options[0]?.option.value}`} className="timetag-value-select-group" role="group" aria-label={group.label}>
          <span className="timetag-value-select-group-label" aria-hidden="true">{group.label}</span>
          {group.options.map(({ option, index }) => renderOption(option, index))}
        </div>
      ) : group.options.map(({ option, index }) => renderOption(option, index)))}
    </div>
  );

  return (
    <div ref={rootRef} className={`timetag-value-select ${className}`}>
      <button
        ref={buttonRef}
        type="button"
        className="timetag-value-select-trigger"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && active ? `${optionIdPrefix}-${active.value}` : undefined}
        disabled={disabled}
        onClick={() => (open ? close() : openAtSelection())}
        onKeyDown={handleKeyDown}
      >
        {leadingIcon ? <span className="timetag-value-select-value">{leadingIcon}<span>{selectedLabel ?? selected?.label}</span></span> : <span>{selectedLabel ?? selected?.label}</span>}
        {useSvgChevron ? <ChevronDownIcon className="timetag-value-select-chevron" size="sm" aria-hidden /> : <span className="timetag-value-select-chevron" aria-hidden="true">⌄</span>}
      </button>
      <span className="timetag-value-select-status" aria-live="polite">{open ? `${ariaLabel}: ${active?.label ?? ''}` : `${ariaLabel}: ${selected?.label ?? ''}`}</span>
      {open && listbox}
    </div>
  );
}
