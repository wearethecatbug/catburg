'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LanguagePicker } from '@/features/language';
import { useRegionalPreferences } from './useRegionalPreferences';

interface GeneralSettingsProps {
  onOpenWorkspaces: () => void;
}

/** Settings backed by existing device or planner preferences only. */
export function GeneralSettings({ onOpenWorkspaces }: GeneralSettingsProps) {
  const { t } = useTranslation();
  const {
    weekStart,
    ready,
    storageError,
    setWeekStart,
  } = useRegionalPreferences();
  const [deviceTimeZone, setDeviceTimeZone] = useState('UTC');
  useEffect(() => {
    try {
      setDeviceTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    } catch {
      setDeviceTimeZone('UTC');
    }
  }, []);

  return (
    <section className="timetag-settings-section timetag-general-settings" aria-label={t('settings.sections.general')}>
      <section className="timetag-settings-group" aria-labelledby="timetag-settings-general-preferences">
        <h4 id="timetag-settings-general-preferences">{t('settings.preferences')}</h4>
        <LanguagePicker variant="settings" />
        <label className="timetag-settings-row">
          <span><strong>{t('settings.weekStart')}</strong><small>{t('settings.weekStartHint')}</small></span>
          <select value={weekStart} disabled={!ready} onChange={(event) => setWeekStart(event.target.value === 'sunday' ? 'sunday' : 'monday')} aria-label={t('settings.weekStart')}>
            <option value="monday">{t('settings.monday')}</option>
            <option value="sunday">{t('settings.sunday')}</option>
          </select>
        </label>
        {storageError && <p role="status" className="timetag-settings-hint">{t('settings.preferencesSaveFailed')}</p>}
        <div className="timetag-settings-row timetag-settings-readonly">
          <span><strong>{t('settings.deviceTimeZone')}</strong><small>{t('settings.deviceTimeZoneHint')}</small></span>
          <output aria-label={t('settings.deviceTimeZone')}>{deviceTimeZone}</output>
        </div>
      </section>
      <section className="timetag-settings-group" aria-labelledby="timetag-settings-general-workspaces">
        <h4 id="timetag-settings-general-workspaces">{t('settings.workspacePreferences')}</h4>
        <p className="timetag-settings-hint">{t('settings.workspacePreferencesHint')}</p>
        <button type="button" className="timetag-settings-inline-button" onClick={onOpenWorkspaces}>{t('settings.manageWorkspaces')}</button>
      </section>
    </section>
  );
}
