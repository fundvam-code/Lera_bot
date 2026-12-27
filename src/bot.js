import { DatabaseSync } from 'node:sqlite';
import { calculate, money } from './accounting.js';
import { forms, sections } from './menu.js';
import { checkpointRules, MONEY_RULES, DOG_ON_TIME, DOG_LATE, DOG_VIOLATION, WALK_ON_TIME, WALK_VIOLATION, WASH_ON_TIME, WASH_VIOLATION } from './checkpoints.js';

const { BOT_TOKEN, LERA_ID, MOM_ID, DAD_ID, TIME_ZONE = 'Europe/Moscow' } = process.env;
if (!/^\d+:[\w-]+$/.test(BOT_TOKEN ?? '')) throw new Error('Заполните BOT_TOKEN в .env.');
const members = [[LERA_ID, 'Лера'], [MOM_ID, 'Мама'], [DAD_ID, 'Папа']].filter(([id]) => id);
const roles = new Map(members);
if (members.some(([id]) => !/^\d+$/.test(id)) || roles.size !== members.length) {
  throw new Error('Telegram ID должны быть числами и не должны повторяться.');
}
if (roles.size < 3) console.log(`Настроено аккаунтов: ${roles.size} из 3. Остальные могут узнать свой ID командой /id.`);
const parents = [MOM_ID, DAD_ID].filter(Boolean);
const family = [LERA_ID, ...parents];
const ARRIVAL_ON_TIME = 20_000;
const ARRIVAL_LATE = 50_000;
const NORM_PENALTY = 100_000;
const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: TIME_ZONE, dateStyle: 'short', timeStyle: 'short' });
const rub = value => `${value < 0 ? '−' : ''}${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(Math.abs(value) / 100)} ₽`;
const effectText = delta => delta < 0 ? `Списано ${rub(-delta)}` : delta > 0 ? `Добавлено ${rub(delta)}` : 'Без изменения остатка';
const today = () => formatter.format(new Date()).slice(0, 10);
const clock = () => formatter.format(new Date()).slice(-5);
const weekday = day => new Date(`${day}T12:00:00Z`).getUTCDay() || 7;
const db = new DatabaseSync(process.env.BOT_DB_PATH || 'lera.sqlite');
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, day TEXT NOT NULL, label TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '', amount INTEGER NOT NULL DEFAULT 0,
    quantity INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, author TEXT NOT NULL,
    reviewer TEXT, completed_day TEXT, source INTEGER UNIQUE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS norm_per_day ON entries(day)
    WHERE kind = 'norm' AND status IN ('pending', 'accepted');
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS violations (name TEXT PRIMARY KEY, amount INTEGER NOT NULL, warned INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS daily_checkpoints (
    day TEXT NOT NULL, rule TEXT NOT NULL, entry_id INTEGER NOT NULL UNIQUE,
    PRIMARY KEY (day, rule)
  );
`);
if (!db.prepare('PRAGMA table_info(violations)').all().some(column => column.name === 'warned')) {
  db.exec('ALTER TABLE violations ADD COLUMN warned INTEGER NOT NULL DEFAULT 0');
}

function ensureCheckpoints(day) {
  for (const rule of checkpointRules(day)) {
    const existing = db.prepare('SELECT entry_id FROM daily_checkpoints WHERE day = ? AND rule = ?').get(day, rule.key);
    if (existing) {
      db.prepare(`UPDATE entries SET label = ?, body = ? WHERE id = ? AND kind = 'checkpoint'
        AND (label <> ? OR body <> ?)`).run(rule.label, rule.details, existing.entry_id, rule.label, rule.details);
      continue;
    }
    db.exec('BEGIN');
    try {
      const entry = db.prepare(`INSERT INTO entries
        (kind, day, label, body, status, author) VALUES ('checkpoint', ?, ?, ?, 'assigned', 'system') RETURNING id`)
        .get(day, rule.label, rule.details);
      db.prepare('INSERT INTO daily_checkpoints VALUES (?, ?, ?)').run(day, rule.key, entry.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

function setting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

function set(key, value) {
  db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function date(value) {
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '') || !Number.isFinite(+parsed) ||
      parsed.toISOString().slice(0, 10) !== value) {
    throw new Error('Укажите дату в формате ГГГГ-ММ-ДД.');
  }
  return value;
}

function time(value) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value ?? '')) throw new Error('Укажите время ЧЧ:ММ.');
  return value;
}

function required(value, example) {
  if (!value) throw new Error(`Пример: ${example}`);
  return value;
}

function number(value) {
  if (!/^[1-9]\d{0,5}$/.test(value ?? '')) throw new Error('Укажите целое положительное число.');
  return Number(value);
}

function add(update, actor, kind, day, label, { body = '', amount = 0, quantity = 1, status = 'accepted' } = {}) {
  return db.prepare(`INSERT INTO entries (kind, day, label, body, amount, quantity, status, author, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source) DO NOTHING RETURNING id`)
    .get(kind, day, label, body, amount, quantity, status, actor, update);
}

function change(entry, actor, status, allowed, note = '', completedDay = entry.completed_day) {
  if (!allowed.includes(entry.status)) throw new Error(`Запись уже обработана: ${statusName(entry.status)}.`);
  db.exec('BEGIN');
  try {
    const result = db.prepare('UPDATE entries SET status = ?, reviewer = ?, completed_day = ? WHERE id = ? AND status = ?')
      .run(status, actor, completedDay, entry.id, entry.status);
    if (!result.changes) throw new Error('Запись уже изменилась.');
    db.prepare('INSERT INTO audit (entry_id, actor, action, note) VALUES (?, ?, ?, ?)')
      .run(entry.id, actor, status, note);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function getEntry(id) {
  const entry = db.prepare('SELECT * FROM entries WHERE id = ?').get(number(String(id)));
  if (!entry) throw new Error('Запись не найдена.');
  return entry;
}

function checkpointRule(entryId) {
  return db.prepare('SELECT rule FROM daily_checkpoints WHERE entry_id = ?').get(entryId)?.rule;
}

function isMoneyCheckpoint(entry) {
  return entry.kind === 'checkpoint' && Boolean(MONEY_RULES[checkpointRule(entry.id)]);
}

function checkpointStatusName(entry, rule = checkpointRule(entry.id)) {
  const money = entry.kind === 'checkpoint' ? MONEY_RULES[rule] : undefined;
  if (money) {
    if (entry.status === 'accepted') return `выполнено вовремя (−${rub(money.onTime)} к остатку)`;
    if (entry.status === 'late' && money.late) return `выполнено с опозданием (−${rub(money.late)} к остатку)`;
    if (entry.status === 'violated') {
      return `${rule === 'walk_home' ? 'не выполнено' : 'нарушено'} (+${rub(money.violation)} к остатку)`;
    }
  }
  return statusName(entry.status);
}

function ledger() {
  const regular = db.prepare(`SELECT kind, coalesce(completed_day, day) AS day, amount, quantity
    FROM entries WHERE status = 'accepted' AND kind IN ('chore', 'earnings', 'violation')`).all();
  const moneyEntries = db.prepare(`SELECT entries.day, entries.status, daily_checkpoints.rule
    FROM entries INNER JOIN daily_checkpoints ON daily_checkpoints.entry_id = entries.id
    WHERE entries.status IN ('accepted', 'late', 'violated')`).all();
  const checkpointEffects = moneyEntries.map(row => {
    const money = MONEY_RULES[row.rule];
    if (!money) return null;
    return row.status === 'violated'
      ? { kind: 'violation', day: row.day, amount: money.violation, quantity: 1 }
      : { kind: 'reward', day: row.day, amount: row.status === 'accepted' ? money.onTime : money.late, quantity: 1 };
  }).filter(Boolean);
  const arrivals = db.prepare(`SELECT coalesce(completed_day, day) AS day, amount
    FROM entries WHERE status = 'accepted' AND kind = 'arrival' AND amount <> 0`).all();
  const arrivalEffects = arrivals.map(row => row.amount > 0
    ? { kind: 'violation', day: row.day, amount: row.amount, quantity: 1 }
    : { kind: 'reward', day: row.day, amount: -row.amount, quantity: 1 });
  const normViolations = db.prepare("SELECT day FROM entries WHERE kind = 'norm' AND status = 'violated'").all()
    .map(row => ({ kind: 'violation', day: row.day, amount: NORM_PENALTY, quantity: 1 }));
  return calculate([...regular, ...checkpointEffects, ...arrivalEffects, ...normViolations], Number(setting('threshold') ?? 100000));
}

function statusName(status) {
  return {
    assigned: 'назначено', pending: 'на подтверждении', accepted: 'подтверждено',
    returned: 'на доработке', cancelled: 'отменено', violated: 'нарушено',
    skipped: 'сегодня не надо', late: 'выполнено с опозданием', warning: 'предупреждение',
  }[status];
}

function normStatusName(status) {
  if (status === 'accepted') return 'выполнена';
  if (status === 'violated') return `не выполнена (+${rub(NORM_PENALTY)} к остатку)`;
  return status ? statusName(status) : 'ещё не отмечена';
}

async function api(method, payload = {}, timeout = 15_000) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  if (!data.ok) throw new Error(`${method}: ${data.description}`);
  return data.result;
}

function send(id, text, buttons) {
  return api('sendMessage', {
    chat_id: id,
    text: text.slice(0, 4000),
    ...(buttons && { reply_markup: { inline_keyboard: buttons } }),
  });
}

const button = (text, callback_data) => ({ text, callback_data });

function navigation(section) {
  return [[button('Назад', `menu:${section}`), button('Главное меню', 'menu:main')]];
}

function menu(actor, role, section = 'main', text) {
  const page = sections(role)[section];
  if (!page) throw new Error('Раздел не найден.');
  const [title, actions] = page;
  const rows = actions.map(([label, action]) => [button(label, `${action}:${section}`)]);
  if (section !== 'main') rows.push([button('Назад', 'menu:main'), button('Главное меню', 'menu:main')]);
  return send(actor, text ?? title, rows);
}

function draft(actor) {
  return JSON.parse(setting(`draft:${actor}`) ?? 'null');
}

function saveDraft(actor, data) {
  set(`draft:${actor}`, JSON.stringify(data));
}

function previousDay(day) {
  const value = new Date(`${day}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function fieldOptions(field, role) {
  if (field.type === 'date') return [['Сегодня', today()], ['Вчера', previousDay(today())]];
  if (field.type === 'quantity') return [1, 2, 3, 5, 10].map(value => [String(value), String(value)]);
  if (field.type === 'rule') {
    return db.prepare('SELECT name FROM violations ORDER BY name').all().map(row => [row.name, row.name]);
  }
  if (field.type === 'undoEntry' || field.type === 'returnEntry') {
    const rows = db.prepare(`SELECT id, day, label FROM entries WHERE
      (status = ? OR (status = 'violated' AND kind = 'norm'))
      AND (? = 'Папа' OR kind <> 'earnings') ORDER BY id DESC`).all(
      field.type === 'undoEntry' ? 'accepted' : 'pending', role);
    return rows.map(row => [`№${row.id} · ${row.day} · ${row.label}`, String(row.id)]);
  }
  return field.options ?? [];
}

function askField(actor, data, error) {
  const field = forms[data.name][data.values.length];
  const options = fieldOptions(field, roles.get(actor));
  const page = Math.min(data.page ?? 0, Math.max(0, Math.ceil(options.length / 8) - 1));
  const offset = page * 8;
  data = { ...data, page, options: options.slice(offset, offset + 8).map(([, value]) => value) };
  saveDraft(actor, data);
  const buttons = options.slice(offset, offset + 8).map(([label], index) =>
    [button(label.slice(0, 60), `pick:${data.version}:${data.values.length}:${page}:${index}`)]);
  const pagination = [];
  if (page > 0) pagination.push(button('Предыдущие', `page:${data.version}:${data.values.length}:${page - 1}`));
  if (offset + 8 < options.length) pagination.push(button('Следующие', `page:${data.version}:${data.values.length}:${page + 1}`));
  if (pagination.length) buttons.push(pagination);
  buttons.push(...navigation(data.section));
  const hint = field.type === 'date' ? '\nДругую дату можно ввести как ГГГГ-ММ-ДД.' :
    field.type === 'quantity' ? '\nДругое количество можно ввести числом.' : '';
  return send(actor, `${error ? `${error}\n\n` : ''}${field.prompt}${hint}` +
    (!options.length && ['rule', 'undoEntry', 'returnEntry'].includes(field.type) ? '\nПодходящих записей нет.' : ''), buttons);
}

function checkField(field, value) {
  if (!value || value.length > 500) throw new Error('Введите от 1 до 500 символов.');
  switch (field.type) {
    case 'date': date(value); break;
    case 'money': money(value); break;
    case 'time': time(value); break;
    case 'quantity':
    case 'undoEntry':
    case 'returnEntry': number(value); break;
    case 'rule':
      if (!db.prepare('SELECT name FROM violations WHERE name = ?').get(value)) throw new Error('Выберите нарушение из списка.');
      break;
    default:
      if (field.options && !field.options.some(([, option]) => option === value)) throw new Error('Выберите вариант кнопкой.');
  }
}

async function formValue(update, actor, role, data, value) {
  try {
    checkField(forms[data.name][data.values.length], value);
    const next = { ...data, values: [...data.values, value], page: 0 };
    if (next.values.length < forms[data.name].length) return askField(actor, next);
    await command(update, actor, role, data.name, next.values);
    saveDraft(actor, null);
    return menu(actor, role, data.section);
  } catch (error) {
    return askField(actor, data, error.message);
  }
}

async function notify(recipients, text, buttons) {
  const results = await Promise.allSettled(recipients.filter(Boolean).map(id => send(id, text, buttons)));
  return results.filter(result => result.status === 'rejected').length;
}

function reviewButtons(id, { late = false, norm = false } = {}) {
  if (late) return [
    [button('Подтвердить', `ok:${id}`), button('Выполнено с опозданием', `cplate:${id}`)],
    [button('Вернуть', `redo:${id}`)],
  ];
  if (norm) return [
    [button('Подтвердить', `ok:${id}`), button('Не выполнена (+1000 ₽)', `norbad:${id}`)],
    [button('Вернуть', `redo:${id}`)],
  ];
  return [[button('Подтвердить', `ok:${id}`), button('Вернуть', `redo:${id}`)]];
}

async function submit(actor, entry) {
  if (entry.kind !== 'chore') throw new Error('Этой кнопкой отмечаются домашние дела.');
  change(entry, actor, 'pending', ['assigned', 'returned'], '', today());
  const misses = await notify(parents, `Лера отметила дело №${entry.id}: ${entry.label}`, reviewButtons(entry.id));
  return `Дело отправлено на подтверждение.${misses ? ' Не все родители получили уведомление; запись видна в /review.' : ''}`;
}

async function notifyStatus(actor, entry, status, before, buttons, footer = '') {
  const balance = ledger().balance;
  const delta = balance - before;
  const kind = entry.kind === 'norm' ? 'Норма' : 'Чекпойнт';
  const label = entry.kind === 'norm' ? normStatusName(status)
    : entry.kind === 'checkpoint' && status === 'violated' && checkpointRule(entry.id) === 'walk_home'
      ? 'не выполнено' : statusName(status);
  const text = `№${entry.id} · ${kind} за ${entry.day}: ${entry.label}\n` +
    `Статус: ${label}\n${effectText(delta)}\n` +
    `Остаток к отработке: ${rub(balance)}${footer ? `\n${footer}` : ''}`;
  await notify(family.filter(id => id !== actor), text, buttons);
  return text;
}

async function review(actor, entry, accepted, note = '') {
  if (!['norm', 'checkpoint'].includes(entry.kind)) throw new Error('Эта запись не требует подтверждения.');
  const status = accepted ? 'accepted' : 'returned';
  const before = ledger().balance;
  change(entry, actor, status, ['pending'], note);
  return await notifyStatus(actor, entry, status, before);
}

function parentOnly(role) {
  if (role === 'Лера') throw new Error('Эта команда доступна родителям.');
}

function leraOnly(role) {
  if (role !== 'Лера') throw new Error('Эта отметка предназначена для Леры.');
}

function normStatus(day) {
  if (weekday(day) > 5) return 'в выходные нормы нет';
  const norm = db.prepare("SELECT status FROM entries WHERE kind = 'norm' AND day = ? ORDER BY id DESC LIMIT 1").get(day);
  return normStatusName(norm?.status);
}

function planned(kind, day) {
  return kind === 'школа' ? setting(`school:${weekday(day)}`) : null;
}

function report(day) {
  const { balance, pocket, days } = ledger();
  const daily = days.get(day);
  return `${day}\nОстаток к отработке: ${rub(balance)}\nКарманные начислено: ${rub(pocket)}\n` +
    `Норма 4 часа: ${normStatus(day)}\n` +
    `Нарушения за день: ${rub(daily?.penalties ?? 0)}; отменено начислений: ${rub(daily?.cancelled ?? 0)}.`;
}

async function markNorm(update, actor) {
  const day = today();
  if (weekday(day) > 5) throw new Error('В выходные нормы по работе асессором нет.');
  const existing = db.prepare("SELECT status FROM entries WHERE kind = 'norm' AND day = ? AND status <> 'cancelled'").get(day);
  if (existing?.status === 'violated') throw new Error('Норма за сегодня отмечена как невыполненная. Штраф можно отменить через /undo.');
  if (existing) throw new Error('Отметка за сегодня уже есть.');
  const before = ledger().balance;
  const label = '4 часа работы асессором до 23:00';
  const entry = add(update, actor, 'norm', day, label, { status: 'pending' });
  if (!entry) return 'Отметка уже записана.';
  return await notifyStatus(actor, { ...entry, kind: 'norm', day, label }, 'pending', before,
    reviewButtons(entry.id, { norm: true }));
}

function help(role) {
  const common = '/start — сводка и кнопки\n/history — последние записи\n/stats [с даты | по дату] — статистика';
  if (role === 'Лера') return `${common}\n/norm — 4 часа выполнены\n/home школа — я дома (вовремя −200 ₽, позже +500 ₽)\n/late школа | 18:30 — задерживаюсь (+500 ₽)\nПриход с прогулки отмечается в «Ежедневных чекпойнтах»`;
  return `${common}\n/review — записи на подтверждение\n` +
    '/rule НАЗВАНИЕ | СУММА — добавить или изменить вид нарушения\n/rules — список нарушений\n' +
    '/violation ДАТА | НАЗВАНИЕ | КОЛИЧЕСТВО\n/threshold СУММА — дневной порог\n' +
    '/school НОМЕР_ДНЯ | ВРЕМЯ (1 — понедельник)\n' +
    '/normbad ДАТА — норма не выполнена (+1000 ₽)\n' +
    '/return НОМЕР | КОММЕНТАРИЙ\n/undo НОМЕР | ПРИЧИНА' +
    (role === 'Папа' ? '\n/earn ДАТА | СУММА — заработок из кабинета' : '');
}

async function command(update, actor, role, name, input) {
  const [a, b, c, d] = Array.isArray(input) ? input : input.split('|').map(value => value.trim());
  const day = today();
  switch (name) {
    case 'start':
      return menu(actor, role, 'main', report(day));
    case 'normStatus':
      return send(actor, `Норма 4 часа: ${normStatus(day)}.`);
    case 'checkpoints': {
      const selected = a === 'yesterday' ? previousDay(day) : day;
      ensureCheckpoints(selected);
      const entries = db.prepare(`SELECT entries.* FROM entries JOIN daily_checkpoints ON entries.id = daily_checkpoints.entry_id
        WHERE daily_checkpoints.day = ? ORDER BY entries.id`).all(selected);
      await send(actor, `Чекпойнты за ${selected}. Нет отметки — не значит нарушение.`);
      if (weekday(selected) <= 5) {
        await send(actor, `Асессор: не менее 4 часов, закончить до 23:00 · ${normStatus(selected)}` +
          (role === 'Лера' && selected === day ? '\nОтметьте выполнение в разделе «Работа асессором».' : ''));
      }
      for (const entry of entries) {
        const buttons = [];
        const rule = checkpointRule(entry.id);
        const money = MONEY_RULES[rule];
        const late = Boolean(money?.late);
        const nightRule = rule === 'phone';
        if (['assigned', 'returned'].includes(entry.status) && (selected === day || role !== 'Лера') &&
            (!nightRule || (role !== 'Лера' && selected < day))) {
          buttons.push([button('Выполнено', `checkpoint:${entry.id}`)]);
          if (role !== 'Лера' && late) buttons.push([button('Выполнено с опозданием', `cplate:${entry.id}`)]);
        } else if (role !== 'Лера' && entry.status === 'pending') {
          buttons.push(...reviewButtons(entry.id, { late }));
        }
        if (role !== 'Лера' && ['assigned', 'returned', 'pending'].includes(entry.status)) {
          buttons.push([button(rule === 'walk_home' ? 'Не выполнено' : 'Нарушено', `cpbad:${entry.id}`),
            button('Сегодня не надо', `cpskip:${entry.id}`)]);
        }
        if (role !== 'Лера' && ['accepted', 'late', 'violated', 'skipped'].includes(entry.status)) {
          buttons.push([button('Исправить отметку', `cpreset:${entry.id}`)]);
        }
        await send(actor, `№${entry.id} · ${entry.label}\n${entry.body}\n${checkpointStatusName(entry, rule)}`, buttons.length ? buttons : undefined);
      }
      const balance = ledger().balance;
      const arrivals = db.prepare("SELECT label, amount FROM entries WHERE kind = 'arrival' AND status = 'accepted' AND day = ? ORDER BY id").all(selected);
      const expected = planned('школа', selected);
      const own = arrivals.filter(row => row.label.startsWith('школа:'));
      const scored = own.find(row => row.amount !== 0);
      const state = scored
        ? scored.amount > 0 ? 'опоздание (+500 ₽ к остатку)' : 'вовремя (−200 ₽ к остатку)'
        : 'ещё не отмечено';
      const arrivalButtons = role === 'Лера' && selected === day ? [[
        button('Дома из школы', 'arrhome:школа'), button('Задерживаюсь', 'arrlate:школа'),
      ]] : undefined;
      await send(actor, `Приход домой вовремя · школа за ${selected}\n` +
        `Договорились: ${expected ?? 'не задано'}\n${state}\n` +
        `Остаток к отработке: ${rub(balance)}`, arrivalButtons);
      return;
    }
    case 'schedule':
      return send(actor, `Возвращение из школы сегодня: ${planned('школа', day) ?? 'не задано'}`);
    case 'arrivals': {
      parentOnly(role);
      const rows = db.prepare("SELECT day, label FROM entries WHERE kind = 'arrival' AND status = 'accepted' ORDER BY id DESC LIMIT 15").all();
      return send(actor, rows.map(row => `${row.day} · ${row.label}`).join('\n') || 'Отметок пока нет.');
    }
    case 'help':
      return send(actor, help(role));
    case 'tasks': {
      return send(actor, 'Денежные домашние задания отключены. Ежедневные обязанности находятся в разделе «Ежедневные чекпойнты».');
    }
    case 'review': {
      parentOnly(role);
      const filter = ['chore', 'norm', 'checkpoint'].includes(a) ? a : '';
      const pending = db.prepare(`SELECT * FROM entries WHERE status = 'pending' AND kind <> 'chore' AND (? = '' OR kind = ?)
        ORDER BY id LIMIT 15`).all(filter, filter);
      if (!pending.length) return send(actor, 'Нет записей на подтверждение.');
      for (const entry of pending) {
        await send(actor, `№${entry.id} · ${entry.completed_day ?? entry.day} · ${entry.label}\n${entry.body}`,
          reviewButtons(entry.id, { late: Boolean(MONEY_RULES[checkpointRule(entry.id)]?.late), norm: entry.kind === 'norm' }));
      }
      return;
    }
    case 'norm':
      leraOnly(role);
      return send(actor, await markNorm(update, actor));
    case 'normbad': {
      parentOnly(role);
      const target = date(a || day);
      if (target > day) throw new Error('Нельзя отметить будущую дату.');
      if (weekday(target) > 5) throw new Error('В выходные нормы по работе асессором нет.');
      const existing = db.prepare("SELECT * FROM entries WHERE kind = 'norm' AND day = ? AND status <> 'cancelled'").get(target);
      if (existing?.status === 'violated') throw new Error('Штраф за норму на эту дату уже записан.');
      const before = ledger().balance;
      if (existing) {
        change(existing, actor, 'violated', ['pending', 'accepted', 'returned']);
        return send(actor, await notifyStatus(actor, existing, 'violated', before));
      }
      const label = '4 часа работы асессором до 23:00';
      const entry = add(update, actor, 'norm', target, label, { status: 'violated' });
      if (!entry) throw new Error('Запись уже изменилась.');
      return send(actor, await notifyStatus(actor, { ...entry, kind: 'norm', day: target, label }, 'violated', before));
    }
    case 'task': {
      parentOnly(role);
      return send(actor, 'Денежные домашние задания отключены.');
    }
    case 'earn': {
      if (role !== 'Папа') throw new Error('Заработок вносит папа.');
      if (date(a) > day) throw new Error('Дата заработка не может быть в будущем.');
      const entry = add(update, actor, 'earnings', a, 'Заработок асессором', { amount: money(b) });
      return send(actor, entry ? `Запись №${entry.id} сохранена.\n${report(a)}` : 'Запись уже сохранена.');
    }
    case 'rule':
      parentOnly(role);
      const name = required(a, '/rule НАЗВАНИЕ | СУММА').toLowerCase();
      db.prepare('INSERT INTO violations (name, amount, warned) VALUES (?, ?, 0) ON CONFLICT(name) DO UPDATE SET amount = excluded.amount')
        .run(name, money(b));
      return send(actor, `Настройка сохранена: ${name} — ${rub(money(b))} за случай. Первый раз будет предупреждение без списания.`);
    case 'rules': {
      parentOnly(role);
      const rules = db.prepare('SELECT * FROM violations ORDER BY name').all();
      const builtin = 'Встроенные правила:\n' +
        `Выгул собак: вовремя −${rub(DOG_ON_TIME)}, с опозданием −${rub(DOG_LATE)}, нарушение +${rub(DOG_VIOLATION)}\n` +
        `Приход из школы: вовремя −${rub(ARRIVAL_ON_TIME)}, опоздание +${rub(ARRIVAL_LATE)}\n` +
        `Приход с прогулки: выполнено −${rub(WALK_ON_TIME)}, не выполнено +${rub(WALK_VIOLATION)}\n` +
        `Мытьё до 23:00: выполнено −${rub(WASH_ON_TIME)}, нарушение +${rub(WASH_VIOLATION)}\n` +
        `Норма асессора: не выполнена +${rub(NORM_PENALTY)}; выполнена — только отметка`;
      return send(actor, `Порог: ${rub(Number(setting('threshold') ?? 100000))}\n${builtin}\n` +
        (rules.map(rule => `${rule.name}: ${rub(rule.amount)}${rule.warned ? '' : ' (первый раз — предупреждение)'}`).join('\n') ||
          'Своих видов нарушений нет. Добавьте через /rule.'));
    }
    case 'violation': {
      parentOnly(role);
      if (date(a) > day) throw new Error('Дата нарушения не может быть в будущем.');
      const rule = db.prepare('SELECT * FROM violations WHERE name = ?').get((b ?? '').toLowerCase());
      if (!rule) throw new Error('Вид нарушения не найден. Посмотрите /rules.');
      const quantity = number(c);
      const total = rule.amount * quantity;
      const before = ledger().balance;
      if (!rule.warned) {
        const entry = add(update, actor, 'violation', a, rule.name, { amount: 0, quantity, status: 'warning' });
        if (!entry) return send(actor, 'Запись уже сохранена.');
        db.prepare('UPDATE violations SET warned = 1 WHERE name = ?').run(rule.name);
        const notice = `№${entry.id} · ⚠️ Предупреждение: ${rule.name} за ${a} × ${quantity}\n` +
          `В первый раз сумма не списывается. Со следующего раза за это нарушение будет +${rub(rule.amount)} за случай` +
          ` (× ${quantity} = ${rub(total)}) к остатку к отработке.\n` +
          `${effectText(ledger().balance - before)}\nОстаток к отработке: ${rub(ledger().balance)}`;
        await notify(family.filter(id => id !== actor), notice);
        return send(actor, `${notice}\n${report(a)}`);
      }
      const entry = add(update, actor, 'violation', a, rule.name, { amount: rule.amount, quantity });
      if (!entry) return send(actor, 'Запись уже сохранена.');
      const balance = ledger().balance;
      const notice = `№${entry.id} · Нарушение за ${a}: ${rule.name} × ${quantity} · ${rub(total)}\n` +
        `${effectText(balance - before)}\nОстаток к отработке: ${rub(balance)}`;
      await notify(family.filter(id => id !== actor), notice);
      return send(actor, `${notice}\n${report(a)}`);
    }
    case 'threshold':
      parentOnly(role);
      set('threshold', String(money(a)));
      return send(actor, `Порог: ${rub(money(a))}. Итоги пересчитаны по новому порогу.`);
    case 'school':
      parentOnly(role);
      if (!/^[1-7]$/.test(a)) throw new Error('День: от 1 (понедельник) до 7 (воскресенье).');
      set(`school:${a}`, time(b));
      return send(actor, 'Время возвращения из школы сохранено.');
    case 'walk':
      return send(actor, 'Приход с прогулки теперь отмечается в разделе «Ежедневные чекпойнты».');
    case 'home':
    case 'late': {
      leraOnly(role);
      if (a !== 'школа') throw new Error('Укажите «школа». Приход с прогулки отмечается в чекпойнтах.');
      const expected = planned('школа', day);
      const actual = name === 'home' ? clock() : time(b);
      const late = name === 'late' || Boolean(expected && actual > expected);
      let effect = name === 'late' ? ARRIVAL_LATE : expected ? (late ? ARRIVAL_LATE : -ARRIVAL_ON_TIME) : 0;
      let outcome = name === 'late' ? 'опоздание' : !expected ? 'время возвращения не задано' : late ? 'опоздание' : 'вовремя';
      const scored = db.prepare(`SELECT id FROM entries WHERE kind = 'arrival' AND status = 'accepted'
        AND day = ? AND amount <> 0 AND label LIKE ?`).get(day, `${a}: %`);
      if (scored && effect !== 0) {
        effect = 0;
        outcome += ' (денежная запись за это возвращение уже есть)';
      }
      const text = `${a}: ${name === 'home' ? 'Лера дома в' : 'Лера задерживается до'} ${actual}` +
        (expected ? ` (договорились на ${expected})` : '') + ` — ${outcome}`;
      const before = ledger().balance;
      const entry = add(update, actor, 'arrival', day, text, { amount: effect });
      if (!entry) return;
      const balance = ledger().balance;
      const notice = `${text}\n${effectText(balance - before)}\nОстаток к отработке: ${rub(balance)}`;
      const misses = await notify(family.filter(id => id !== actor), notice);
      return send(actor, notice + (misses ? '\nНе все родители получили уведомление.' : ''));
    }
    case 'return':
      parentOnly(role);
      return send(actor, await review(actor, getEntry(a), false, required(b, '/return НОМЕР | КОММЕНТАРИЙ')));
    case 'undo': {
      parentOnly(role);
      const entry = getEntry(a);
      if (entry.kind === 'earnings' && role !== 'Папа') throw new Error('Заработок исправляет папа.');
      const reason = required(b, '/undo НОМЕР | ПРИЧИНА');
      const allowed = entry.kind === 'norm' && entry.status === 'violated' ? ['accepted', 'violated'] : ['accepted'];
      const before = ledger().balance;
      change(entry, actor, 'cancelled', allowed, reason);
      const balance = ledger().balance;
      const notice = `№${entry.id} · ${entry.label}: отменено — ${reason}\n` +
        `${effectText(balance - before)}\nОстаток к отработке: ${rub(balance)}`;
      await notify(family.filter(id => id !== actor), notice);
      return send(actor, notice);
    }
    case 'history': {
      const rows = db.prepare(`SELECT entries.*, (SELECT rule FROM daily_checkpoints WHERE entry_id = entries.id) AS rule,
        (SELECT note FROM audit WHERE entry_id = entries.id ORDER BY id DESC LIMIT 1) AS note
        FROM entries ORDER BY id DESC LIMIT 15`).all();
      return send(actor, rows.map(row => {
        const amount = row.amount ? ` · ${rub(row.amount * row.quantity)}` : '';
        const reviewer = row.reviewer ? ` (${roles.get(row.reviewer)})` : '';
        const status = row.kind === 'checkpoint' ? checkpointStatusName(row, row.rule)
          : row.kind === 'norm' ? normStatusName(row.status) : statusName(row.status);
        return `№${row.id} · ${row.day} · ${row.label}${amount} · ${status}${reviewer}${row.note ? `: ${row.note}` : ''}`;
      }).join('\n') || 'История пока пуста.');
    }
    case 'stats': {
      const from = a ? date(a) : `${day.slice(0, 7)}-01`;
      const to = b ? date(b) : day;
      if (from > to) throw new Error('Начало периода не может быть позже конца.');
      const regular = db.prepare(`SELECT label, sum(quantity) AS quantity, sum(quantity * amount) AS amount
        FROM entries WHERE kind = 'violation' AND status = 'accepted' AND day BETWEEN ? AND ?
        GROUP BY label`).all(from, to);
      const moneyViolations = db.prepare(`SELECT entries.label, daily_checkpoints.rule, count(*) AS quantity
        FROM entries INNER JOIN daily_checkpoints ON daily_checkpoints.entry_id = entries.id
        WHERE entries.status = 'violated' AND entries.day BETWEEN ? AND ?
        GROUP BY entries.label, daily_checkpoints.rule`).all(from, to)
        .map(row => ({ label: row.label, quantity: row.quantity, amount: row.quantity * MONEY_RULES[row.rule].violation }));
      const lateArrivals = db.prepare(`SELECT 'Опоздание из школы' AS label, count(*) AS quantity, sum(amount) AS amount
        FROM entries WHERE kind = 'arrival' AND status = 'accepted' AND amount > 0
          AND day BETWEEN ? AND ? GROUP BY 'Опоздание из школы'`).all(from, to);
      const normFines = db.prepare(`SELECT 'Асессор: норма не выполнена' AS label, count(*) AS quantity,
        count(*) * ? AS amount FROM entries WHERE kind = 'norm' AND status = 'violated'
          AND day BETWEEN ? AND ? HAVING count(*) > 0`).all(NORM_PENALTY, from, to);
      const byLabel = new Map();
      for (const row of [...regular, ...moneyViolations, ...lateArrivals, ...normFines]) {
        const item = byLabel.get(row.label) ?? { label: row.label, quantity: 0, amount: 0 };
        item.quantity += row.quantity;
        item.amount += row.amount;
        byLabel.set(row.label, item);
      }
      const kinds = [...byLabel.values()].sort((left, right) => left.label.localeCompare(right.label, 'ru'));
      const days = [...ledger().days].filter(([key, result]) => key >= from && key <= to && (result.penalties || result.cancelled)).sort();
      return send(actor, `${from} — ${to}\n` +
        (kinds.map(row => `${row.label}: ${row.quantity} · ${rub(row.amount)}`).join('\n') || 'Нарушений нет.') +
        `\nВсего прибавлено: ${rub(kinds.reduce((total, row) => total + row.amount, 0))}` +
        `\nВсего отменено начислений: ${rub(days.reduce((total, [, row]) => total + row.cancelled, 0))}` +
        days.map(([key, row]) => `\n${key}: +${rub(row.penalties)} к остатку; отменено ${rub(row.cancelled)}`).join(''));
    }
    default:
      return send(actor, 'Команды бота: /help');
  }
}

async function handle(update) {
  const callback = update.callback_query;
  const message = callback?.message ?? update.message;
  if (message?.chat?.type !== 'private') return;
  const actor = String((callback ?? message).from.id);
  const role = roles.get(actor);
  const match = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(message.text ?? '');
  if (!callback && match?.[1] === 'id') return send(actor, `Ваш Telegram ID: ${actor}`);
  if (!role) {
    if (callback) return api('answerCallbackQuery', { callback_query_id: callback.id });
    return send(actor, 'У вас нет доступа к семейному боту. Чтобы узнать свой ID, отправьте /id.');
  }
  try {
    if (!callback) {
      if (match) {
        saveDraft(actor, null);
        return await command(update.update_id, actor, role, match[1], match[2]?.trim() ?? '');
      }
      const pending = draft(actor);
      if (pending && message.text) return await formValue(update.update_id, actor, role, pending, message.text.trim());
      return await menu(actor, role);
    }
    await api('answerCallbackQuery', { callback_query_id: callback.id });
    const [action, value, ...parts] = (callback.data ?? '').split(':');
    if (action === 'menu') {
      saveDraft(actor, null);
      return await menu(actor, role, value);
    }
    if (action === 'form' || action === 'view') {
      const section = parts.at(-1);
      const allowed = sections(role)[section]?.[1].some(([, key]) =>
        key === [action, value, ...parts.slice(0, -1)].join(':'));
      if (!allowed) throw new Error('Действие недоступно.');
      saveDraft(actor, null);
      if (action === 'form') {
        if (value === 'violation' && !fieldOptions({ type: 'rule' }).length) {
          return await send(actor, 'Сначала добавьте вид нарушения.', [
            [button('Добавить вид', 'form:rule:violations')], ...navigation(section),
          ]);
        }
        return await askField(actor, { name: value, section, version: update.update_id, values: [] });
      }
      await command(update.update_id, actor, role, value, parts.slice(0, -1));
      if (value !== 'start') return await menu(actor, role, section);
      return;
    }
    if (action === 'pick' || action === 'page') {
      const data = draft(actor);
      if (!data || Number(value) !== data.version || Number(parts[0]) !== data.values.length) {
        throw new Error('Эта кнопка устарела. Используйте последнее сообщение бота.');
      }
      if (action === 'page') return await askField(actor, { ...data, page: Number(parts[1]) });
      const choice = Number(parts[1]) === data.page ? data.options[Number(parts[2])] : undefined;
      if (choice === undefined) throw new Error('Выберите вариант в последнем сообщении бота.');
      return await formValue(update.update_id, actor, role, data, choice);
    }
    if (action === 'done') {
      return await send(actor, 'Денежные домашние задания отключены.');
    }
    if (action === 'checkpoint') {
      const entry = getEntry(value);
      if (entry.kind !== 'checkpoint' || entry.day > today() || (role === 'Лера' && entry.day !== today())) {
        throw new Error('Эта отметка недоступна.');
      }
      const rule = checkpointRule(entry.id);
      if (rule === 'phone' && (role === 'Лера' || entry.day >= today())) {
        throw new Error('Ночное правило родитель может отметить на следующий день.');
      }
      const late = Boolean(MONEY_RULES[rule]?.late);
      const status = role === 'Лера' ? 'pending' : 'accepted';
      const before = ledger().balance;
      change(entry, actor, status, ['assigned', 'returned'], '', entry.day);
      const buttons = role === 'Лера' ? reviewButtons(entry.id, { late }) : undefined;
      return await send(actor, await notifyStatus(actor, entry, status, before, buttons));
    }
    if (action === 'cplate') {
      parentOnly(role);
      const entry = getEntry(value);
      const money = entry.kind === 'checkpoint' ? MONEY_RULES[checkpointRule(entry.id)] : undefined;
      if (!money?.late) {
        throw new Error('Отметка «Выполнено с опозданием» доступна только для выгула собак.');
      }
      if (entry.day > today()) throw new Error('Эта отметка недоступна.');
      const before = ledger().balance;
      change(entry, actor, 'late', ['assigned', 'returned', 'pending'], '', entry.day);
      return await send(actor, await notifyStatus(actor, entry, 'late', before));
    }
    if (['cpbad', 'cpskip', 'cpreset'].includes(action)) {
      parentOnly(role);
      const entry = getEntry(value);
      if (entry.kind !== 'checkpoint' || entry.day > today()) throw new Error('Эта отметка недоступна.');
      const money = MONEY_RULES[checkpointRule(entry.id)];
      const status = action === 'cpbad' ? 'violated' : action === 'cpskip' ? 'skipped' : 'assigned';
      const allowed = action === 'cpreset'
        ? ['accepted', 'late', 'violated', 'skipped']
        : ['assigned', 'returned', 'pending'];
      const before = ledger().balance;
      change(entry, actor, status, allowed);
      const footer = action === 'cpbad' && !money
        ? 'Денежное нарушение при необходимости добавляется отдельно в разделе «Нарушения».' : '';
      return await send(actor, await notifyStatus(actor, entry, status, before, undefined, footer));
    }
    if (action === 'norbad') {
      parentOnly(role);
      const entry = getEntry(value);
      if (entry.kind !== 'norm') throw new Error('Штраф за норму ставится только для работы асессором.');
      const before = ledger().balance;
      change(entry, actor, 'violated', ['assigned', 'pending', 'returned', 'accepted']);
      return await send(actor, await notifyStatus(actor, entry, 'violated', before));
    }
    if (action === 'ok' || action === 'redo') {
      parentOnly(role);
      const entry = getEntry(value);
      if (entry.kind === 'chore') throw new Error('Денежные домашние задания отключены.');
      return await send(actor, await review(actor, entry, action === 'ok'));
    }
    if (action === 'arrhome') {
      leraOnly(role);
      if (value !== 'школа') throw new Error('Укажите «школа».');
      return await send(actor, await command(update.update_id, actor, role, 'home', value));
    }
    if (action === 'arrlate') {
      leraOnly(role);
      if (value !== 'школа') throw new Error('Укажите «школа».');
      const data = { name: 'late', section: 'checkpoints', version: update.update_id, values: [value], page: 0 };
      saveDraft(actor, data);
      return await askField(actor, data);
    }
    if (['norm', 'home', 'review', 'rules', 'tasks', 'help'].includes(action)) {
      return await command(update.update_id, actor, role, action, value ?? '');
    }
  } catch (error) {
    await send(actor, error.message);
  }
}

async function warnExistingFirstViolations() {
  for (const rule of db.prepare('SELECT name, amount FROM violations WHERE warned = 0').all()) {
    const entry = db.prepare(`SELECT id, day FROM entries WHERE kind = 'violation' AND label = ?
      AND status = 'accepted' ORDER BY id LIMIT 1`).get(rule.name);
    if (!entry) continue;
    db.exec('BEGIN');
    try {
      db.prepare("UPDATE entries SET status = 'warning', amount = 0 WHERE id = ?").run(entry.id);
      db.prepare('UPDATE violations SET warned = 1 WHERE name = ?').run(rule.name);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const notice = `№${entry.id} · ⚠️ Предупреждение: ${rule.name} за ${entry.day}\n` +
      'В первый раз сумма не списывается, прежняя запись переведена в предупреждение. ' +
      `Со следующего раза за это нарушение будет +${rub(rule.amount)} за случай к остатку к отработке.\n` +
      `Остаток к отработке: ${rub(ledger().balance)}`;
    await notify(family, notice);
  }
}

let lastAutoFineDay = null;

async function autoFineNorm() {
  const now = today();
  if (clock() < '08:00' || lastAutoFineDay === now) return;
  lastAutoFineDay = now;
  const target = previousDay(now);
  if (weekday(target) > 5) return;
  const existing = db.prepare('SELECT id FROM entries WHERE kind = ? AND day = ?').get('norm', target);
  if (existing) return;
  const before = ledger().balance;
  const label = '4 часа работы асессором до 23:00';
  const entry = add(0, 'system', 'norm', target, label, { status: 'violated' });
  if (!entry) return;
  await notifyStatus('system', { ...entry, kind: 'norm', day: target, label }, 'violated', before, undefined,
    'Штраф начислен автоматически в 08:00: норма не была отмечена.');
}

async function main() {
  const bot = await api('getMe');
  const webhook = await api('getWebhookInfo');
  if (webhook.url) throw new Error('У бота уже настроен webhook. Локальный запуск остановлен.');
  console.log(`Запущен @${bot.username}.`);
  for (const row of db.prepare('SELECT DISTINCT day FROM daily_checkpoints ORDER BY day').all()) {
    ensureCheckpoints(row.day);
  }
  ensureCheckpoints(today());
  await warnExistingFirstViolations();
  let offset = Number(setting('update_offset') ?? 0);
  for (;;) {
    try {
      await autoFineNorm();
      ensureCheckpoints(today());
      const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 35_000);
      for (const update of updates) {
        try {
          await handle(update);
        } catch (error) {
          console.error(error.message);
        }
        offset = update.update_id + 1;
        set('update_offset', String(offset));
      }
    } catch (error) {
      if (error.message.includes('Conflict')) throw error;
      console.error(`Связь с Telegram: ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
