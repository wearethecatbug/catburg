'use client';

import {useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {catTasksThemes, isWarhammerTheme, useCatTasksTheme, type CatTasksTheme} from './CatTasksTheme';
import styles from './ThemeToggle.module.css';
import Image from 'next/image';
import type {V146Construction} from '@/app/_components/tasks/Browser TSX Components/header/v146/V146Header';

type ThemeToggleProps = {
    readonly construction: V146Construction;
    readonly onConstructionChange: (construction: V146Construction) => void;
    readonly motionEnabled: boolean;
    readonly onMotionEnabledChange: (enabled: boolean) => void;
    readonly host?: HTMLElement | null;
};

const themeIconSrc: Record<Exclude<CatTasksTheme, 'light' | 'dark'>, string> = {
    khorne: '/cattasks/themes/khorne/icon.svg',
    nurgle: '/cattasks/themes/nurgle/icon.svg',
    slaanesh: '/cattasks/themes/slaanesh/emblem.png',
    tzeentch: '/cattasks/themes/tzeentch/emblem.png',
};

export default function ThemeToggle({construction, onConstructionChange, motionEnabled, onMotionEnabledChange, host}: ThemeToggleProps) {
    const {theme, setTheme} = useCatTasksTheme();
    const [isOpen, setIsOpen] = useState(false);
    const shouldRestoreFocusRef = useRef(false);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const firstOptionRef = useRef<HTMLButtonElement>(null);
    const constructionOptionRef = useRef<HTMLButtonElement>(null);
    const pendingConstructionFocusRef = useRef<V146Construction | null>(null);
    const wasOpenRef = useRef(false);
    const isDark = theme === 'dark';
    const label = theme[0].toUpperCase() + theme.slice(1);

    useLayoutEffect(() => {
        if (isOpen) {
            const wasOpen = wasOpenRef.current;
            wasOpenRef.current = true;
            const pendingConstruction = pendingConstructionFocusRef.current;
            const hasReachedConstructionHost = Boolean(host) === (construction === 'industrial');
            if (pendingConstruction === construction && hasReachedConstructionHost) {
                constructionOptionRef.current?.focus();
                pendingConstructionFocusRef.current = null;
                return;
            }
            if (!wasOpen && !pendingConstruction) firstOptionRef.current?.focus();
            return;
        }
        wasOpenRef.current = false;
        if (!shouldRestoreFocusRef.current) return;
        const frame = requestAnimationFrame(() => {
            triggerRef.current?.focus();
            shouldRestoreFocusRef.current = false;
        });
        return () => cancelAnimationFrame(frame);
    }, [construction, host, isOpen]);

    const chooseTheme = (nextTheme: CatTasksTheme) => {
        const changesHost = construction === 'industrial' && (theme === 'tzeentch') !== (nextTheme === 'tzeentch');
        pendingConstructionFocusRef.current = null;
        setTheme(nextTheme);
        setIsOpen(false);
        shouldRestoreFocusRef.current = changesHost;
        if (!changesHost) triggerRef.current?.focus();
    };

    const openChooser = () => {
        if (isOpen) pendingConstructionFocusRef.current = null;
        setIsOpen(open => !open);
    };

    const chooseConstruction = (nextConstruction: V146Construction) => {
        const changesHost = theme === 'tzeentch' && (construction === 'industrial') !== (nextConstruction === 'industrial');
        if (changesHost) pendingConstructionFocusRef.current = nextConstruction;
        onConstructionChange(nextConstruction);
    };

    const closeChooser = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!isOpen || event.key !== 'Escape') return;
        event.preventDefault();
        pendingConstructionFocusRef.current = null;
        setIsOpen(false);
        shouldRestoreFocusRef.current = false;
        triggerRef.current?.focus();
    };

    const chooser: ReactNode = (
        <div className={styles.themeChooser} data-theme={theme} data-embedded={host ? 'true' : undefined} onKeyDown={closeChooser}>
            <button
                ref={triggerRef}
                type="button"
                className={styles.themeToggle}
                aria-label={`Choose theme (current: ${label})`}
                aria-expanded={isOpen}
                aria-controls="cattasks-theme-options"
                onClick={openChooser}
            >
                {isWarhammerTheme(theme) ? (
                    <Image src={themeIconSrc[theme]} alt="" aria-hidden="true" width={28} height={28} unoptimized/>
                ) : (
                    <>
                        <span className={styles.skyMark} aria-hidden="true">{isDark ? '☾' : '☀'}</span>
                        <Image src="/cattasks/capybara-theme-toggle.webp" alt="" aria-hidden="true" width={34} height={34} unoptimized/>
                    </>
                )}
            </button>
            {isOpen && (
                <div id="cattasks-theme-options" className={styles.themeOptions} role="group" aria-label="Appearance">
                    <div className={styles.themeChoices} role="group" aria-label="Themes">
                    {catTasksThemes.map((option, index) => {
                        const optionLabel = option[0].toUpperCase() + option.slice(1);
                        const isSelected = option === theme;
                        return (
                            <button
                                ref={index === 0 ? firstOptionRef : undefined}
                                type="button"
                                className={styles.themeOption}
                                aria-pressed={isSelected}
                                key={option}
                                onClick={() => chooseTheme(option)}
                            >
                                {isWarhammerTheme(option) ? <Image src={option === 'slaanesh' || option === 'tzeentch' ? `/cattasks/themes/${option}/icon.svg` : themeIconSrc[option]} alt="" aria-hidden="true" width={20} height={20} unoptimized/> : <span className={styles.optionMark} aria-hidden="true">{option === 'dark' ? '☾' : '☀'}</span>}
                                {optionLabel}
                            </button>
                        );
                    })}
                    </div>
                    {isWarhammerTheme(theme) && <div className={styles.constructionOptions} role="group" aria-label="Header construction">
                        {(['industrial', 'gothic', 'armor'] as const).map(option => <button ref={construction === option ? constructionOptionRef : undefined} type="button" className={styles.themeOption} aria-pressed={construction === option} key={option} onClick={() => chooseConstruction(option)}>{option[0].toUpperCase() + option.slice(1)}</button>)}
                    </div>}
                    <button type="button" className={styles.themeOption} aria-pressed={motionEnabled} onClick={() => onMotionEnabledChange(!motionEnabled)}>Motion</button>
                </div>
            )}
        </div>
    );

    return host ? createPortal(chooser, host) : chooser;
}
