export const DOG_RULES = new Set(['dog', 'dog_morning']);
export const DOG_ON_TIME = 20_000;
export const DOG_LATE = 10_000;
export const DOG_VIOLATION = 50_000;
export const WALK_ON_TIME = 20_000;
export const WALK_VIOLATION = 50_000;
export const WASH_ON_TIME = 10_000;
export const WASH_VIOLATION = 20_000;
export const MONEY_RULES = {
  dog: { onTime: DOG_ON_TIME, late: DOG_LATE, violation: DOG_VIOLATION },
  dog_morning: { onTime: DOG_ON_TIME, late: DOG_LATE, violation: DOG_VIOLATION },
  walk_home: { onTime: WALK_ON_TIME, violation: WALK_VIOLATION },
  wash: { onTime: WASH_ON_TIME, violation: WASH_VIOLATION },
};
const DOG_DETAILS = 'Вовремя — минус 200 ₽ к остатку, с опозданием — минус 100 ₽, нарушение — плюс 500 ₽.';
const WALK_DETAILS = 'Выполнено вовремя — минус 200 ₽ к остатку, не выполнено — плюс 500 ₽.';

export function checkpointRules(day) {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  const result = [
    { key: 'clean', label: 'Посуда, стол и рабочая зона', details: 'После еды посуду мыть сразу; убрать стол и рабочую зону. Одна отметка за день.' },
    { key: 'wash', label: 'Помыться до 23:00', details: 'Закончить мыться не позднее 23:00. Выполнено вовремя — минус 100 ₽ к остатку, нарушение — плюс 200 ₽.' },
    { key: 'phone', label: 'Не разговаривать по телефону после 00:00', details: 'За ночь после указанной даты. При необходимости родитель отмечает нарушение утром.' },
  ];
  result.push({ key: 'dog', label: 'Вечерний выгул собак', details: `Выгул с 20:00 до 21:00. ${DOG_DETAILS}` });
  if (weekday === 6) {
    result.push({ key: 'dog_morning', label: 'Субботний утренний выгул', details: `Дополнительная прогулка утром; точное время не задано. ${DOG_DETAILS}` });
  }
  result.push({ key: 'walk_home', label: 'Приход домой с прогулки', details: WALK_DETAILS });
  if ([3, 4, 5].includes(weekday)) {
    result.push({ key: 'sister_school', label: 'Забрать сестру из школы', details: 'В среду, четверг и пятницу забрать сестру из школы. Время пока не задано.' });
  }
  return result;
}
