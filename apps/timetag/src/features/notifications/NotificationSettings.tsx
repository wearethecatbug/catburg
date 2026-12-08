'use client';

import { useEffect, useState } from 'react';
import type { AlertEventKind } from './notification-events';
import type { NotificationPreferences } from './useNotificationPreferences';

const EVENT_LABELS: Record<AlertEventKind, string> = {
  'timer-ended': 'Timer ends',
  'pomodoro-break-ended': 'Pomodoro break ends',
  'reminder-due': 'Reminder due',
};

export function NotificationSettings({ preferences, onChange, onConfigureSounds }: { preferences: NotificationPreferences; onChange: (value: NotificationPreferences) => void; onConfigureSounds: (trigger: HTMLElement) => void }) {
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported');
  useEffect(() => {
    const refresh = () => setPermission('Notification' in window ? Notification.permission : 'unsupported');
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const update = (kind: AlertEventKind, field: 'visual' | 'sound' | 'system', checked: boolean) => onChange({ ...preferences, alerts: { ...preferences.alerts, [kind]: { ...preferences.alerts[kind], [field]: checked } } });
  const requestSystemPermission = async () => {
    if (!('Notification' in window) || Notification.permission !== 'default') return;
    try { setPermission(await Notification.requestPermission()); }
    catch { setPermission(Notification.permission); }
  };
  return <section className="timetag-settings-section" aria-labelledby="timetag-settings-notifications">
    <h3 id="timetag-settings-notifications">Notifications</h3>
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-alerts"><h4 id="timetag-settings-alerts">Alerts</h4>
      <p className="timetag-settings-hint">Choose open-tab delivery. Delivery with a closed tab requires the separate server and Web Push integration.</p>
      {(Object.keys(EVENT_LABELS) as AlertEventKind[]).map((kind) => <fieldset key={kind} className="timetag-alert-event"><legend>{EVENT_LABELS[kind]}</legend>
        <label><input type="checkbox" checked={preferences.alerts[kind].visual} onChange={(event) => update(kind, 'visual', event.target.checked)} /> In-app message</label>
        <label><input type="checkbox" checked={preferences.alerts[kind].sound} onChange={(event) => update(kind, 'sound', event.target.checked)} /> In-app sound</label>
        <label><input type="checkbox" checked={preferences.alerts[kind].system} onChange={(event) => update(kind, 'system', event.target.checked)} disabled={permission === 'unsupported' || permission === 'denied'} /> System notification</label>
      </fieldset>)}
      <p className="timetag-settings-hint" role="status">System permission: {permission === 'unsupported' ? 'not supported' : permission}.</p>
      {permission === 'default' && <button type="button" className="timetag-settings-inline-button" onClick={requestSystemPermission}>Enable system notifications</button>}
      <a href="#timetag-settings-audio" className="timetag-settings-inline-button" onClick={(event) => { event.preventDefault(); onConfigureSounds(event.currentTarget); }}>Configure sounds</a>
    </section>
    <section className="timetag-settings-group" aria-labelledby="timetag-settings-focus"><h4 id="timetag-settings-focus">Focus Mode</h4>
      <label className="timetag-settings-row timetag-settings-toggle"><span>Quiet ordinary reminders during Pomodoro work</span><input type="checkbox" checked={preferences.focusMode} onChange={(event) => onChange({ ...preferences, focusMode: event.target.checked })} /></label>
      <p className="timetag-settings-hint">Visual alerts stay available. The end of a Pomodoro work phase and Duration timers keep their normal behavior.</p>
    </section>
  </section>;
}
