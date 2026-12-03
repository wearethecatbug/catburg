'use client';

import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

type MenuStyle = Pick<CSSProperties, 'left' | 'maxHeight' | 'maxWidth' | 'position' | 'top' | 'visibility' | 'width'>;

export function useMenuPlacement(isOpen: boolean, align: 'left' | 'right' = 'left') {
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
      const naturalHeight = menu.scrollHeight;
      const naturalWidth = menu.scrollWidth;
      const below = window.innerHeight - triggerRect.bottom - 8;
      const above = triggerRect.top - 8;
      const openDownward = naturalHeight <= below || below >= above;
      const availableHeight = Math.max(0, openDownward ? below : above);
      const unclampedLeft = align === 'right'
        ? triggerRect.right - naturalWidth
        : triggerRect.left;
      const left = Math.max(8, Math.min(unclampedLeft, window.innerWidth - naturalWidth - 8));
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
        width: 'max-content',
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
  }, [align, isOpen]);

  return useMemo(() => ({ menuRef, style, triggerRef }), [style]);
}
