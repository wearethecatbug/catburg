'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useMenuPlacement } from './useMenuPlacement';

export interface ThemedSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface ThemedSelectProps {
  ariaLabel: string;
  value: string;
  options: readonly ThemedSelectOption[];
  /** Optional compact visual label; assistive status still announces the option label. */
  selectedLabel?: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  /** Opt in only listboxes that need viewport-aware fixed placement. */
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
  onValueChange,
  disabled = false,
  className = '',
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
  const commitActive = () => {
    if (!active || active.disabled) return;
    onValueChange(active.value);
    close();
  };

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
      const visibleTop = listbox.scrollTop;
      const visibleBottom = visibleTop + listbox.clientHeight;

      if (optionTop < visibleTop) listbox.scrollTop = optionTop;
      else if (optionBottom > visibleBottom) listbox.scrollTop = optionBottom - listbox.clientHeight;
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
        <span>{selectedLabel ?? selected?.label}</span>
        <span className="timetag-value-select-chevron" aria-hidden="true">⌄</span>
      </button>
      <span className="timetag-value-select-status" aria-live="polite">{open ? `${ariaLabel}: ${active?.label ?? ''}` : `${ariaLabel}: ${selected?.label ?? ''}`}</span>
      {open && (
        <div
          ref={menuRef}
          id={listboxId}
          className="timetag-value-select-list"
          role="listbox"
          aria-label={ariaLabel}
          style={viewportPositioned ? { inset: 'auto', ...viewportStyle } : undefined}
        >
          {options.map((option, index) => (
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
                requestAnimationFrame(() => buttonRef.current?.focus());
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
