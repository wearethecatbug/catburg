'use client';

import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, ChevronDownIcon, ClockIcon } from '@/shared';
import { Dropdown } from '@/shared/ui';
import type { PomodoroPreset } from '@/domain/timer.presets';
import styles from './PomodoroPresetPicker.module.css';

export interface PomodoroDraft {
  cycles: number;
  workDurationMin: number;
  shortBreakMin: number;
  longBreakMin: number;
}

interface Props {
  presets: readonly PomodoroPreset[];
  value: PomodoroDraft;
  selectedPresetId?: PomodoroPreset['id'];
  onPresetSelect: (preset: PomodoroPreset) => void;
  onCustomApply: (draft: PomodoroDraft) => void;
}

function invalidField(draft: PomodoroDraft): keyof PomodoroDraft | null {
  if (!Number.isInteger(draft.workDurationMin) || draft.workDurationMin < 1 || draft.workDurationMin > 60) return 'workDurationMin';
  if (!Number.isInteger(draft.shortBreakMin) || draft.shortBreakMin < 1 || draft.shortBreakMin > 30) return 'shortBreakMin';
  if (!Number.isInteger(draft.longBreakMin) || draft.longBreakMin < 1 || draft.longBreakMin > 60) return 'longBreakMin';
  if (!Number.isInteger(draft.cycles) || draft.cycles < 1 || draft.cycles > 10) return 'cycles';
  return null;
}

/** Compact composer picker. Persistent named presets remain owned by Settings. */
export function PomodoroPresetPicker({ presets, value, selectedPresetId, onPresetSelect, onCustomApply }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [draft, setDraft] = useState<PomodoroDraft>(value);
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const customActionRef = useRef<HTMLButtonElement>(null);
  const inputRefs = {
    workDurationMin: useRef<HTMLInputElement>(null),
    shortBreakMin: useRef<HTMLInputElement>(null),
    longBreakMin: useRef<HTMLInputElement>(null),
    cycles: useRef<HTMLInputElement>(null),
  };
  const selectedPreset = presets.find((preset) => preset.id === selectedPresetId);
  const customSummary = t('composer.pomodoroCustomSummary', {
    work: value.workDurationMin,
    shortBreak: value.shortBreakMin,
    longBreak: value.longBreakMin,
    cycles: value.cycles,
    defaultValue: `${value.workDurationMin}/${value.shortBreakMin}/${value.longBreakMin} · ${value.cycles}`,
  });
  const selectedLabel = selectedPreset
    ? `${t(`timerPresets.pomodoro.${selectedPreset.id}`)} · ${t('durationPicker.stockMinutes', { count: selectedPreset.workDurationMin })}`
    : customSummary;
  const triggerAriaLabel = selectedPreset
    ? `${t('settingsText.mode.pomodoro')}: ${selectedLabel}`
    : t('composer.pomodoroCustomAria', {
      work: value.workDurationMin,
      shortBreak: value.shortBreakMin,
      longBreak: value.longBreakMin,
      cycles: value.cycles,
      defaultValue: `${t('settingsText.mode.pomodoro')}: ${value.workDurationMin}, ${value.shortBreakMin}, ${value.longBreakMin}, ${value.cycles}`,
    });
  const update = (key: keyof PomodoroDraft, raw: string) => {
    setDraft((current) => ({ ...current, [key]: Number(raw) }));
    setInvalid(false);
  };
  const close = (restoreFocus = false) => {
    setCustomEditorOpen(false);
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const openCustom = () => {
    setDraft(value);
    setInvalid(false);
    setCustomEditorOpen(true);
  };
  const cancelCustom = () => {
    setDraft(value);
    setInvalid(false);
    setCustomEditorOpen(false);
    requestAnimationFrame(() => customActionRef.current?.focus());
  };
  const applyCustom = () => {
    const field = invalidField(draft);
    if (field) {
      setInvalid(true);
      requestAnimationFrame(() => inputRefs[field].current?.focus());
      return;
    }
    onCustomApply(draft);
    close(true);
  };
  const managePresets = () => {
    close(false);
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('timetag:open-settings', {
      detail: { section: 'timer', tab: 'presets', presetMode: 'pomodoro', returnFocusTo: triggerRef.current },
    })));
  };

  return <Dropdown triggerRef={triggerRef} triggerAriaLabel={triggerAriaLabel} className={styles.dropdown} menuClassName={styles.menu} isOpen={open} onOpen={() => { setCustomEditorOpen(false); setOpen(true); }} onClose={() => close()} closeOnSelect={false} dialogLabel={t('settingsText.mode.pomodoro')} trigger={<><ClockIcon size="sm" aria-hidden /><span className={styles.label} aria-hidden>{selectedLabel}</span><ChevronDownIcon size="xs" aria-hidden /></>}>
    <section className={styles.panel} aria-label={t('settingsText.mode.pomodoro')} onKeyDown={(event) => {
      if (event.key === 'Escape' && customEditorOpen) {
        event.preventDefault();
        event.stopPropagation();
        cancelCustom();
      }
    }}>
      {!customEditorOpen ? <>
        <header className={styles.header}><h2>{t('settingsText.mode.pomodoro')}</h2></header>
        <div className={styles.presets} role="group" aria-label={t('timerPresets.visiblePomodoro')}>
          {presets.map((preset) => {
            const selected = preset.id === selectedPresetId;
            return <button key={preset.id} type="button" aria-pressed={selected} className={selected ? styles.selected : undefined} onClick={() => { onPresetSelect(preset); close(true); }}>
              <span className={styles.presetName}>{t(`timerPresets.pomodoro.${preset.id}`)}</span>
              <span className={styles.presetDetails}>
                <span>{preset.workDurationMin} {t('settingsText.mode.focusDuration').toLowerCase()}</span>
                <span>{preset.shortBreakMin} {t('settingsText.mode.shortBreakDuration').toLowerCase()}</span>
                <span>{preset.longBreakMin} {t('settingsText.mode.longBreakDuration').toLowerCase()}</span>
                <span>{preset.cycles} {t('settingsText.mode.workSessions').toLowerCase()}</span>
              </span>
              {selected && <CheckIcon className={styles.selectedCheck} size="sm" aria-hidden />}
            </button>;
          })}
        </div>
        <div className={styles.more}>
          <button ref={customActionRef} type="button" className={styles.textAction} onClick={openCustom}>{t('timerPresets.customLabel')}</button>
          <button type="button" className={styles.textAction} onClick={managePresets}>{t('timerPresets.managePomodoroPresets')}</button>
        </div>
      </> : <fieldset className={styles.custom} aria-invalid={invalid || undefined}>
        <legend>{t('timerPresets.customLabel')}</legend>
        <label>{t('settingsText.mode.focusDuration')}<input ref={inputRefs.workDurationMin} autoFocus type="number" inputMode="numeric" value={draft.workDurationMin} min="1" max="60" onChange={(event) => update('workDurationMin', event.target.value)} aria-invalid={invalid && invalidField(draft) === 'workDurationMin'} aria-describedby={invalid && invalidField(draft) === 'workDurationMin' ? errorId : undefined} /></label>
        <label>{t('settingsText.mode.shortBreakDuration')}<input ref={inputRefs.shortBreakMin} type="number" inputMode="numeric" value={draft.shortBreakMin} min="1" max="30" onChange={(event) => update('shortBreakMin', event.target.value)} aria-invalid={invalid && invalidField(draft) === 'shortBreakMin'} aria-describedby={invalid && invalidField(draft) === 'shortBreakMin' ? errorId : undefined} /></label>
        <label>{t('settingsText.mode.longBreakDuration')}<input ref={inputRefs.longBreakMin} type="number" inputMode="numeric" value={draft.longBreakMin} min="1" max="60" onChange={(event) => update('longBreakMin', event.target.value)} aria-invalid={invalid && invalidField(draft) === 'longBreakMin'} aria-describedby={invalid && invalidField(draft) === 'longBreakMin' ? errorId : undefined} /></label>
        <label>{t('settingsText.mode.workSessions')}<input ref={inputRefs.cycles} type="number" inputMode="numeric" value={draft.cycles} min="1" max="10" onChange={(event) => update('cycles', event.target.value)} aria-invalid={invalid && invalidField(draft) === 'cycles'} aria-describedby={invalid && invalidField(draft) === 'cycles' ? errorId : undefined} /></label>
        {invalid && <p id={errorId} className={styles.error} role="alert">{t('composer.validPomodoro')}</p>}
        <div className={styles.actions}><button type="button" onClick={cancelCustom}>{t('common.cancel')}</button><button type="button" className={styles.apply} onClick={applyCustom}>{t('common.save')}</button></div>
      </fieldset>}
    </section>
  </Dropdown>;
}
