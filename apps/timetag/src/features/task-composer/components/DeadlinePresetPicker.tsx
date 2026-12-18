'use client';

import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarIcon, ChevronDownIcon } from '@/shared/icons';
import { deadlinePresetLabel } from '@/features/language/presetLabels';
import { Dropdown } from '@/shared/ui';
import { DateTimePicker } from '@/shared/ui/date-time/DateTimePicker';
import type { DeadlinePreset, DeadlinePresetId } from '@/domain/timer.presets';
import { useRegionalPreferences } from '@/features/settings/useRegionalPreferences';
import styles from './DeadlinePresetPicker.module.css';

interface Props {
  value: string;
  presetId: DeadlinePresetId;
  presetLabel: string;
  /** The composer owns selection origin so a reset cannot leave stale local Custom state. */
  customSelected: boolean;
  presets: readonly DeadlinePreset[];
  invalid?: boolean;
  describedBy?: string;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  onPresetSelect: (preset: DeadlinePreset) => void;
  onCustomChange: (value: string) => void;
}

function summary(value: string, t: (key: string, options?: Record<string, unknown>) => string, language: string) {
  const parsed = /^\d{4}-(\d{2})-(\d{2})T(\d{2}:\d{2})/.exec(value);
  if (!parsed) return t('timer.customDateTime');
  const [, month, day, time] = parsed;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  const tomorrowKey = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  const dateKey = value.slice(0, 10);
  if (dateKey === today) return `${t('common.today')}, ${time}`;
  if (dateKey === tomorrowKey) return `${t('common.tomorrow')}, ${time}`;
  return new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric' }).format(new Date(Number(value.slice(0, 4)), Number(month) - 1, Number(day))) + `, ${time}`;
}

/** Keeps exact deadline selection inside the preset workflow, separate from task Options. */
export function DeadlinePresetPicker({ value, presetId, presetLabel, customSelected, presets, invalid, describedBy, triggerRef: externalTriggerRef, onPresetSelect, onCustomChange }: Props) {
  const { t, i18n } = useTranslation();
  const { weekStart } = useRegionalPreferences();
  const [open, setOpen] = useState(false);
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const customActionRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? localTriggerRef;
  const pickerId = 'task-deadline-date-time';
  const choosePreset = (preset: DeadlinePreset) => { setCustomEditorOpen(false); onPresetSelect(preset); setOpen(false); requestAnimationFrame(() => triggerRef.current?.focus()); };
  const closeDateEditor = () => {
    setCustomEditorOpen(false);
    requestAnimationFrame(() => customActionRef.current?.focus());
  };
  const managePresets = () => {
    setCustomEditorOpen(false);
    setOpen(false);
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('timetag:open-settings', {
      detail: { section: 'timer', tab: 'presets', presetMode: 'deadline', returnFocusTo: triggerRef.current },
    })));
  };
  const selectedPreset = presets.find((preset) => preset.id === presetId);
  const currentLabel = value ? summary(value, t, i18n.resolvedLanguage ?? i18n.language) : (customSelected ? t('timer.customDateTime') : selectedPreset ? deadlinePresetLabel(t, selectedPreset) : presetLabel);
  const pickerLabels = {
    chooseDateTime: t('composer.chooseDateTime'), previousMonth: t('composer.previousMonth'), nextMonth: t('composer.nextMonth'),
    time: t('composer.time'), hour: t('composer.hour'), minute: t('composer.minute'), second: t('composer.second'),
    enterLocalDateTime: t('composer.enterLocalDateTime'), invalidLocal: t('composer.invalidLocal'), clear: t('composer.clear'), today: t('composer.today'), apply: t('composer.apply'),
  };

  return <Dropdown triggerRef={triggerRef} triggerAriaLabel={`${t('timer.deadline')}: ${currentLabel}`} triggerDescribedBy={invalid ? describedBy : undefined} className={styles.dropdown} menuClassName={styles.menu} closeOnSelect={false} dialogLabel={t('timer.deadline')} isOpen={open} onOpen={() => { setCustomEditorOpen(false); setOpen(true); }} onClose={() => { setCustomEditorOpen(false); setOpen(false); }} trigger={<><CalendarIcon size="sm" aria-hidden /><span className={styles.label} aria-hidden>{currentLabel}</span><ChevronDownIcon size="xs" aria-hidden /></>}>
    <section className={styles.panel} aria-label={t('timer.deadline')} onKeyDown={(event) => {
      if (event.key === 'Escape' && customEditorOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeDateEditor();
      }
    }}>
      <header><h2>{t('timer.deadline')}</h2><p>{t('timer.chooseDeadline')}</p></header>
      <div className={styles.presets} role="group" aria-label={t('timer.deadlinePresets')}>
        {presets.map((preset) => <button key={preset.id} type="button" aria-pressed={!customSelected && preset.id === presetId} className={!customSelected && preset.id === presetId ? styles.selected : undefined} onClick={() => choosePreset(preset)}>{deadlinePresetLabel(t, preset)}</button>)}
      </div>
      <div className={styles.more}>
        <button ref={customActionRef} type="button" className={customSelected ? styles.customActive : undefined} aria-pressed={customSelected} aria-expanded={customEditorOpen} onClick={() => setCustomEditorOpen(true)}>{t('timer.customDateTime')}</button>
        <button type="button" onClick={managePresets}>{t('timerPresets.manageDeadlinePresets')}</button>
      </div>
      {customEditorOpen && <DateTimePicker id={pickerId} label={t('timer.deadlineDateTime')} value={value} onChange={onCustomChange} invalid={invalid} describedBy={describedBy} required precision="second" localizedManualDate inline applyLabel={t('timer.applyDeadline')} labels={pickerLabels} open onOpenChange={(next) => { if (!next) closeDateEditor(); }} onRequestClose={closeDateEditor} weekStart={weekStart} />}
    </section>
  </Dropdown>;
}
