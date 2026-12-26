export function money(value) {
  const match = /^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(value ?? '');
  if (!match) throw new Error('Укажите сумму, например 1000 или 1000,50.');
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export function calculate(entries, threshold) {
  const days = new Map();
  for (const entry of entries) {
    if (!days.has(entry.day)) {
      days.set(entry.day, { penalties: 0, credit: 0, pocket: 0, reward: 0, cancelled: 0, applied: 0 });
    }
    const day = days.get(entry.day);
    if (entry.kind === 'violation') day.penalties += entry.amount * entry.quantity;
    if (entry.kind === 'chore') day.credit += Math.round(entry.amount / 2);
    if (entry.kind === 'reward') day.reward += entry.amount * (entry.quantity ?? 1);
    if (entry.kind === 'earnings') {
      const pocket = Math.round(entry.amount * 30 / 100);
      day.pocket += pocket;
      day.credit += entry.amount - pocket;
    }
  }
  let balance = 12_000_000;
  let pocket = 0;
  for (const date of [...days.keys()].sort()) {
    const day = days.get(date);
    balance += day.penalties;
    if (day.penalties > threshold) {
      day.cancelled = day.credit + day.pocket;
    } else {
      day.applied = Math.min(balance, day.credit);
      balance -= day.applied;
      pocket += day.pocket;
    }
    balance = Math.max(0, balance - day.reward);
  }
  return { balance, pocket, days };
}
