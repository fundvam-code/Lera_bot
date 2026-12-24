export function checkpointRules(day) {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  const result = [
    { key: 'clean', label: 'Посуда, стол и рабочая зона', details: 'После еды посуду мыть сразу; убрать стол и рабочую зону. Одна отметка за день.' },
    { key: 'wash', label: 'Помыться до 23:00', details: 'Закончить мыться не позднее 23:00.' },
    { key: 'phone', label: 'Не разговаривать по телефону после 00:00', details: 'За ночь после указанной даты. При необходимости родитель отмечает нарушение утром.' },
  ];
  if (weekday >= 1 && weekday <= 5) {
    result.push({ key: 'dog', label: 'Вечерний выгул собак', details: 'Выгул с 20:00 до 21:00.' });
  }
  if (weekday === 6) {
    result.push({ key: 'dog_morning', label: 'Субботний утренний выгул', details: 'Дополнительная прогулка утром; точное время не задано.' });
  }
  if ([3, 4, 5].includes(weekday)) {
    result.push({ key: 'sister_school', label: 'Забрать сестру из школы', details: 'В среду, четверг и пятницу забрать сестру из школы. Время пока не задано.' });
  }
  return result;
}
