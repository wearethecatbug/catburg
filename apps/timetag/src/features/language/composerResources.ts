export const composerResources = {
  en: {
    composer: {
      taskOptions: 'Task options', closeOptions: "Hide options", alertWhenTimeUp: "Play a sound when time is up",
      continuePastZero: "Keep counting after 00:00", showOverdue: "Show time overdue", autoStart: "Start immediately",
      titleRequired: 'Enter a task title.', titleTooLong: 'A task title can contain at most {{max}} characters.', workspace: 'Workspace', pomodoroCycle_one: '{{count}} focus session', pomodoroCycle_other: '{{count}} focus sessions', chooseDateTime: 'Choose date and time', previousMonth: 'Previous month', nextMonth: 'Next month',
      time: 'Time', hour: 'Hour', minute: 'Minute', second: 'Second', enterLocalDateTime: 'Date and time', invalidLocal: "Check the date and time in your time zone.", clear: 'Clear', today: 'Today', apply: 'Apply', reminderMode: 'Reminder', destination: 'To: {{workspace}}', addStartsImmediately: 'The new task starts immediately.', addWithoutStarting: 'The new task is added without starting.', addStartsDeadline: 'The deadline countdown starts.', addAndStart: 'Add & start',
    },
  },
  ru: {
    composer: {
      taskOptions: 'Параметры задачи', closeOptions: "Свернуть параметры", alertWhenTimeUp: "Звук по окончании",
      continuePastZero: "Продолжать отсчёт после 00:00", showOverdue: "Показывать время просрочки", autoStart: "Запускать сразу",
      titleRequired: 'Введите название задачи.', titleTooLong: 'Название задачи должно содержать не более {{max}} символов.', workspace: 'Рабочее пространство', pomodoroCycle_one: '{{count}} рабочий интервал', pomodoroCycle_few: '{{count}} рабочих интервала', pomodoroCycle_many: '{{count}} рабочих интервалов', pomodoroCycle_other: '{{count}} рабочего интервала', chooseDateTime: 'Выберите дату и время', previousMonth: 'Предыдущий месяц', nextMonth: 'Следующий месяц',
      time: 'Время', hour: 'Час', minute: 'Минута', second: 'Секунда', enterLocalDateTime: 'Дата и время', invalidLocal: "Проверьте дату и время в вашем часовом поясе.", clear: 'Очистить', today: 'Сегодня', apply: 'Применить', reminderMode: 'Напоминание', destination: 'В: {{workspace}}', addStartsImmediately: 'Новая задача начнётся сразу.', addWithoutStarting: 'Новая задача добавится без запуска.', addStartsDeadline: 'Начнётся отсчёт до срока.', addAndStart: 'Добавить и запустить',
    },
  },
} as const;
