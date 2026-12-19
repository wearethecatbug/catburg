'use client';

import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { CloseIcon } from '@/shared';
import type { SettingsSection } from './SettingsNavigation';
import { SettingsNavigation, SETTINGS_SECTIONS } from './SettingsNavigation';
import styles from './SettingsShell.module.css';

interface SettingsShellProps {
  isOpen: boolean;
  panelRef?: Ref<HTMLElement>;
  activeSection: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  children: ReactNode;
}

/** Persistent settings workspace; controls inside still save at their existing boundaries. */
export function SettingsShell({ isOpen, panelRef, activeSection, onSectionChange, onClose, children }: SettingsShellProps) {
  const { t } = useTranslation();
  const sectionTitle = t(`settings.sections.${activeSection}`);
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
    <section ref={panelRef} id="timetag-settings-panel" hidden={!isOpen} className={`timetag-settings-page ${styles.page}`} aria-label={t('common.settings')} onKeyDown={handleKeyDown}>
      <div className={styles.backRow}>
        <button type="button" className={styles.backButton} onClick={onClose}>
          <span aria-hidden>←</span>{t('settingsShell.backToPlanner')}
        </button>
      </div>
      <div className={styles.layout}>
        <aside className={styles.sidebar} aria-labelledby="timetag-settings-title">
          <h2 id="timetag-settings-title" className={styles.sidebarTitle}>{t('common.settings')}</h2>
          <SettingsNavigation activeSection={activeSection} onSectionChange={onSectionChange} />
          <p className={styles.deviceNote}>{t('settingsShell.deviceOnly')}</p>
        </aside>
        <div className={styles.content}>
          <div className={styles.contentInner}>
            <header className={styles.contentHeader}>
              <div>
                <h2 id="timetag-settings-page-title" tabIndex={-1} className={styles.contentTitle}>{sectionTitle}</h2>
                <p className={styles.intro}>{t(`settingsShell.intro.${activeSection}`)}</p>
              </div>
              <button type="button" className={styles.closeButton} onClick={onClose} aria-label={t('settingsShell.close')}><CloseIcon size="sm" /></button>
            </header>
            <label className={styles.mobilePicker}>
              <span>{t('settingsShell.section')}</span>
              <select value={activeSection} onChange={(event) => onSectionChange(event.currentTarget.value as SettingsSection)}>
                {SETTINGS_SECTIONS.map((section) => <option key={section} value={section}>{t(`settings.sections.${section}`)}</option>)}
              </select>
            </label>
            {children}
          </div>
        </div>
      </div>
    </section>
  );
}
