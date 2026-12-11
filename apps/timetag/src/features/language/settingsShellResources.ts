/** Copy that belongs to the Settings page frame, separate from section controls. */
export const settingsShellResources = {
  en: {
    settingsShell: {
      backToPlanner: "Back to tasks",
      close: 'Close settings',
      deviceOnly: 'Preferences on this device',
      section: 'Settings section',
      intro: {
        appearance: "Choose a theme and task spacing.",
        general: "Choose your language and defaults for new tasks.",
        timer: "Choose how timers start and which presets appear.",
        notifications: 'Choose which alerts TimeTag can show for you.',
        audio: 'Manage sounds played by TimeTag on this device.',
        data: 'Back up, restore, or clear planner data on this device.',
        workspaces: "Create lists for work, home and other tasks.",
        profile: "Manage your TimeTag account and sign-in settings.",
      },
    },
  },
  ru: {
    settingsShell: {
      backToPlanner: "К задачам",
      close: 'Закрыть настройки',
      deviceOnly: 'Настройки на этом устройстве',
      section: 'Раздел настроек',
      intro: {
        appearance: "Выберите тему и расстояние между задачами.",
        general: "Выберите язык интерфейса и настройки для новых задач.",
        timer: "Настройте запуск таймеров и быстрый выбор времени.",
        notifications: 'Выберите уведомления, которые может показывать TimeTag.',
        audio: 'Управляйте звуками TimeTag на этом устройстве.',
        data: 'Создавайте копии, восстанавливайте или очищайте данные на этом устройстве.',
        workspaces: "Создавайте списки для работы, дома и других дел.",
        profile: "Управляйте аккаунтом TimeTag и настройками входа.",
      },
    },
  },
} as const;
