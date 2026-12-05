import React, { useRef, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { moveMenuItemFocus, useMenuPlacement } from '@/shared/ui/useMenuPlacement';

export interface DropdownOption {
    id: string;
    label: string;
    icon?: React.ReactNode;
}

interface DropdownProps {
    id: string;
    label: string;
    icon: React.ReactNode;
    buttonContent: React.ReactNode;
    options: DropdownOption[];
    selectedId: string;
    isOpen: boolean;
    onToggle: () => void;
    onSelect: (id: string) => void;
    onClose: () => void;
    title?: string;
    ariaLabel?: string;
}

export function Dropdown({
    id,
    label,
    icon,
    buttonContent,
    options,
    selectedId,
    isOpen,
    onToggle,
    onSelect,
    onClose,
    title,
    ariaLabel,
}: DropdownProps) {
    const wrapperRef = useRef<HTMLDivElement | null>(null);
    const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
    const { triggerRef: buttonRef, menuRef, style } = useMenuPlacement(isOpen && portalRoot !== null, 'right');
    const focusFirstAction = () => {
        requestAnimationFrame(() => {
            const first = menuRef.current?.querySelector<HTMLElement>(':is(button, input, [role="menuitem"]):not(:disabled):not([aria-disabled="true"])');
            if (first?.isConnected) first.focus();
        });
    };

    // Close dropdown on click outside
    useEffect(() => {
        function handleDocClick(e: MouseEvent) {
            const target = e.target as Node | null;
            if (isOpen && wrapperRef.current && !wrapperRef.current.contains(target) && !menuRef.current?.contains(target)) {
                onClose();
            }
        }
        if (isOpen) {
            document.addEventListener('click', handleDocClick);
        }
        return () => document.removeEventListener('click', handleDocClick);
    }, [isOpen, menuRef, onClose]);

    // Keyboard support
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && isOpen) {
                e.preventDefault();
                onClose();
                buttonRef.current?.focus();
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [isOpen, buttonRef, onClose]);

    useEffect(() => {
        setPortalRoot(buttonRef.current?.closest<HTMLElement>('.timetag-shell') ?? document.body);
    }, [buttonRef]);

    return (
        <div ref={wrapperRef} className="relative flex-shrink-0" data-dropdown={id}>
            <label className="sr-only" htmlFor={id}>
                {label}
            </label>
            <button
                id={id}
                ref={buttonRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={isOpen}
                onClick={onToggle}
                onKeyDown={(event) => {
                    if (event.key === 'Escape' && isOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        onClose();
                        return;
                    }
                    if (!['ArrowDown', 'Enter', ' '].includes(event.key)) return;
                    if (isOpen && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    if (!isOpen) onToggle();
                    focusFirstAction();
                }}
                className="timetag-menu-trigger inline-flex items-center gap-2 px-3 py-2 text-sm border border-gray-300 rounded-md bg-white text-gray-700 hover:bg-gray-50"
                title={title}
            >
                {icon}
                {buttonContent}
            </button>

            {isOpen && portalRoot && createPortal(
                <div
                    ref={menuRef}
                    role="menu"
                    aria-label={ariaLabel || label}
                    style={style}
                    onKeyDown={(event) => {
                        if (event.key !== 'Escape') return;
                        event.preventDefault();
                        event.stopPropagation();
                        onClose();
                        requestAnimationFrame(() => buttonRef.current?.focus());
                    }}
                    onKeyDownCapture={(event) => moveMenuItemFocus(event, menuRef.current)}
                    className="timetag-menu z-40 w-44 overflow-y-auto rounded-md border border-gray-200 bg-white shadow-md"
                >
                    <ul className="py-1" role="none">
                        {options.map((option) => (
                            <li key={option.id} role="none">
                                <button
                                    role="menuitem"
                                    type="button"
                                    onClick={(event) => {
                                        const restoreKeyboardFocus = event.detail === 0;
                                        onSelect(option.id);
                                        onClose();
                                        if (restoreKeyboardFocus) requestAnimationFrame(() => {
                                            if (document.activeElement === document.body && buttonRef.current?.isConnected) buttonRef.current.focus();
                                        });
                                    }}
                                    className={`timetag-menu-item w-full text-left px-3 py-2 text-sm hover:bg-gray-100 ${
                                        option.id === selectedId ? 'font-medium text-gray-900' : 'text-gray-700'
                                    }`}
                                >
                                    {option.icon ? (
                                        <span className="inline-flex items-center gap-2">
                                            {option.icon} {option.label}
                                        </span>
                                    ) : (
                                        option.label
                                    )}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>,
                portalRoot,
            )}
        </div>
    );
}

