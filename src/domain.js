export const START_TEXT = "Привет, это бот дней рождения в команде Яндекс Книг 😎\n\nОн будет отправлять тебе напоминания о днях рождения коллег за 10 дней до их начала\n\nБот тебя никуда автоматически не добавляет, он лишь напомнит, что скоро день рождения и предложит присоединиться в чат. Решение об участии в поздравлении конкретного коллеги ты будешь принимать самостоятельно";
// Telegram's pre-start description accepts plain text, without custom-emoji entities.
export const START_DESCRIPTION = START_TEXT.replace(" 😎", "");
export const START_ENTITIES = [{ type: "custom_emoji", offset: START_TEXT.indexOf("😎"), length: "😎".length, custom_emoji_id: "5465489799924197136" }];
export const SUBSCRIBED_TEXT = "Бот запущен! Пришлю тебе уведомление за 10 дней до дня рождения твоего коллеги";
export const START_KEYBOARD = [[{ text: "Старт", callback_data: "subscribe" }, { text: "Нет, спасибо", callback_data: "unsubscribe" }]];
const MONTHS = ["", "января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const SHORT = ["", "янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
export const personName = member => member.displayName.trim().replace(/^Сережа(?=\s|$)/u, "Серёжа");
export function telegramUsername(value) {
  const clean = String(value || "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9_]{3,32}$/.test(clean) ? clean : null;
}
export function formatEvent(member, birthday) {
  const [year, month, day] = birthday.split("-").map(Number);
  const name = personName(member), username = telegramUsername(member.telegramUsername);
  const mention = username ? ` @${username}` : "";
  return { key: `${member.login}:${year}`, login: member.login, birthday,
    title: `др ${name} | ${day} ${SHORT[month]}`,
    text: `${name}${mention} празднует свой день рождения ${day} ${MONTHS[month]}\nЕсли хочешь поздравить ${member.gender === "female" ? "её" : "его"} и поучаствовать в подарке, добавься в группу` };
}
export function moscowDate(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
export function dueEvents(members, today) {
  const start = new Date(`${today}T00:00:00Z`);
  if (!Number.isFinite(start.getTime())) throw new Error("INVALID_DATE");
  const end = new Date(start.getTime() + 10 * 86400000);
  const result = [];
  for (const member of members) {
    if (!member.birthday) continue;
    const [month, day] = member.birthday.split("-").map(Number);
    for (let year = start.getUTCFullYear(); year <= end.getUTCFullYear(); year++) {
      const max = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const observed = Math.min(day, max);
      const date = new Date(Date.UTC(year, month - 1, observed));
      if (date < start || date > end) continue;
      result.push(formatEvent(member, date.toISOString().slice(0, 10)));
    }
  }
  return result.sort((a, b) => a.birthday.localeCompare(b.birthday) || a.login.localeCompare(b.login));
}
export const reminderKeyboard = event => [[{ text: "Добавиться", url: event.inviteUrl }, { text: "В другой раз", callback_data: `skip:${event.key}` }]];
