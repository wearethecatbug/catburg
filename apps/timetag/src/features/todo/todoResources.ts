export const todoResources = {
  en: {
    navigation: 'To-do', addLabel: 'Add to-do', addPlaceholder: 'Add to-do', add: 'Add', blank: 'Enter a to-do before adding it.', tooLong: 'A to-do can contain at most {{max}} characters.', conflict: 'This to-do changed elsewhere. Copy your draft first, then cancel and reopen it to see the latest version.', openHeading: 'To do', completedCount: 'Completed · {{count}}', empty: 'No to-dos yet', emptyDescription: 'Add a small next step to keep it here.', allDone: 'Everything is completed', allDoneDescription: 'Completed items stay in your history.', actions: 'Actions for {{title}}', rename: 'Rename', remove: 'Delete', restore: 'Restore', save: 'Save', cancel: 'Cancel', editLabel: 'Rename {{title}}', deleted: 'To-do deleted', completedToast: 'To-do completed', restoredToast: 'To-do restored', renamedToast: 'To-do renamed', undo: 'Undo', completedList: 'Completed to-dos', openList: 'Open to-dos', toggle: 'Mark {{title}} as {{state}}', done: 'done', open: 'open', collapseCompleted: 'Collapse completed to-dos', expandCompleted: 'Expand completed to-dos',
  },
  ru: {
    navigation: 'Дела', addLabel: 'Добавить дело', addPlaceholder: 'Добавить дело…', add: 'Добавить', blank: 'Введите дело перед добавлением.', tooLong: 'Дело должно содержать не более {{max}} символов.', conflict: 'Этот пункт изменили в другой вкладке. Скопируйте черновик, нажмите «Отмена» и откройте пункт снова.', openHeading: 'Дела', completedCount: 'Готово · {{count}}', empty: 'Дел пока нет', emptyDescription: 'Добавьте небольшой следующий шаг.', allDone: 'Всё выполнено', allDoneDescription: 'Выполненные дела останутся в истории.', actions: 'Действия для {{title}}', rename: 'Переименовать', remove: 'Удалить', restore: 'Вернуть', save: 'Сохранить', cancel: 'Отмена', editLabel: 'Переименовать «{{title}}»', deleted: 'Дело удалено', completedToast: 'Дело выполнено', restoredToast: 'Дело возвращено', renamedToast: 'Дело переименовано', undo: 'Отменить', completedList: 'Выполненные дела', openList: 'Открытые дела', toggle: 'Отметить «{{title}}» как {{state}}', done: 'выполненное', open: 'открытое', collapseCompleted: 'Свернуть выполненные дела', expandCompleted: 'Развернуть выполненные дела',
  },
} as const;

export function todoText(language: string) {
  return todoResources[language.startsWith('ru') ? 'ru' : 'en'];
}
