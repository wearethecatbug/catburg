'use client';

import type { Animations, Appearance, Density, ThemeId } from './useThemePreference';
import { THEME_OPTIONS } from './useThemePreference';
import { useTranslation } from 'react-i18next';
import styles from './AppearanceSettings.module.css';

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
  const { t } = useTranslation();
  const text = (key: string, options?: Record<string, string>) => t(`settingsText.appearance.${key}`, options);
  const themeCopyKey = (id: ThemeId) => id.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const isFollowingDevice = appearance === 'system';

  return (
    <section className={styles.appearance} aria-label={text('title')}>
      <section className={styles.group} aria-labelledby="timetag-settings-theme">
        <h3 id="timetag-settings-theme">{text('colorTheme')}</h3>
        <p className={styles.help}>{text('themeHelp')}</p>
        <fieldset className={styles.themeFieldset}>
          <legend className="sr-only">{text('colorTheme')}</legend>
          <div className={styles.themeGrid}>
            {THEME_OPTIONS.map((option) => {
              const copyKey = themeCopyKey(option.id);
              const titleId = `timetag-theme-${option.id}-title`;
              const descriptionId = `timetag-theme-${option.id}-description`;
              return (
                <label className={styles.themeCard} data-theme-card={option.id} key={option.id}>
                  <span className={styles.themeCardBody}>
                    <span className={styles.thumbnail} aria-hidden="true">
                      <span className={styles.thumbnailRail} />
                      <span className={styles.thumbnailContent}>
                        <span className={styles.thumbnailTitle} />
                        <span className={styles.thumbnailRow} />
                        <span className={styles.thumbnailRow} />
                        <span className={styles.thumbnailButton} />
                      </span>
                    </span>
                    <input
                      className={styles.themeRadio}
                      type="radio"
                      name="timetag-appearance-theme"
                      value={option.id}
                      checked={appearance === option.id}
                      onChange={() => onAppearanceChange(option.id)}
                      aria-labelledby={titleId}
                      aria-describedby={descriptionId}
                    />
                    <span className={styles.themeCopy}>
                      <strong id={titleId}>{text(`themes.${copyKey}.name`)}</strong>
                      <span id={descriptionId}>{text(`themes.${copyKey}.description`)}</span>
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        <label className={styles.switchRow}>
          <span className={styles.switchCopy}>
            <strong>{text('followDevice')}</strong>
            <span>{text('followDeviceHelp')}</span>
          </span>
          <input
            className={styles.switch}
            type="checkbox"
            checked={isFollowingDevice}
            onChange={(event) => onAppearanceChange(event.target.checked ? 'system' : theme)}
          />
        </label>
        {theme === 'night-shift' && (
          <label className={styles.switchRow}>
            <span className={styles.switchCopy}>
              <strong>{text('deskLamp')}</strong>
              <span>{text('nightShiftLampHelp')}</span>
            </span>
            <input className={styles.switch} type="checkbox" checked={nightShiftLampOn} onChange={(event) => onNightShiftLampChange(event.target.checked)} aria-label={text('nightShiftLamp')} />
          </label>
        )}
      </section>

      <section className={styles.group} aria-labelledby="timetag-settings-list-view">
        <h3 id="timetag-settings-list-view">{text('listView')}</h3>
        <div className={styles.layoutHeading}>
          <strong>{text('taskSpacing')}</strong>
          <fieldset className={styles.segmentedControl}>
            <legend className="sr-only">{text('taskSpacing')}</legend>
            {(['comfortable', 'compact'] as const).map((option) => (
              <label key={option}>
                <input type="radio" name="timetag-density" value={option} checked={density === option} onChange={() => onDensityChange(option)} />
                <span>{text(option)}</span>
              </label>
            ))}
          </fieldset>
        </div>
        <div className={`${styles.densityPreview} ${density === 'compact' ? styles.compact : ''}`} role="group" aria-label={text('densityPreview', { density: density === 'compact' ? text('compact') : text('comfortable') })}>
          <div><span>{text('sampleSprintUpdate')}</span><time dateTime="PT15M">{text('previewMinutes', { count: '15' })}</time></div>
          <div><span>{text('sampleDesignNotes')}</span><time dateTime="PT30M">{text('previewMinutes', { count: '30' })}</time></div>
        </div>
        <label className={styles.switchRow}>
          <span className={styles.switchCopy}>
            <strong>{text('subtleAnimations')}</strong>
            <span>{text('animationsHelp')}</span>
          </span>
          <input className={styles.switch} type="checkbox" checked={animations === 'on'} onChange={(event) => onAnimationsChange(event.target.checked ? 'on' : 'off')} />
        </label>
      </section>
    </section>
  );
}
