'use client';

import React from 'react';
import { IconBase, IconProps } from './IconBase';

export function ClockIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
    </IconBase>
  );
}

export function TimerIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="12" cy="14" r="8" strokeWidth={1.7} />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M10 2h4m-2 12 3-3" />
    </IconBase>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M10 7h9M5 17h9" />
      <circle cx="7" cy="7" r="3" strokeWidth={1.7} />
      <circle cx="17" cy="17" r="3" strokeWidth={1.7} />
    </IconBase>
  );
}

export function HeaderSettingsIcon(props: IconProps) {
  return (
    <IconBase {...props} viewBox="0 0 16 16">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M6.5 2h3l.4 1.6 1.1.63 1.6-.43 1.5 2.6-1.2 1.13v.94l1.2 1.13-1.5 2.6-1.6-.43-1.1.63L9.5 14h-3l-.4-1.6-1.1-.63-1.6.43-1.5-2.6 1.2-1.13v-.94L1.9 6.4l1.5-2.6 1.6.43 1.1-.63L6.5 2Z" />
      <circle cx="8" cy="8" r="2.1" strokeWidth={1.5} />
    </IconBase>
  );
}

export function MoreVerticalIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z" />
    </IconBase>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
    </IconBase>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
    </IconBase>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
    </IconBase>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
    </IconBase>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <IconBase {...props} fill="none" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M5 3v18l16-9L5 3Z" />
    </IconBase>
  );
}

export function PauseIcon(props: IconProps) {
  return (
    <IconBase {...props} fill="none" stroke="currentColor">
      <rect x="5" y="3" width="5" height="18" rx="1" strokeWidth={1.7} />
      <rect x="14" y="3" width="5" height="18" rx="1" strokeWidth={1.7} />
    </IconBase>
  );
}

export function RestartIcon(props: IconProps) {
  return (
    <IconBase {...props} fill="none" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.4} d="M21 14a9 8 0 1 1-9-8h8m-5.5-4L20 6l-5.5 4" />
    </IconBase>
  );
}

export function ArchiveIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M4 7h16v13H4V7Zm-1-3h18v3H3V4Zm6 7h6" />
    </IconBase>
  );
}

export function RestoreIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M4 10h16v10H4V10Zm-1-4h18v4H3V6Zm8 8a4 4 0 1 0 4-4" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="m15 8 1.5 2L19 8" />
    </IconBase>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="M4 7h16m-10 4v5m4-5v5M9 7l1-3h4l1 3m-9 0 1 13h10l1-13" />
    </IconBase>
  );
}

export interface PinIconProps extends IconProps {
  filled?: boolean;
  slashed?: boolean;
}

/** The familiar 35-degree task pin used by rows and the pinned-panel controls. */
export function PinIcon({ filled = false, slashed = false, ...props }: PinIconProps) {
  return (
    <IconBase {...props} fill="none">
      <g transform="rotate(35 12 12)">
        <path d="M12 15.5v6" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} />
        <path
          d="M8.5 3.5h7v2l-1.25 1.25v4l3.25 3.5v1.25h-11v-1.25l3.25-3.5v-4L8.5 5.5Z"
          fill={filled ? 'currentColor' : 'none'}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.8}
        />
      </g>
      {slashed && <path d="m3.5 3.5 17 17" strokeLinecap="round" strokeWidth={1.8} />}
    </IconBase>
  );
}

export function SortIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" />
    </IconBase>
  );
}

export function ListChecksIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.7} d="m3.5 7 2 2 3.5-4m3.5 2h8m-17 10 2 2 3.5-4m3.5 2h8" />
    </IconBase>
  );
}

/*!
 * Lucide Icons — square-dashed-mouse-pointer
 * ISC License
 * Copyright (c) 2026 Lucide Icons and Contributors
 *
 * Permission to use, copy, modify, and/or distribute this software for any
 * purpose with or without fee is hereby granted, provided that the above
 * copyright notice and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
 * MERCHANTABILITY. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL,
 * DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER
 * RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF
 * CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN
 * CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 */
export function SquareDashedMousePointerIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 3a2 2 0 0 0-2 2" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 3a2 2 0 0 1 2 2" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 21a2 2 0 0 1-2-2" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 3h1" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 21h2" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 3h1" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 9v1" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 9v2" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 14v1" />
    </IconBase>
  );
}

export function SlidersIcon(props: IconProps) {
  return (
    <IconBase {...props} viewBox="0 0 16 16">
      <path strokeLinecap="round" strokeWidth={1.5} d="M2 3.5h2m3 0h7M2 8h6m3 0h3M2 12.5h3m3 0h6" />
      <circle cx="5.5" cy="3.5" r="1.25" strokeWidth={1.5} />
      <circle cx="9.5" cy="8" r="1.25" strokeWidth={1.5} />
      <circle cx="6.5" cy="12.5" r="1.25" strokeWidth={1.5} />
    </IconBase>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16m-7 6h7" />
    </IconBase>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
    </IconBase>
  );
}

export function ClipboardIcon(props: IconProps) {
  return (
    <IconBase {...props} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
    </IconBase>
  );
}

export function PanelTopIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="4" y="4" width="16" height="16" rx="2" strokeWidth={1.7} />
      <path strokeLinecap="round" strokeWidth={1.7} d="M4 9h16" />
    </IconBase>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
    </IconBase>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.4 15.4A8.8 8.8 0 018.6 3.6 8.8 8.8 0 1020.4 15.4z" />
    </IconBase>
  );
}

export function MonitorIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 5h16v11H4V5Zm4 15h8m-4-4v4" />
    </IconBase>
  );
}

export function MuteIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" />
    </IconBase>
  );
}

export function VolumeIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 9a4 4 0 010 6m2.5-8.5a7.5 7.5 0 010 11" />
    </IconBase>
  );
}

export function BellIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
    </IconBase>
  );
}

export function UserIcon(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
    </IconBase>
  );
}

// ============================================================================
// Legacy icon implementations (kept from feature/timetag-refactor)
// ============================================================================

export function HourglassIconLegacy(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v2m0 4v2m6-10H6a1 1 0 00-1 1v2a1 1 0 001 1h1v2H6a1 1 0 00-1 1v2a1 1 0 001 1h12a1 1 0 001-1v-2a1 1 0 00-1-1h-1v-2h1a1 1 0 001-1V5a1 1 0 00-1-1z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8l2-2m0 4l-2 2m0 0l2 2m-2-2l-2-2" />
    </IconBase>
  );
}

export function CalendarIconLegacy(props: IconProps) {
  return (
    <IconBase {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h18M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 11h1m3 0h1m3 0h1m-7 4h1m3 0h1m3 0h1" />
    </IconBase>
  );
}

export function PomodoroIconLegacy(props: IconProps) {
  return (
    <IconBase {...props}>
      {/* Помидор - красная часть */}
      <circle cx="12" cy="14" r="7" stroke="currentColor" strokeWidth={2} fill="none" />
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 7C9.238 7 7 9.015 7 11.5c0 2.485 2.238 4.5 5 4.5s5-2.015 5-4.5C17 9.015 14.762 7 12 7z"
        fill="currentColor"
        opacity="0.2"
      />
      {/* Листики на помидоре */}
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={1.5}
        d="M11 6c-1 0-1.5-1-2-1.5M12 5c0.5-0.5 1-1.5 2-1.5M13 6c1 0 1.5-1 2-1.5"
        fill="currentColor"
      />
      {/* Белая середина помидора */}
      <circle cx="12" cy="14" r="3" fill="white" stroke="currentColor" strokeWidth={1.5} />
    </IconBase>
  );
}

// ============================================================================
// Redesigned icon implementations (from fix/timetag-build-error)
// ============================================================================

/**
 * HourglassIcon — for Duration mode
 */
export function HourglassIcon(props: IconProps) {
    return (
        <IconBase {...props}>
            <path
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
            {/* top + bottom caps */}
            <path d="M6.5 3h11" strokeWidth="1.8" />
            <path d="M6.5 21h11" strokeWidth="1.8" />

            {/* outer hourglass frame (outline only) */}
            <path
                d="M8.2 3
           c0 5 4 6.2 4 9
           s-4 4-4 9"
                strokeWidth="1.8"
            />
            <path
                d="M15.8 3
           c0 5-4 6.2-4 9
           s4 4 4 9"
                strokeWidth="1.8"
            />

            {/* pinch marker */}
            <path d="M11 12h2" strokeWidth="1.8" />

            {/* optional "sand" hint (still outline) */}
            <path d="M10.2 8.6h3.6" strokeWidth="1.4" opacity="0.65" />
            <path d="M10.2 15.4h3.6" strokeWidth="1.4" opacity="0.65" />
        </IconBase>
    );
}

/**
 * CalendarIcon — for Deadline mode
 */
export function CalendarIcon(props: IconProps) {
    return (
        <IconBase {...props}>
            <rect x="3" y="5" width="18" height="16" rx="2" strokeWidth={2} stroke="currentColor" fill="none" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 3v4M8 3v4M3 11h18" />
        </IconBase>
    );
}

/**
 * PomodoroIcon — tomato silhouette with band and small play-triangle + rays
 * - Filled icon (use fill="currentColor")
 */
export function PomodoroIcon(props: IconProps) {
    return (
        <IconBase  {...props}>
            <path
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            />
            {/* stem */}
            <path d="M12 1.8v2.2" strokeWidth="1.8" />

            {/* leaf crown (calyx) */}
            <path
                d="M12 4.1
           L13.1 5.7
           L15.3 5.0
           L14.1 6.9
           L16.2 8.0
           L13.8 8.2
           L14.6 10.2
           L12.9 9.2
           L12 10.7
           L11.1 9.2
           L9.4 10.2
           L10.2 8.2
           L7.8 8.0
           L9.9 6.9
           L8.7 5.0
           L10.9 5.7
           Z"
                strokeWidth="1.8"
            />

            {/* tomato body outline */}
            <path
                d="M12 6.8
           C7.8 6.8 4.6 9.3 4.2 12.9
           C3.7 17.1 6.8 21.6 12 21.6
           C17.2 21.6 20.3 17.1 19.8 12.9
           C19.4 9.3 16.2 6.8 12 6.8
           Z"
                strokeWidth="1.9"
            />
        </IconBase>
    );
}
