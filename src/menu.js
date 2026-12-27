const day = { prompt: 'За какую дату?', type: 'date' };
const amount = { prompt: 'Введите сумму в рублях, например 1000 или 1000,50.', type: 'money' };
const name = { prompt: 'Введите название.' };
const clock = { prompt: 'Введите время в формате ЧЧ:ММ.', type: 'time' };
const days = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];

export const forms = {
  task: [{ ...day, prompt: 'К какому дню выполнить дело?' }, name, amount, { prompt: 'Введите условия выполнения.' }],
  earn: [day, amount],
  rule: [name, amount],
  violation: [day, { prompt: 'Выберите вид нарушения.', type: 'rule' }, { prompt: 'Сколько случаев?', type: 'quantity' }],
  threshold: [amount],
  normbad: [day],
  school: [{ prompt: 'Выберите день недели.', options: days.map((label, index) => [label, String(index + 1)]) }, clock],
  walk: [day, clock],
  undo: [{ prompt: 'Выберите запись для отмены.', type: 'undoEntry' }, { prompt: 'Укажите причину отмены.' }],
  return: [{ prompt: 'Выберите запись для доработки.', type: 'returnEntry' }, { prompt: 'Напишите, что нужно исправить.' }],
  late: [{ prompt: 'О каком возвращении сообщить?', options: [['Из школы', 'школа'], ['С прогулки', 'прогулка']] }, clock],
  stats: [{ ...day, prompt: 'Начало периода?' }, { ...day, prompt: 'Конец периода?' }],
};

export function sections(role) {
  const child = role === 'Лера';
  return {
    main: ['Главное меню', [
      ['Сводка и баланс', 'view:start'], ['Ежедневные чекпойнты', 'menu:checkpoints'],
      ['Работа асессором', 'menu:work'], ['Нарушения', 'menu:violations'],
      ['История', 'menu:history'],
    ]],
    checkpoints: ['Ежедневные чекпойнты', [
      ['Сегодня', 'view:checkpoints'], ['Вчера', 'view:checkpoints:yesterday'],
      ...(child ? [] : [['На подтверждении', 'view:review:checkpoint'], ['Зафиксировать нарушение', 'form:violation']]),
    ]],
    work: ['Работа асессором', child ? [
      ['4 часа выполнены', 'view:norm'], ['Моя норма сегодня', 'view:normStatus'],
    ] : [
      ['Норма сегодня', 'view:normStatus'], ['На подтверждении', 'view:review:norm'],
      ['Норма не выполнена (+1000 ₽)', 'form:normbad'],
      ...(role === 'Папа' ? [['Внести заработок', 'form:earn']] : []),
    ]],
    violations: ['Нарушения', [
      ...(child ? [] : [['Записать нарушение', 'form:violation'], ['Список нарушений', 'view:rules'],
        ['Добавить или изменить вид', 'form:rule'], ['Настроить дневной порог', 'form:threshold']]),
      ['Статистика за месяц', 'view:stats'], ['Выбрать период', 'form:stats'],
    ]],
    history: ['История', [
      ['Последние записи', 'view:history'], ...(child ? [] : [['Отменить запись', 'form:undo']]),
    ]],
  };
}
