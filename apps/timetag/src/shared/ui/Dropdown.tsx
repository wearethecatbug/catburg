'use client';

import React, { useState, useRef, useEffect, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import { moveMenuItemFocus, resolvePlannerPortalHost, useMenuPlacement } from './useMenuPlacement';

// ============================================================================
// Dropdown
// ============================================================================

export interface DropdownProps {
  trigger: React.ReactNode;
  children: React.ReactNode;
  align?: 'left' | 'right';
  disabled?: boolean;
  className?: string;
  menuClassName?: string;
  closeOnSelect?: boolean; // Whether to close dropdown when item is clicked
  isOpen?: boolean; // Controlled state (optional)
  onClose?: () => void; // Callback when dropdown should close
  onOpen?: () => void; // Callback when dropdown should open
  focusFallback?: () => HTMLElement | null;
  triggerRef?: React.Ref<HTMLButtonElement>;
  triggerAriaLabel?: string;
  triggerDescribedBy?: string;
  /** Makes this popup match its trigger's rendered width. */
  matchTriggerWidth?: boolean;
  /** Optional accessible name for the default menu role. */
  menuAriaLabel?: string;
  /**
   * Gives a form-control popover dialog semantics instead of the default
   * menu semantics. Menu keyboard navigation remains untouched for callers
   * that do not opt in.
   */
  dialogLabel?: string;
}

export function Dropdown({
  trigger,
  children,
  align = 'left',
  disabled = false,
  className = '',
  menuClassName = '',
  closeOnSelect = true,
  isOpen: controlledIsOpen,
  onClose,
  onOpen,
  focusFallback,
  triggerRef: externalTriggerRef,
  triggerAriaLabel,
  triggerDescribedBy,
  matchTriggerWidth = false,
  menuAriaLabel,
  dialogLabel,
}: DropdownProps) {
  const [internalIsOpen, setInternalIsOpen] = useState(false);
  // Use controlled state if provided, otherwise use internal state
  const isOpen = controlledIsOpen !== undefined ? controlledIsOpen : internalIsOpen;
  
  const dropdownRef = useRef<HTMLDivElement>(null);
  const popupId = useId();
  const isDialog = dialogLabel !== undefined;
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const { triggerRef, menuRef, style } = useMenuPlacement(isOpen && portalRoot !== null, align, matchTriggerWidth);
  const setTriggerRef = (node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    if (typeof externalTriggerRef === 'function') externalTriggerRef(node);
    else if (externalTriggerRef) externalTriggerRef.current = node;
  };
  const focusFirstAction = () => {
    const trigger = triggerRef.current;
    requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!trigger?.isConnected || triggerRef.current !== trigger || document.activeElement !== trigger || !menu?.isConnected) return;
      const first = menu.querySelector<HTMLElement>(':is(button, input, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]):not(:disabled):not([aria-disabled="true"])');
      if (first?.isConnected) first.focus();
    });
  };

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
    } else {
      setInternalIsOpen(false);
    }
  }, [onClose]);

  const handleOpen = useCallback(() => {
    if (onOpen) {
      onOpen();
    } else {
      setInternalIsOpen(true);
    }
  }, [onOpen]);

  // Close on outside click (only while dropdown is open)
  useEffect(() => {
    if (!isOpen) return;

    function handleClickOutside(event: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node) &&
        !menuRef.current?.contains(event.target as Node)
      ) {
        handleClose();
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen, handleClose, menuRef]);

  useEffect(() => {
    setPortalRoot(resolvePlannerPortalHost(triggerRef.current));
  }, [triggerRef]);

  // Close on Escape
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleClose();
        triggerRef.current?.focus();
      }
    }
    if (isOpen) {
      document.addEventListener('keydown', handleEscape);
      return () => document.removeEventListener('keydown', handleEscape);
    }
  }, [isOpen, handleClose, triggerRef]);

  return (
    <div ref={dropdownRef} className={`relative ${className}`}>
      <button
        ref={setTriggerRef}
        type="button"
        onClick={() => !disabled && (isOpen ? handleClose() : handleOpen())}
        onKeyDown={(event) => {
          if (disabled || !['ArrowDown', 'Enter', ' '].includes(event.key)) return;
          if (isOpen && event.key !== 'ArrowDown') return;
          event.preventDefault();
          if (!isOpen) handleOpen();
          focusFirstAction();
        }}
        disabled={disabled}
        className="timetag-menu-trigger flex items-center"
        aria-expanded={isOpen}
        aria-haspopup={isDialog ? 'dialog' : 'menu'}
        aria-controls={isOpen ? popupId : undefined}
        aria-label={triggerAriaLabel}
        aria-describedby={triggerDescribedBy}
      >
        {trigger}
      </button>

      {isOpen && portalRoot && createPortal(
        <div
          ref={menuRef}
          id={popupId}
          style={style}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            handleClose();
            requestAnimationFrame(() => triggerRef.current?.focus());
          }}
          onKeyDownCapture={isDialog ? undefined : (event) => moveMenuItemFocus(event, menuRef.current)}
          className={`timetag-menu z-50 min-w-[180px] overflow-y-auto rounded-lg border border-gray-200 bg-white py-1 shadow-lg ${menuClassName}`}
          role={isDialog ? 'dialog' : 'menu'}
          aria-label={isDialog ? dialogLabel : menuAriaLabel}
        >
          {React.Children.map(children, (child) =>
            React.isValidElement(child)
              ? React.cloneElement(
                  child as React.ReactElement<{ onClick?: (event: React.MouseEvent) => void }>,
                  {
                    onClick: (event: React.MouseEvent) => {
                      const restoreKeyboardFocus = event.detail === 0;
                      const fallback = restoreKeyboardFocus ? focusFallback?.() : null;
                      (
                        child as React.ReactElement<{ onClick?: (event: React.MouseEvent) => void }>
                      ).props.onClick?.(event);
                      const explicitClose = event.target instanceof Element && Boolean(event.target.closest('[data-dropdown-close]'));
                      if (closeOnSelect || explicitClose) {
                        handleClose();
                        if (restoreKeyboardFocus) requestAnimationFrame(() => {
                          if (document.activeElement === document.body) {
                            (triggerRef.current?.isConnected ? triggerRef.current : fallback?.isConnected ? fallback : null)?.focus();
                          }
                        });
                      }
                    },
                  },
                )
              : child,
          )}
        </div>,
        portalRoot,
      )}
    </div>
  );
}

// ============================================================================
// DropdownItem
// ============================================================================

interface DropdownItemProps {
  children: React.ReactNode;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export function DropdownItem({
  children,
  onClick,
  danger = false,
  disabled = false,
}: DropdownItemProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`timetag-menu-item w-full text-left px-4 py-2 text-sm hover:bg-gray-100 disabled:opacity-50 disabled:cursor-not-allowed ${
        danger ? 'text-red-600 hover:bg-red-50' : 'text-gray-700'
      }`}
      role="menuitem"
    >
      {children}
    </button>
  );
}

// ============================================================================
// DropdownDivider
// ============================================================================

interface DropdownDividerProps {
  onClick?: () => void;
}

export function DropdownDivider({ onClick: _onClick }: DropdownDividerProps) {
  return <div className="border-t border-gray-200 my-1" />;
}

