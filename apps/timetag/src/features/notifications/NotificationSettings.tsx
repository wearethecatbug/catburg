'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { reminderText } from '@/features/language/reminderResources';
import type { AlertEventKind } from './notification-events';
import type { NotificationPreferences } from './useNotificationPreferences';
import styles from './NotificationSettings.module.css';

const ALERT_EVENTS: readonly AlertEventKind[] = ['timer-ended', 'pomodoro-break-ended', 'reminder-due'];

type DeliveryField = 'visual' | 'sound' | 'system';

export function NotificationSettings({ preferences, onChange, onConfigureSounds }: { preferences: NotificationPreferences; onChange: (value: NotificationPreferences) => void; onConfigureSounds: (trigger: HTMLElement, event?: AlertEventKind) => void }) {
  const { i18n } = useTranslation();
  const text = reminderText(i18n.resolvedLanguage ?? i18n.language).notification;
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported');
  const permissionStatusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const refresh = () => setPermission('Notification' in window ? Notification.permission : 'unsupported');
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const eventLabel = (kind: AlertEventKind) => kind === 'timer-ended' ? text.timerEnds : kind === 'pomodoro-break-ended' ? text.pomodoroBreakEnds : text.reminderDue;
  const channelLabel = (field: DeliveryField) => field === 'visual' ? text.inAppMessage : field === 'sound' ? text.inAppSound : text.systemNotification;
  const permissionLabel = permission === 'unsupported' ? text.unsupported : permission === 'default' ? text.permissionDefault : permission === 'granted' ? text.permissionGranted : text.permissionDenied;
  const permissionHint = permission === 'unsupported' ? text.permissionUnsupportedHint : permission === 'default' ? text.permissionDefaultHint : permission === 'granted' ? text.permissionGrantedHint : text.permissionDeniedHint;
  const update = (kind: AlertEventKind, field: DeliveryField, checked: boolean) => onChange({ ...preferences, alerts: { ...preferences.alerts, [kind]: { ...preferences.alerts[kind], [field]: checked } } });
  const requestSystemPermission = async () => {
    if (!('Notification' in window) || Notification.permission !== 'default') return;
    try { setPermission(await Notification.requestPermission()); }
    catch { setPermission(Notification.permission); }
    requestAnimationFrame(() => permissionStatusRef.current?.focus());
  };
  return <section className="timetag-settings-section">
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-alerts"><h4 id="timetag-settings-alerts">{text.alerts}</h4>
      <p className="timetag-settings-hint">{text.deliveryHint}</p>
      <div className={styles.matrixWrap}>
        <table className={styles.matrix}>
          <caption className={styles.srOnly}>{text.alerts}</caption>
          <thead><tr><th scope="col">{text.alerts}</th>{(['visual', 'sound', 'system'] as const).map((field) => <th key={field} scope="col">{channelLabel(field)}</th>)}</tr></thead>
          <tbody>{ALERT_EVENTS.map((kind) => <tr key={kind}>
            <th scope="row"><span className={styles.eventLabel}>{eventLabel(kind)}</span><button type="button" className={styles.soundLink} aria-label={text.configureSoundsForEvent.replace('{{event}}', eventLabel(kind))} onClick={(event) => onConfigureSounds(event.currentTarget, kind)}>{text.configureSounds}</button></th>
            {(['visual', 'sound', 'system'] as const).map((field) => {
              const disabled = field === 'system' && (permission === 'unsupported' || permission === 'denied');
              const label = `${eventLabel(kind)}: ${channelLabel(field)}`;
              return <td key={field}><label className={styles.toggleLabel}><input type="checkbox" checked={preferences.alerts[kind][field]} onChange={(event) => update(kind, field, event.target.checked)} disabled={disabled} aria-describedby={field === 'system' ? 'timetag-system-notification-permission' : undefined} /><span className={styles.srOnly}>{label}</span></label></td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
      <div ref={permissionStatusRef} id="timetag-system-notification-permission" className={styles.permissionStatus} tabIndex={-1} role="status">
        <strong>{text.permission.replace('{{permission}}', permissionLabel)}</strong>
        <span>{permissionHint}</span>
      </div>
      {permission === 'default' && <button type="button" className="timetag-settings-inline-button" onClick={requestSystemPermission}>{text.enableSystem}</button>}
      <a href="#timetag-settings-audio" className="timetag-settings-inline-button" onClick={(event) => { event.preventDefault(); onConfigureSounds(event.currentTarget); }}>{text.configureSounds}</a>
      <p className="timetag-settings-hint">{text.channelReasons}</p>
    </section>
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-focus"><h4 id="timetag-settings-focus">{text.focusMode}</h4>
      <label className="timetag-settings-row timetag-settings-toggle"><span>{text.quietReminders}</span><input type="checkbox" checked={preferences.focusMode} onChange={(event) => onChange({ ...preferences, focusMode: event.target.checked })} /></label>
      <p className="timetag-settings-hint">{text.focusHint}</p>
    </section>
  </section>;
}
