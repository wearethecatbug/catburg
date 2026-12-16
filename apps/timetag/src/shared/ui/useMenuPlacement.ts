'use client';

import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';

type MenuStyle = Pick<CSSProperties, 'left' | 'maxHeight' | 'maxWidth' | 'position' | 'top' | 'visibility' | 'width'>;

/** Keep planner popups inside the subtree that Settings makes inert. */
export function resolvePlannerPortalHost(trigger: HTMLElement | null): HTMLElement {
  return trigger?.closest<HTMLElement>('.timetag-content')
    ?? trigger?.closest<HTMLElement>('.timetag-shell')
    ?? document.body;
}

export function moveMenuItemFocus(event: KeyboardEvent, menu: HTMLElement | null): boolean {
  const menuItemSelector = ':is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"])';
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !(event.target instanceof HTMLElement) || !event.target.closest(menuItemSelector)) return false;
  const items = Array.from(menu?.querySelectorAll<HTMLElement>(`${menuItemSelector}:not(:disabled):not([aria-disabled="true"])`) ?? []);
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (!items.length || index < 0) return false;
  event.preventDefault();
  let next = index;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = items.length - 1;
  else next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next].focus();
  return true;
}

export function useMenuPlacement(
  isOpen: boolean,
  align: 'left' | 'right' = 'left',
  matchTriggerWidth = false,
) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<MenuStyle>({
    position: 'fixed',
    left: -9999,
    top: -9999,
    visibility: 'hidden',
    width: 'max-content',
  });

  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current || !menuRef.current) return;

    const updatePlacement = () => {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;

      const triggerRect = trigger.getBoundingClientRect();
      const computedStyle = window.getComputedStyle(menu);
      const verticalBorder = Number.parseFloat(computedStyle.borderTopWidth) + Number.parseFloat(computedStyle.borderBottomWidth);
      // scrollHeight excludes borders. Placement must compare the complete
      // border-box popup with the available viewport space.
      const naturalHeight = menu.scrollHeight + verticalBorder;
      const menuWidth = matchTriggerWidth ? triggerRect.width : menu.scrollWidth;
      const below = window.innerHeight - triggerRect.bottom - 8;
      // Reserve both the viewport edge and the trigger-to-menu gap above.
      const above = Math.max(0, triggerRect.top - 16);
      const topEdgeFallback = above < 48 && below > above;
      // A complete menu opens down; every other ordinary case opens above.
      // At the narrow top edge, retain the larger reachable downward area.
      const openDownward = naturalHeight <= below || topEdgeFallback;
      const availableHeight = Math.max(0, openDownward ? below : above);
      const unclampedLeft = align === 'right'
        ? triggerRect.right - menuWidth
        : triggerRect.left;
      const left = Math.max(8, Math.min(unclampedLeft, window.innerWidth - menuWidth - 8));
      const top = openDownward
        ? triggerRect.bottom + 8
        : Math.max(8, triggerRect.top - Math.min(naturalHeight, availableHeight) - 8);

      setStyle({
        position: 'fixed',
        left,
        top,
        maxHeight: Math.max(0, availableHeight),
        maxWidth: 'calc(100vw - 16px)',
        visibility: 'visible',
        width: matchTriggerWidth ? triggerRect.width : 'max-content',
      });
    };

    updatePlacement();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updatePlacement);
    observer?.observe(menuRef.current);
    window.addEventListener('resize', updatePlacement);
    window.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      window.removeEventListener('scroll', updatePlacement, true);
      observer?.disconnect();
    };
  }, [align, isOpen, matchTriggerWidth]);

  return useMemo(() => ({ menuRef, style, triggerRef }), [style]);
}
