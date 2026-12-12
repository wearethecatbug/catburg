import React from 'react';
import styles from './TimerControlToggle.module.css';

interface TimerControlToggleProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled?: boolean;
    label: string;
    description: string;
    ariaLabel: string;
}

export function TimerControlToggle({
    checked,
    onChange,
    disabled = false,
    label,
    description,
    ariaLabel,
}: TimerControlToggleProps) {
    return (
        <label
            className={`${styles.control} ${disabled ? styles.disabled : ''}`}
        >
            <input
                type="checkbox"
                checked={checked}
                onChange={(e) => onChange(e.target.checked)}
                disabled={disabled}
                className={styles.input}
                aria-label={ariaLabel}
            />
            <div className={styles.copy}>
                <span className={styles.label}>{label}</span>
                <div className={styles.description}>{description}</div>
            </div>
        </label>
    );
}

