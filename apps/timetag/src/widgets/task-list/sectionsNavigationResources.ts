export const sectionsNavigationResources = {
  en: {
    navigationLabel: 'Planner sections',
    tasks: 'Tasks',
    todos: 'To-do',
    taskControls: 'Task controls',
  },
  ru: {
    navigationLabel: 'Разделы планировщика',
    tasks: 'Задачи',
    todos: 'Дела',
    taskControls: 'Управление задачами',
  },
} as const;

export function sectionsNavigationText(language: string) {
  return language.toLowerCase().startsWith('ru')
    ? sectionsNavigationResources.ru
    : sectionsNavigationResources.en;
}
