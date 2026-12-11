export const sectionsNavigationResources = {
  en: {
    navigationLabel: 'Planner sections',
    tasks: 'Tasks',
    taskControls: 'Task controls',
  },
  ru: {
    navigationLabel: 'Разделы планировщика',
    tasks: 'Задачи',
    taskControls: 'Управление задачами',
  },
} as const;

export function sectionsNavigationText(language: string) {
  return language.toLowerCase().startsWith('ru')
    ? sectionsNavigationResources.ru
    : sectionsNavigationResources.en;
}
