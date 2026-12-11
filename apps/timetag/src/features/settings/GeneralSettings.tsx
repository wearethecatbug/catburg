'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LanguagePicker } from '@/features/language';

interface GeneralSettingsProps {
  autoStartNewTasks: boolean;
  onAutoStartNewTasksChange: (enabled: boolean) => void;
  onOpenWorkspaces: () => void;
}

/** Settings backed by existing device or planner preferences only. */
export function GeneralSettings({ autoStartNewTasks, onAutoStartNewTasksChange, onOpenWorkspaces }: GeneralSettingsProps) {
  const { t } = useTranslation();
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
        <label className="timetag-settings-row timetag-settings-toggle">
          <span><strong>{t('settings.autoStart')}</strong><small>{t('settings.autoStartHint')}</small></span>
          <input type="checkbox" checked={autoStartNewTasks} onChange={(event) => onAutoStartNewTasksChange(event.target.checked)} />
        </label>
        <LanguagePicker variant="settings" />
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
