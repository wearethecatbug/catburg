import React from 'react';

interface NumberInputProps {
    id: string;
    label: string;
    value: string;
    onChange: (value: string) => void;
    min?: number;
    max?: number;
    ariaLabel: string;
}

export function NumberInput({
    id,
    label,
    value,
    onChange,
    min = 1,
    max,
    ariaLabel,
}: NumberInputProps) {
    return (
        <div className="flex flex-col">
            <label htmlFor={id} className="text-xs font-medium text-gray-700 mb-1">
                {label}
            </label>
            <input
                id={id}
                type="number"
                min={min}
                max={max}
                step={1}
                required
                value={value}
                onChange={(event) => onChange(event.target.value)}
                aria-label={ariaLabel}
            />
        </div>
    );
}

