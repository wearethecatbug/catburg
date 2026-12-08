'use client';

import type { Animations, Appearance, Density, ThemeId } from './useThemePreference';
import { APPEARANCE_OPTIONS } from './useThemePreference';

interface AppearanceSettingsProps {
  appearance: Appearance;
  density: Density;
  animations: Animations;
  nightShiftLampOn: boolean;
  theme: ThemeId;
  onAppearanceChange: (appearance: Appearance) => void;
  onDensityChange: (density: Density) => void;
  onAnimationsChange: (animations: Animations) => void;
  onNightShiftLampChange: (enabled: boolean) => void;
}

/** Appearance keeps visual preferences together while reusing the header's preference owner. */
export function AppearanceSettings({
  appearance,
  density,
  animations,
  nightShiftLampOn,
  theme,
  onAppearanceChange,
  onDensityChange,
  onAnimationsChange,
  onNightShiftLampChange,
}: AppearanceSettingsProps) {
  return (
    <section className="timetag-settings-section timetag-appearance-settings" aria-labelledby="timetag-settings-appearance">
      <h3 id="timetag-settings-appearance">Appearance</h3>

      <section className="timetag-appearance-group" aria-labelledby="timetag-settings-theme">
        <h4 id="timetag-settings-theme">Theme</h4>
        <label className="timetag-settings-row">
          <span>Theme</span>
          <select aria-label="Theme" value={appearance} onChange={(event) => onAppearanceChange(event.target.value as Appearance)}>
            {APPEARANCE_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        {theme === 'night-shift' && (
          <label className="timetag-settings-row timetag-settings-toggle">
            <span>Desk lamp</span>
            <input type="checkbox" checked={nightShiftLampOn} onChange={(event) => onNightShiftLampChange(event.target.checked)} aria-label="Night Shift lamp" />
          </label>
        )}
        <div className="timetag-appearance-preview" role="group" aria-label="Theme preview">
          <span className="timetag-appearance-preview-task">Plan weekly review</span>
          <time className="timetag-appearance-preview-timer" dateTime="PT25M">25m</time>
          <button type="button" className="timetag-appearance-preview-action" disabled>Start</button>
        </div>
      </section>

      <section className="timetag-appearance-group" aria-labelledby="timetag-settings-list-view">
        <h4 id="timetag-settings-list-view">List view</h4>
        <label className="timetag-settings-row">
          <span>Task spacing</span>
          <select aria-label="Task spacing" value={density} onChange={(event) => onDensityChange(event.target.value as Density)}>
            <option value="comfortable">Comfortable</option>
            <option value="compact">Compact</option>
          </select>
        </label>
        <label className="timetag-settings-row timetag-settings-toggle">
          <span>Animations</span>
          <input type="checkbox" checked={animations === 'on'} onChange={(event) => onAnimationsChange(event.target.checked ? 'on' : 'off')} />
        </label>
        <div className={`timetag-density-sample timetag-density-sample--${density}`} role="group" aria-label={`List density preview: ${density === 'compact' ? 'Compact' : 'Comfortable'} task spacing`}>
          <div><span>Prepare sprint update</span><time dateTime="PT15M">15m</time></div>
          <div><span>Review design notes</span><time dateTime="PT30M">30m</time></div>
        </div>
      </section>
    </section>
  );
}
