'use client';

import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { CloseIcon } from '@/shared';
import type { SettingsSection } from './SettingsNavigation';
import { SettingsNavigation } from './SettingsNavigation';
import styles from './SettingsShell.module.css';

interface SettingsShellProps {
  isOpen: boolean;
  openSequence: number;
  panelRef?: Ref<HTMLElement>;
  activeSection: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  children: ReactNode;
}

/** Persistent settings workspace; controls inside still save at their existing boundaries. */
export function SettingsShell({ isOpen, openSequence, panelRef, activeSection, onSectionChange, onClose, children }: SettingsShellProps) {
  const { t } = useTranslation();
  const [compact, setCompact] = useState(false);
  const [showSections, setShowSections] = useState(false);
  const layoutRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const compactNavigationRef = useRef<HTMLDivElement>(null);
  const allSectionsRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const disappearingFocusRef = useRef<HTMLElement | null>(null);
  const focusTitleAfterNavigationRef = useRef(false);
  const sectionTitle = t(`settings.sections.${activeSection}`);

  useEffect(() => {
    if (isOpen) setShowSections(false);
    else disappearingFocusRef.current = null;
  }, [isOpen, openSequence]);

  useLayoutEffect(() => {
    if (!focusTitleAfterNavigationRef.current) return;
    focusTitleAfterNavigationRef.current = false;
    titleRef.current?.focus();
  }, [showSections]);

  useEffect(() => {
    const page = layoutRef.current?.parentElement;
    if (!page) return;
    let previousCompact: boolean | undefined;
    const observer = new ResizeObserver(([entry]) => {
      const nextCompact = entry.contentRect.width <= 640;
      if (previousCompact !== undefined && previousCompact !== nextCompact && isOpen) {
        const focused = document.activeElement;
        const lastFocused = disappearingFocusRef.current;
        const focusWillHide = nextCompact
          ? sidebarRef.current?.contains(focused) || focused === backRef.current || focused === closeRef.current
          : compactNavigationRef.current?.contains(focused) || focused === allSectionsRef.current;
        const focusAlreadyLost = focused === document.body && document.hasFocus() && lastFocused && lastFocused.getClientRects().length === 0;
        if (!nextCompact) setShowSections(false);
        if (focusWillHide || focusAlreadyLost) titleRef.current?.focus();
        disappearingFocusRef.current = null;
      }
      previousCompact = nextCompact;
      setCompact(nextCompact);
    });
    observer.observe(page);
    return () => observer.disconnect();
  }, [isOpen]);

  const openSections = () => {
    focusTitleAfterNavigationRef.current = true;
    setShowSections(true);
  };

  const selectCompactSection = (section: SettingsSection) => {
    if (section !== activeSection) onSectionChange(section);
    focusTitleAfterNavigationRef.current = true;
    setShowSections(false);
  };
  const handleFocusCapture = (event: FocusEvent<HTMLElement>) => {
    const target = event.target;
    disappearingFocusRef.current = target instanceof HTMLElement && (
      sidebarRef.current?.contains(target) || compactNavigationRef.current?.contains(target) ||
      target === allSectionsRef.current || target === backRef.current || target === closeRef.current
    ) ? target : null;
  };
  const handleBlurCapture = (event: FocusEvent<HTMLElement>) => {
    const target = disappearingFocusRef.current;
    if (!target || target !== event.target) return;
    disappearingFocusRef.current = null;
    if (isOpen && !event.relatedTarget && document.hasFocus() && target.getClientRects().length === 0) {
      titleRef.current?.focus();
    }
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && ['k', 'n'].includes(event.key.toLowerCase())) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    <section ref={panelRef} id="timetag-settings-panel" hidden={!isOpen} className={`timetag-settings-page ${styles.page}${!showSections ? ` ${styles.compactDetail}` : ''}`} aria-label={t('common.settings')} onKeyDown={handleKeyDown} onFocusCapture={handleFocusCapture} onBlurCapture={handleBlurCapture}>
      <div className={styles.backRow}>
        <button ref={backRef} type="button" className={styles.backButton} onClick={onClose}>
          <span aria-hidden>←</span>{t('settingsShell.backToPlanner')}
        </button>
      </div>
      <div ref={layoutRef} className={styles.layout}>
        <aside ref={sidebarRef} className={styles.sidebar} aria-labelledby="timetag-settings-title">
          <h2 id="timetag-settings-title" className={styles.sidebarTitle}>{t('common.settings')}</h2>
          <SettingsNavigation activeSection={activeSection} onSectionChange={onSectionChange} />
          <p className={styles.deviceNote}>{t('settingsShell.deviceOnly')}</p>
        </aside>
        <div className={styles.content}>
          <div className={styles.contentInner}>
            <header className={styles.contentHeader}>
              <div>
                <h2 ref={titleRef} id="timetag-settings-page-title" tabIndex={-1} className={styles.contentTitle}>{compact && showSections ? t('settingsShell.allSections') : sectionTitle}</h2>
                {!(compact && showSections) && <p className={styles.intro}>{t(`settingsShell.intro.${activeSection}`)}</p>}
              </div>
              <button ref={closeRef} type="button" className={styles.closeButton} onClick={onClose} aria-label={t('settingsShell.close')}><CloseIcon size="sm" /></button>
            </header>
            <button ref={allSectionsRef} type="button" className={styles.allSections} hidden={compact && showSections} onClick={openSections}>
              <span aria-hidden>←</span>{t('settingsShell.allSections')}
            </button>
            <div ref={compactNavigationRef} className={styles.compactNavigation} hidden={!compact || !showSections}>
              <SettingsNavigation activeSection={activeSection} onSectionChange={selectCompactSection} activateOnArrow={false} />
            </div>
            <div hidden={compact && showSections}>{children}</div>
          </div>
        </div>
      </div>
    </section>
  );
}
