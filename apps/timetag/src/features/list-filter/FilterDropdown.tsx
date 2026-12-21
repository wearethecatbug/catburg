"use client";

import React from "react";
import { CheckIcon, Checkbox, ChevronDownIcon, Dropdown, IconBase } from "@/shared";
import { ThemedSelect } from "@/shared/ui/ThemedSelect";
import { URGENCY_FILTER_OPTIONS } from "@/domain";
import { useTasks } from "@/store";
import type {
  TaskTimeBand,
  TimerMode,
  UrgencyLevel,
} from "@/domain/task.types";
import styles from "./FilterDropdown.module.css";
import { useTranslation } from "react-i18next";

function FunnelGlyph() {
  return (
    <IconBase className="!h-[18px] !w-[18px]" aria-hidden>
      <path d="M3.5 5h17L14 12.5V19l-4-2v-4.5Z" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
    </IconBase>
  );
}

function TimeLeftGlyph({ className }: { className?: string }) {
  return (
    <IconBase className={className} aria-hidden>
      <circle cx="12" cy="12" r="7" />
      <path d="M12 7v5l3.25 2" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
    </IconBase>
  );
}

function ReminderGlyph({ className }: { className?: string }) {
  return (
    <IconBase className={className} aria-hidden>
      <path d="M5 17c1.1-1.4 1.5-3.2 1.5-5.2V10a5.5 5.5 0 0 1 11 0v1.8c0 2 .4 3.8 1.5 5.2ZM9.5 20a2.8 2.8 0 0 0 5 0M12 2.5v2" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
    </IconBase>
  );
}

export const TASK_FILTERS_PANEL_ID = "timetag-task-filters";

const AR_WINDOWS = [5, 10, 30];

type FilterDisclosureProps = {
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  compact?: boolean;
};

type FilterSummary = {
  id: string;
  label: string;
  clear: () => void;
};

function stopEscape(
  event: React.KeyboardEvent<HTMLElement>,
  onClose: () => void,
) {
  if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  onClose();
}

function useFilterPresentation() {
  const tasks = useTasks();
  const { t } = useTranslation();
  const { state, setFilter } = tasks;
  const modeOptions: { id: TimerMode; label: string }[] = [
    { id: "duration", label: t("plannerText.duration") },
    { id: "pomodoro", label: t("plannerText.pomodoro") },
    { id: "deadline", label: t("plannerText.deadline") },
  ];
  const timeBandOptions: { value: TaskTimeBand; label: string; group?: string }[] = [
    { value: "any", label: t("plannerText.anyTimeLeft") },
    { value: "expired", label: t("plannerText.overdueExpired") },
    { value: "within15Minutes", label: t("plannerText.within15Short"), group: t("plannerText.minutesLeft") },
    { value: "withinHour", label: t("plannerText.withinHour"), group: t("plannerText.minutesLeft") },
    { value: "critical", label: t("plannerText.criticalTime"), group: t("plannerText.percentRemaining") },
    {
      value: "approachingCritical",
      label: t("plannerText.approachingCritical"),
      group: t("plannerText.percentRemaining"),
    },
  ];
  const summaries: FilterSummary[] = [];
  const resetUrgency = () =>
    setFilter({
      urgency: Object.fromEntries(
        URGENCY_FILTER_OPTIONS.map(({ id }) => [id, true]),
      ) as Record<UrgencyLevel, boolean>,
    });
  const resetModes = () =>
    setFilter({
      mode: Object.fromEntries(
        modeOptions.map(({ id }) => [id, false]),
      ) as Record<TimerMode, boolean>,
    });
  const hasRestrictedUrgency = !Object.values(state.filter.urgency).every(
    Boolean,
  );
  const selectedModes = modeOptions.filter(({ id }) => state.filter.mode[id]);
  const hasRestrictedModes =
    selectedModes.length > 0 && selectedModes.length < modeOptions.length;

  if (state.filter.timeBand && state.filter.timeBand !== "any") {
    summaries.push({
      id: "time",
      label:
        timeBandOptions.find((option) => option.value === state.filter.timeBand)
          ?.label ?? t("plannerText.urgency"),
      clear: () => setFilter({ timeBand: "any" }),
    });
  }
  if (state.filter.runningOnly)
    summaries.push({
      id: "running",
      label: t("plannerText.runningTimers"),
      clear: () => setFilter({ runningOnly: false }),
    });
  if (state.filter.hasDueDate)
    summaries.push({
      id: "due",
      label: t("plannerText.hasDueDate"),
      clear: () => setFilter({ hasDueDate: false }),
    });
  if (state.filter.hasReminders && state.filter.hasReminders !== "any")
    summaries.push({
      id: "reminders",
      label:
        state.filter.hasReminders === "yes"
          ? t("plannerText.hasReminders")
          : t("plannerText.noReminders"),
      clear: () => setFilter({ hasReminders: "any" }),
    });
  if (state.filter.approachingRed.enabled)
    summaries.push({
      id: "approaching",
      label: `${t("plannerText.approachingRed")} · ${t("plannerText.minutes", { count: state.filter.approachingRed.windowMinutes })}`,
      clear: () =>
        setFilter({
          approachingRed: { ...state.filter.approachingRed, enabled: false },
        }),
    });
  if (hasRestrictedUrgency)
    summaries.push({
      id: "urgency",
      label: t("plannerText.urgencyLevels"),
      clear: resetUrgency,
    });
  if (hasRestrictedModes)
    summaries.push({
      id: "modes",
      label: selectedModes.map((mode) => mode.label).join(", "),
      clear: resetModes,
    });

  return { ...tasks, t, modeOptions, selectedModes, timeBandOptions, summaries, resetModes };
}

export function useActiveFilterCount() {
  return useFilterPresentation().summaries.length;
}

export function FilterDropdown({
  isOpen,
  onToggle,
  onClose,
  triggerRef,
  compact = false,
}: FilterDisclosureProps) {
  const { t, summaries } = useFilterPresentation();
  const filterCount = summaries.length;
  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isOpen) stopEscape(event, onClose);
  };
  const caption = (
    <>
      <span>{t("plannerText.filter")}</span>
      <span className={styles.count} data-empty={filterCount === 0 || undefined} aria-hidden="true">
        {filterCount || ""}
      </span>
    </>
  );

  return (
    <button
      ref={triggerRef}
      type="button"
      onClick={onToggle}
      onKeyDown={handleKeyDown}
      aria-expanded={isOpen}
      aria-controls={!compact || isOpen ? TASK_FILTERS_PANEL_ID : undefined}
      aria-haspopup={compact ? "dialog" : undefined}
      aria-label={filterCount > 0 ? `${t("plannerText.filter")} ${filterCount}` : t("plannerText.filter")}
      className={`timetag-task-toolbar-control timetag-task-filter ${styles.filterTrigger}`}
      data-compact={compact || undefined}
      data-active={isOpen || undefined}
      data-filtered={filterCount > 0 || undefined}
    >
      <FunnelGlyph />
      {compact ? <span className={styles.compactCaption}>{caption}</span> : caption}
      {!compact && <ChevronDownIcon size="xs" className={styles.chevron} aria-hidden />}
    </button>
  );
}

type InlineFilterPanelProps = Omit<FilterDisclosureProps, "onToggle"> & { resultTotal: number; onShowTasks: () => void };

export function InlineFilterPanel({
  isOpen,
  resultTotal,
  onClose,
  onShowTasks,
  triggerRef,
  compact = false,
}: InlineFilterPanelProps) {
  const {
    state,
    setFilter,
    clearFilters,
    filteredTasks,
    t,
    modeOptions,
    selectedModes,
    timeBandOptions,
    summaries,
    resetModes,
  } = useFilterPresentation();
  const [isModeMenuOpen, setIsModeMenuOpen] = React.useState(false);
  const [isExtraFiltersOpen, setIsExtraFiltersOpen] = React.useState(false);
  const modeTriggerRef = React.useRef<HTMLButtonElement>(null);
  const timeLeftControlRef = React.useRef<HTMLDivElement>(null);
  const closeButtonRef = React.useRef<HTMLButtonElement>(null);
  const showTasksButtonRef = React.useRef<HTMLButtonElement>(null);
  const modeCount = selectedModes.length;
  const hasRestrictions = state.searchQuery.trim() !== '' || summaries.length > 0;
  const modesUnrestricted = modeCount === 0 || modeCount === modeOptions.length;
  const extraFilterCount = summaries.filter(
    ({ id }) =>
      id === "due" ||
      id === "reminders" ||
      id === "approaching" ||
      id === "urgency",
  ).length;
  const modeTriggerLabel = modesUnrestricted
    ? t("plannerText.allModes")
    : modeCount === 1
      ? selectedModes[0].label
      : t("plannerText.modeCount", { count: modeCount });
  const closeAndRestoreFocus = () => {
    onClose();
    if (!compact) requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const focusTimeLeftControl = () => {
    requestAnimationFrame(() => {
      timeLeftControlRef.current
        ?.querySelector<HTMLButtonElement>('[role="combobox"]:not(:disabled)')
        ?.focus();
    });
  };
  const toggleMode = (mode: TimerMode) =>
    setFilter({
      mode: Object.fromEntries(
        modeOptions.map(({ id }) => [
          id,
          modesUnrestricted ? id === mode : id === mode ? !state.filter.mode[id] : state.filter.mode[id],
        ]),
      ) as Record<TimerMode, boolean>,
    });
  const handleModeMenuItemKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Tab") {
      setIsModeMenuOpen(false);
      event.preventDefault();
      if (event.shiftKey) {
        requestAnimationFrame(() => closeButtonRef.current?.focus());
        return;
      }
      focusTimeLeftControl();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
    const items = Array.from(menu?.querySelectorAll<HTMLButtonElement>(':is([role="menuitem"], [role="menuitemcheckbox"]):not(:disabled):not([aria-disabled="true"])') ?? []);
    const index = items.indexOf(event.currentTarget);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };
  React.useEffect(() => {
    if (!isOpen) {
      setIsModeMenuOpen(false);
      setIsExtraFiltersOpen(false);
    }
  }, [isOpen]);
  return (
    <>
      <section
        id={TASK_FILTERS_PANEL_ID}
        aria-label={t("plannerText.filters")}
        hidden={!isOpen}
        className={styles.panel}
        data-compact={compact || undefined}
        onKeyDown={(event) => stopEscape(event, closeAndRestoreFocus)}
      >
        <header className={styles.header}>
          <div className={styles.headerCopy}>
            <h2>{t("toolbar.filter")}</h2>
            <p>{t("filter.appliesInstantly")}</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className={styles.closeButton}
            onClick={closeAndRestoreFocus}
            aria-label={t("filter.close")}
          >
            ×
          </button>
        </header>
        <div className={styles.quickControls}>
          <div className={`${styles.control} ${styles.modeControl}`}>
            <span>{t("plannerText.modes")}</span>
            <div onKeyDown={(event) => {
              if (event.key === "Tab" && isModeMenuOpen && event.target === modeTriggerRef.current) {
                setIsModeMenuOpen(false);
                return;
              }
              if (event.key === "Escape" && isModeMenuOpen && event.target === modeTriggerRef.current) {
                event.preventDefault();
                event.stopPropagation();
                setIsModeMenuOpen(false);
              }
            }}>
              <Dropdown
                className={styles.modeMenu}
                menuClassName={styles.modeMenuPopup}
                menuAriaLabel={t("plannerText.modes")}
                matchTriggerWidth
                triggerRef={modeTriggerRef}
                triggerAriaLabel={`${t("plannerText.modes")}: ${modeTriggerLabel}`}
                closeOnSelect={false}
                isOpen={isModeMenuOpen}
                onOpen={() => setIsModeMenuOpen(true)}
                onClose={() => setIsModeMenuOpen(false)}
                trigger={<><span>{modeTriggerLabel}</span><ChevronDownIcon className={isModeMenuOpen ? styles.modeChevronOpen : undefined} size="sm" aria-hidden /></>}
              >
                <button type="button" role="menuitem" data-active={modesUnrestricted || undefined} className={`${styles.modeMenuItem} ${styles.modeResetItem} timetag-menu-item`} onClick={resetModes} onKeyDown={handleModeMenuItemKeyDown}>
                  <span>{t("plannerText.allModes")}</span>
                  {modesUnrestricted && <CheckIcon className={styles.modeResetCheck} size="sm" aria-hidden />}
                </button>
                {modeOptions.map((mode) => (
                  <button key={mode.id} type="button" role="menuitemcheckbox" aria-checked={modesUnrestricted ? false : Boolean(state.filter.mode[mode.id])} className={`${styles.modeMenuItem} timetag-menu-item`} onClick={() => toggleMode(mode.id)} onKeyDown={handleModeMenuItemKeyDown}>
                    <span className={styles.modeMenuCheckbox}>
                      <CheckIcon className={styles.modeMenuCheck} size="sm" aria-hidden />
                    </span>
                    <span>{mode.label}</span>
                  </button>
                ))}
              </Dropdown>
            </div>
          </div>
          <div ref={timeLeftControlRef} className={`${styles.control} ${styles.timeLeftControl}`}>
            <span>{t("plannerText.timeLeftFilter")}</span>
            <ThemedSelect
              ariaLabel={t("plannerText.timeLeftFilter")}
              value={state.filter.timeBand ?? "any"}
              className={styles.timeLeftSelect}
              menuClassName={styles.timeLeftMenu}
              leadingIcon={<TimeLeftGlyph className={styles.timeLeftIcon} />}
              showSelectedCheck
              useSvgChevron
              viewportPositioned
              disabled={!isOpen}
              onValueChange={(value) =>
                setFilter({ timeBand: value as TaskTimeBand })
              }
              options={timeBandOptions}
            />
          </div>
          <div className={styles.checkRow}>
            <div className={styles.checkControl}>
              <Checkbox
                checked={Boolean(state.filter.runningOnly)}
                onChange={() =>
                  setFilter({ runningOnly: !state.filter.runningOnly })
                }
                label={t("plannerText.runningTimers")}
              />
            </div>
          </div>
        </div>

        <button
          type="button"
          className={styles.extraDisclosure}
          aria-expanded={isExtraFiltersOpen}
          aria-controls="timetag-extra-filters"
          onClick={() => setIsExtraFiltersOpen((open) => !open)}
        >
          <span>{t(isExtraFiltersOpen ? "filter.hideExtraFilters" : "filter.showExtraFilters")}</span>
          {!isExtraFiltersOpen && extraFilterCount > 0 && <span className={styles.count}>{extraFilterCount}</span>}
          <ChevronDownIcon className={isExtraFiltersOpen ? styles.modeChevronOpen : undefined} size="sm" aria-hidden />
        </button>
        {isExtraFiltersOpen && (
          <div id="timetag-extra-filters" className={styles.extraControls}>
            <div className={styles.extraPrimaryRow}>
              <div className={`${styles.control} ${styles.remindersControl}`}>
                <span>{t("filter.reminders")}</span>
                <ThemedSelect
                  ariaLabel={t("filter.reminders")}
                  value={state.filter.hasReminders ?? "any"}
                  className={styles.remindersSelect}
                  menuClassName={styles.remindersMenu}
                  leadingIcon={<ReminderGlyph className={styles.reminderIcon} />}
                  showSelectedCheck
                  useSvgChevron
                  viewportPositioned
                  disabled={!isExtraFiltersOpen}
                  onValueChange={(value) =>
                    setFilter({ hasReminders: value as "any" | "yes" | "no" })
                  }
                  options={[
                    { value: "any", label: t("filter.anyReminders") },
                    { value: "yes", label: t("filter.hasReminders") },
                    { value: "no", label: t("filter.noReminders") },
                  ]}
                />
              </div>
              <div className={styles.checkControl}>
                <Checkbox
                  checked={Boolean(state.filter.hasDueDate)}
                  onChange={() =>
                    setFilter({ hasDueDate: !state.filter.hasDueDate })
                  }
                  label={t("plannerText.hasDueDate")}
                />
              </div>
            </div>
            <div className={styles.forecastRow}>
              <div className={styles.checkControl}>
                <Checkbox
                  checked={state.filter.approachingRed.enabled}
                  onChange={() =>
                    setFilter({
                      approachingRed: {
                        ...state.filter.approachingRed,
                        enabled: !state.filter.approachingRed.enabled,
                      },
                    })
                  }
                  label={t("plannerText.approachingRed")}
                />
              </div>
              {state.filter.approachingRed.enabled && (
                <div className={`${styles.windowControl} ${styles.forecastWindow}`}>
                  <span>{t("plannerText.forecastWindow")}</span>
                  <ThemedSelect
                    ariaLabel={t("plannerText.forecastWindow")}
                    value={String(state.filter.approachingRed.windowMinutes)}
                    onValueChange={(value) =>
                      setFilter({
                        approachingRed: {
                          ...state.filter.approachingRed,
                          windowMinutes: Number(value),
                        },
                      })
                    }
                    options={AR_WINDOWS.map((minutes) => ({
                      value: String(minutes),
                      label: t("plannerText.minutes", { count: minutes }),
                    }))}
                  />
                </div>
              )}
            </div>
          </div>
        )}
        <footer className={styles.footer}>
          {isOpen && (compact || hasRestrictions) && <span role="status">{t(compact ? "mobileDock.results" : "filter.matchingTasks", { matching: filteredTasks.length, total: resultTotal })}</span>}
          <div className={styles.footerActions}>
            <button
              type="button"
              onClick={() => {
                clearFilters();
                requestAnimationFrame(() => showTasksButtonRef.current?.focus({ preventScroll: true }));
              }}
              className={styles.resetButton}
              disabled={summaries.length === 0}
            >
              {t("filter.reset")}
            </button>
            <button
              ref={showTasksButtonRef}
              type="button"
              onClick={onShowTasks}
              className={styles.showTasksButton}
            >
              {t(compact ? "mobileDock.showTasks" : "filter.showTasks", { count: filteredTasks.length })}
            </button>
          </div>
        </footer>
      </section>
      {!isOpen && summaries.length > 0 && (
        <div
          className={styles.summary}
          role="group"
          aria-label={t("plannerText.filters")}
        >
          {summaries.map((summary) => (
            <button
              key={summary.id}
              type="button"
              className={styles.summaryChip}
              onClick={() => {
                summary.clear();
                requestAnimationFrame(() => triggerRef.current?.focus());
              }}
              aria-label={`${t("plannerText.remove")} ${summary.label}`}
            >
              <span>{summary.label}</span>
              <span aria-hidden="true">×</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
