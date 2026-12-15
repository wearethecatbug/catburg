'use client';

import { createPortal } from 'react-dom';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import styles from './Tooltip.module.css';

export type TooltipPlacement = 'top' | 'right' | 'bottom' | 'left';

type TooltipAnchorProps = {
  /** The control remains responsible for its own stable aria-describedby reference. */
  anchorRef: RefObject<HTMLElement | null>;
  anchor?: never;
} | {
  anchorRef?: never;
  /** Track the current element when the owning control remounts. */
  anchor: HTMLElement | null;
};

type TooltipProps = TooltipAnchorProps & {
  id: string;
  children: ReactNode;
  placement?: TooltipPlacement;
  hoverDelayMs?: number;
  /** Suppress a description while its anchor owns an open popover or dialog. */
  disabled?: boolean;
};

type TooltipStyle = Pick<CSSProperties, 'left' | 'position' | 'top' | 'visibility'>;

const GAP = 8;
const GUTTER = 8;

const oppositePlacement: Record<TooltipPlacement, TooltipPlacement> = {
  top: 'bottom',
  right: 'left',
  bottom: 'top',
  left: 'right',
};

function canUseFinePointer() {
  return window.matchMedia('(hover: hover)').matches;
}

function isAnchorVisible(anchor: HTMLElement, rect = anchor.getBoundingClientRect()) {
  return anchor.isConnected
    && anchor.getClientRects().length > 0
    && rect.bottom > 0
    && rect.right > 0
    && rect.top < window.innerHeight
    && rect.left < window.innerWidth;
}

function hasSameRect(previous: DOMRect | null, next: DOMRect) {
  return previous !== null
    && previous.left === next.left
    && previous.top === next.top
    && previous.width === next.width
    && previous.height === next.height;
}

function resolveAnchor(anchor: HTMLElement | null | undefined, anchorRef: RefObject<HTMLElement | null> | undefined) {
  return anchor ?? anchorRef?.current ?? null;
}

function resolvePosition(anchor: DOMRect, tooltip: DOMRect, preferred: TooltipPlacement) {
  const place = (side: TooltipPlacement) => {
    switch (side) {
      case 'top':
        return { left: anchor.left + (anchor.width - tooltip.width) / 2, top: anchor.top - tooltip.height - GAP };
      case 'right':
        return { left: anchor.right + GAP, top: anchor.top + (anchor.height - tooltip.height) / 2 };
      case 'left':
        return { left: anchor.left - tooltip.width - GAP, top: anchor.top + (anchor.height - tooltip.height) / 2 };
      default:
        return { left: anchor.left + (anchor.width - tooltip.width) / 2, top: anchor.bottom + GAP };
    }
  };
  const fitsMainAxis = (side: TooltipPlacement, candidate: { left: number; top: number }) => (
    side === 'top' || side === 'bottom'
      ? candidate.top >= GUTTER && candidate.top + tooltip.height <= window.innerHeight - GUTTER
      : candidate.left >= GUTTER && candidate.left + tooltip.width <= window.innerWidth - GUTTER
  );
  const candidates = [preferred, oppositePlacement[preferred]];
  const chosen = candidates
    .map((side) => ({ side, candidate: place(side) }))
    .find(({ side, candidate }) => fitsMainAxis(side, candidate))?.candidate ?? place(preferred);

  return {
    left: Math.max(GUTTER, Math.min(chosen.left, window.innerWidth - tooltip.width - GUTTER)),
    top: Math.max(GUTTER, Math.min(chosen.top, window.innerHeight - tooltip.height - GUTTER)),
  };
}

/**
 * A non-actionable description positioned from its explicit anchor. Callers
 * retain the control and its aria-describedby relationship.
 */
export function Tooltip({
  anchorRef,
  anchor: explicitAnchor,
  id,
  children,
  placement = 'bottom',
  hoverDelayMs = 450,
  disabled = false,
}: TooltipProps) {
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const showTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const anchorHoveredRef = useRef(false);
  const tooltipHoveredRef = useRef(false);
  const dismissedRef = useRef(false);
  const anchorRectRef = useRef<DOMRect | null>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [style, setStyle] = useState<TooltipStyle>({
    position: 'fixed',
    left: -9999,
    top: -9999,
    visibility: 'hidden',
  });

  const clearTimers = () => {
    if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    showTimerRef.current = null;
    hideTimerRef.current = null;
  };

  useEffect(() => {
    if (disabled) {
      clearTimers();
      anchorHoveredRef.current = false;
      tooltipHoveredRef.current = false;
      setIsVisible(false);
      return undefined;
    }
    const anchor = resolveAnchor(explicitAnchor, anchorRef);
    if (!anchor) return;
    setPortalRoot(
      anchor.closest<HTMLElement>('dialog[open]')
      ?? anchor.closest<HTMLElement>('.timetag-shell')
      ?? document.body,
    );
  }, [anchorRef, disabled, explicitAnchor]);

  useEffect(() => {
    if (disabled) return undefined;
    const anchor = resolveAnchor(explicitAnchor, anchorRef);
    if (!anchor) return undefined;

    const hide = () => {
      if (!anchor.matches(':focus-visible')) setIsVisible(false);
    };
    const scheduleHide = () => {
      if (anchorHoveredRef.current || tooltipHoveredRef.current || anchor.matches(':focus-visible')) return;
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = window.setTimeout(hide, 150);
    };
    const showFromPointer = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || !canUseFinePointer()) return;
      anchorHoveredRef.current = true;
      dismissedRef.current = false;
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
      showTimerRef.current = window.setTimeout(() => {
        if (!dismissedRef.current && isAnchorVisible(anchor)) setIsVisible(true);
      }, hoverDelayMs);
    };
    const leavePointer = () => {
      anchorHoveredRef.current = false;
      if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
      scheduleHide();
    };
    const showFromFocus = () => {
      if (!anchor.matches(':focus-visible')) return;
      dismissedRef.current = false;
      if (showTimerRef.current !== null) window.clearTimeout(showTimerRef.current);
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      setIsVisible(true);
    };
    const dismissFromPointerDown = () => {
      dismissedRef.current = true;
      clearTimers();
      setIsVisible(false);
    };

    anchor.addEventListener('pointerenter', showFromPointer);
    anchor.addEventListener('pointerleave', leavePointer);
    anchor.addEventListener('pointerdown', dismissFromPointerDown);
    anchor.addEventListener('focusin', showFromFocus);
    anchor.addEventListener('focusout', scheduleHide);
    return () => {
      anchor.removeEventListener('pointerenter', showFromPointer);
      anchor.removeEventListener('pointerleave', leavePointer);
      anchor.removeEventListener('pointerdown', dismissFromPointerDown);
      anchor.removeEventListener('focusin', showFromFocus);
      anchor.removeEventListener('focusout', scheduleHide);
      clearTimers();
      anchorHoveredRef.current = false;
      tooltipHoveredRef.current = false;
      setIsVisible(false);
    };
  }, [anchorRef, disabled, explicitAnchor, hoverDelayMs]);

  useEffect(() => {
    if (!isVisible) return undefined;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      dismissedRef.current = true;
      clearTimers();
      setIsVisible(false);
    };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [isVisible]);

  useLayoutEffect(() => {
    const initialAnchor = resolveAnchor(explicitAnchor, anchorRef);
    if (!isVisible || !tooltipRef.current || !initialAnchor) return undefined;

    const positionTooltip = (observedAnchorRect?: DOMRect) => {
      const anchor = resolveAnchor(explicitAnchor, anchorRef);
      const tooltip = tooltipRef.current;
      const anchorRect = observedAnchorRect ?? anchor?.getBoundingClientRect();
      if (!anchor || !tooltip || !anchorRect || !isAnchorVisible(anchor, anchorRect)) {
        anchorRectRef.current = null;
        setIsVisible(false);
        return;
      }
      anchorRectRef.current = anchorRect;
      setStyle({
        position: 'fixed',
        visibility: 'visible',
        ...resolvePosition(anchorRect, tooltip.getBoundingClientRect(), placement),
      });
    };
    const update = () => positionTooltip();

    let frame = 0;
    const observeAnchorPosition = () => {
      const anchor = resolveAnchor(explicitAnchor, anchorRef);
      if (!anchor) {
        anchorRectRef.current = null;
        setIsVisible(false);
        return;
      }
      const nextRect = anchor.getBoundingClientRect();
      if (!isAnchorVisible(anchor, nextRect)) {
        anchorRectRef.current = null;
        setIsVisible(false);
        return;
      }
      if (!hasSameRect(anchorRectRef.current, nextRect)) positionTooltip(nextRect);
      frame = window.requestAnimationFrame(observeAnchorPosition);
    };

    update();
    frame = window.requestAnimationFrame(observeAnchorPosition);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(initialAnchor);
    observer?.observe(tooltipRef.current);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      window.cancelAnimationFrame(frame);
      anchorRectRef.current = null;
      observer?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, [anchorRef, explicitAnchor, isVisible, placement]);

  const handleTooltipPointerEnter = () => {
    tooltipHoveredRef.current = true;
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
  };
  const handleTooltipPointerLeave = () => {
    tooltipHoveredRef.current = false;
    const anchor = resolveAnchor(explicitAnchor, anchorRef);
    if (!anchorHoveredRef.current && !anchor?.matches(':focus-visible')) {
      hideTimerRef.current = window.setTimeout(() => setIsVisible(false), 150);
    }
  };

  if (!portalRoot || disabled) return null;

  return createPortal(
    <span
      ref={tooltipRef}
      id={id}
      role="tooltip"
      className={styles.tooltip}
      style={style}
      hidden={!isVisible}
      onPointerEnter={handleTooltipPointerEnter}
      onPointerLeave={handleTooltipPointerLeave}
    >
      {children}
    </span>,
    portalRoot,
  );
}
