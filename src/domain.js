export const START_TEXT = "Привет, это бот дней рождения в команде Яндекс Книг 😎\n\nНажми «Старт», и я буду отправлять тебе напоминания о днях рождения коллег за 10 дней до их начала\n\nБот не будет тебя никуда автоматически добавлять, он лишь напомнит, что скоро день рождения, и предложит присоединиться в чат\n\nРешение об участии в поздравлении конкретного коллеги ты будешь принимать самостоятельно";
// The central Telegram description has no custom-emoji entities.
export const START_DESCRIPTION = START_TEXT.replace(" 😎", "");
export const SUBSCRIBED_TEXT = "Супер! Пришлю тебе уведомление за 10 дней до дня рождения твоего коллеги";
const MONTHS = ["", "января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const SHORT = ["", "янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
export const personName = member => member.displayName.trim().replace(/^Сережа(?=\s|$)/u, "Серёжа");
export function telegramUsername(value) {
  const clean = String(value || "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9_]{3,32}$/.test(clean) ? clean : null;
}
export function formatShortBirthday(birthday) {
  const [, month, day] = birthday.split("-").map(Number);
  return `${day} ${SHORT[month]}`;
}
export function formatEvent(member, birthday) {
  const [year, month, day] = birthday.split("-").map(Number);
  const name = personName(member), username = telegramUsername(member.telegramUsername);
  const mention = username ? ` @${username}` : "";
  return { key: `${member.login}:${year}`, login: member.login, birthday,
    title: `др ${name} | ${formatShortBirthday(birthday)}`,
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
    if (!member.birthday || member.staffActive === false) continue;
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
export const reminderKeyboard = event => [[{ text: "Добавиться", url: event.inviteUrl }]];
