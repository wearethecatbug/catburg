'use client';
import React from 'react';
import styles from './MainBtnShowSolution.module.css';
import {combineClassNames} from "@/app/_components/tasks/shared/utils/combineClassNames";

export type MainBtnShowSolutionProps = {
    readonly className?: string;
    readonly isActive: boolean;      // true, когда показано решение
    readonly isDisabled: boolean;    // true, когда задача не выбрана
    readonly onClick: () => void;
};

export default function MainBtnShowSolution({
                                                className,
                                                isActive,
                                                isDisabled,
                                                onClick,
                                            }: MainBtnShowSolutionProps) {
    const getBtnClassName = combineClassNames(
        styles.btnSolution,
        isActive && styles.active,
        isDisabled && styles.disabled,
        className,
    );

    return (
        <button
            type="button"
            className={getBtnClassName}
            onClick={onClick}
            disabled={isDisabled}
            aria-pressed={isActive}
            aria-label="Reveal solution"
        >
            <span>Reveal solution</span>
        </button>
    );
}
