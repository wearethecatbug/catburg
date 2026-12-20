'use client';

import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterDropdown, InlineFilterPanel } from '@/features/list-filter';
import { SearchGlyph, SearchInput } from '@/features/list-search';
import { IconBase } from '@/shared/icons';
import styles from './MobileTaskDock.module.css';

type MobileListSheet = 'filter' | 'more';
const MORE_SHEET_ID = 'timetag-task-more';

interface MobileTaskDockProps {
  query: string;
  resultTotal: number;
  searchOpen: boolean;
  sheet: MobileListSheet | null;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchControlsRef: RefObject<HTMLDivElement | null>;
  searchButtonRef: RefObject<HTMLButtonElement | null>;
  filterButtonRef: RefObject<HTMLButtonElement | null>;
  moreButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenSearch: () => void;
  onCollapseSearch: () => void;
  onOpenSheet: (sheet: MobileListSheet) => void;
  onCloseSheet: () => void;
  onShowTasks: () => void;
  onStartSelection: () => void;
  onFocusComposer?: () => void;
  onClearRestrictions?: () => void;
  onBackToTop: () => void;
  sortControl: ReactNode;
  selection: ReactNode;
}

type DockSheetProps = { children: ReactNode; id?: string; label: string; onClose: () => void };

function DockSheet({ children, id, label, onClose }: DockSheetProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      id={id}
      className={styles.sheet}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {/* The existing menu portal needs a host inside the modal dialog to remain interactive. */}
      <div className={`timetag-content ${styles.sheetContent}`}>
        {children}
      </div>
    </dialog>
  );
}

export function MobileTaskDock({
  query,
  resultTotal,
  searchOpen,
  sheet,
  searchInputRef,
  searchControlsRef,
  searchButtonRef,
  filterButtonRef,
  moreButtonRef,
  onOpenSearch,
  onCollapseSearch,
  onOpenSheet,
  onCloseSheet,
  onShowTasks,
  onStartSelection,
  onFocusComposer,
  onClearRestrictions,
  onBackToTop,
  sortControl,
  selection,
}: MobileTaskDockProps) {
  const { t } = useTranslation();

  return (
    <div className={styles.dock}>
      {selection || (searchOpen ? (
        <div ref={searchControlsRef} className={styles.search} role="search">
          <SearchInput ref={searchInputRef} onEscape={onCollapseSearch} />
          <button type="button" className={styles.collapse} aria-label={t('mobileDock.collapseSearch')} onClick={onCollapseSearch}>
            <IconBase size="sm" aria-hidden><path d="m6 9 6 6 6-6" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" /></IconBase>
          </button>
        </div>
      ) : (
        <nav className={styles.controls} aria-label={t('toolbar.taskTools')}>
          <button
            ref={searchButtonRef}
            type="button"
            aria-expanded={false}
            aria-label={query ? t('mobileDock.searchWithQuery', { query }) : t('mobileDock.search')}
            onClick={onOpenSearch}
          >
            <SearchGlyph />
            <span className={styles.query}>{query || t('mobileDock.search')}</span>
          </button>
          <FilterDropdown
            compact
            isOpen={sheet === 'filter'}
            onToggle={() => onOpenSheet('filter')}
            onClose={onCloseSheet}
            triggerRef={filterButtonRef}
          />
          {sortControl}
          <button
            ref={moreButtonRef}
            type="button"
            aria-expanded={sheet === 'more'}
            aria-controls={sheet === 'more' ? MORE_SHEET_ID : undefined}
            aria-haspopup="dialog"
            onClick={() => onOpenSheet('more')}
          >
            <IconBase size="sm" aria-hidden><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" /></IconBase>
            <span>{t('mobileDock.more')}</span>
          </button>
        </nav>
      ))}
      {sheet === 'filter' && (
        <DockSheet label={t('toolbar.filter')} onClose={onCloseSheet}>
          <InlineFilterPanel compact isOpen resultTotal={resultTotal} onClose={onCloseSheet} onShowTasks={onShowTasks} triggerRef={filterButtonRef} />
        </DockSheet>
      )}
      {sheet === 'more' && (
        <DockSheet id={MORE_SHEET_ID} label={t('mobileDock.more')} onClose={onCloseSheet}>
          <section className={styles.moreSheet}>
            <header>
              <h2>{t('mobileDock.more')}</h2>
              <button type="button" className={styles.closeMore} onClick={onCloseSheet} aria-label={t('mobileDock.closeMore')}>×</button>
            </header>
            <div className={styles.moreActions}>
              <button type="button" onClick={onStartSelection}>{t('mobileDock.selectTasks')}</button>
              {onFocusComposer && <button type="button" onClick={onFocusComposer}>{t('mobileDock.newTask')}</button>}
              {onClearRestrictions && <button type="button" onClick={onClearRestrictions}>{t('mobileDock.clearRestrictions')}</button>}
              <button type="button" onClick={onBackToTop}>{t('mobileDock.backToTop')}</button>
            </div>
          </section>
        </DockSheet>
      )}
    </div>
  );
}
