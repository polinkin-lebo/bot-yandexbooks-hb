# Дни рождения команды | Яндекс Книги

Проверка создания **одной закрытой тестовой группы** из Cloudflare Workers Free
через пользовательский Telegram-аккаунт. Это отдельный эксперимент, пока не
перенос основного бота: нет расписания, рассылок и webhook, основной бот не меняется.

## Устройство

- Worker принимает только защищённые административные запросы.
- SQLite Durable Object выполняет Telegram MTProto-запросы и сохраняет результат.
- Telegram-клиент подключается на время запроса и отключается в `finally`.
- Название фиксировано: `Тест Cloudflare | Яндекс Книги`.
- Единственный участник новой группы — создатель. Приглашения не рассылаются,
  бот и сотрудники не добавляются, сообщения не отправляются.
- После создания проверяются название, закрытость, права создателя и число
  участников. Повторный вызов возвращает сохранённый результат.
- Перед созданием записывается отметка `creating`. После неопределённого
  результата или аварийного завершения повторное создание блокируется.
  Если ID уже сохранён, `/verify` позволяет безопасно повторить проверку.

Развёртывание: <https://yandexbooks-hb-cloudflare-test.polina-a-k.workers.dev/health>.
### Результат живого теста — 27 ноября 2026

Группа успешно создана запросом из Cloudflare Workers Free + SQLite Durable
Object. Проверены закрытость, название и единственный участник — владелец.
Отдельный повторный запрос из Cloudflare заново прочитал группу из Telegram.
Повторный вызов создания вернул ту же группу с `repeated: true`.
Дополнительная независимая проверка другим Telegram-клиентом подтвердила
название, закрытость и состав. Полные результаты хранятся локально в `private/`.

Worker version: `979044cf-406c-422b-a7e3-50895d056b92`.
Пять тестов защиты от дублей и ошибочной проверки проходят.
Основной бот пока не перенесён: автоматических напоминаний этот тест не запускает.

## Секреты

Репозиторий публичный. В нём нет дат рождения, фото сотрудников, токенов,
Telegram-сессий и локальной базы основного бота.

В Worker нужны пять секретов:

- `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`;
- `TELEGRAM_SESSION` — авторизованная пользовательская сессия, даёт доступ к аккаунту;
- `OWNER_TELEGRAM_ID` — проверяемый владелец;
- `TEST_ADMIN_TOKEN` — случайный ключ доступа к тестовым операциям.

Токен Telegram-бота не нужен. Секреты не выводятся в журналы. Их загрузка в
Cloudflare выполняется только после отдельного согласия владельца.
Локальные `.dev.vars` и `private/` исключены из Git и доступны только владельцу файлов.

## Запуск

Node.js 22+:

```sh
npm ci
npm test
npm run check
npx wrangler login
npm run deploy
```

При наличии разрешения на перенос сессии и локального проекта:

```sh
python3 scripts/prepare-secrets.py ../birthday-bot-yandex-books
npx wrangler secret bulk private/cloudflare-secrets.json
node scripts/run-test.mjs https://yandexbooks-hb-cloudflare-test.polina-a-k.workers.dev probe
node scripts/run-test.mjs https://yandexbooks-hb-cloudflare-test.polina-a-k.workers.dev test-group
node scripts/run-test.mjs https://yandexbooks-hb-cloudflare-test.polina-a-k.workers.dev status
```

`probe` проверяет вход в ожидаемый аккаунт без создания группы. `test-group`
создаёт максимум одну группу для фиксированной записи Durable Object. Не меняйте
имя объекта и не удаляйте его запись, пытаясь повторить запрос после таймаута:
сначала требуется проверить Telegram и исключить уже созданную группу.

## Бесплатный тариф

Используются Workers и SQLite Durable Objects, без Containers и платных сервисов.
Перед тестом в панели аккаунта подтверждён Workers Free, $0. Для Durable Objects
действуют собственные лимиты времени CPU и бесплатные суточные квоты; длительное
подключение не поддерживается. По завершении эксперимента можно удалить секрет
`TELEGRAM_SESSION`, сохранив результат теста.

Документация: [Durable Objects Free](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[лимиты](https://developers.cloudflare.com/durable-objects/platform/limits/),
[TCP в Workers](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/),
[создание группы Telegram](https://core.telegram.org/method/channels.createChannel).

Telegram-зависимость GramJS 2.26.22 закреплена для эксперимента. Она архивирована;
перед переносом всего бота нужно выбрать поддерживаемый клиент и проверить
совместимость, восстановление после ошибок и лимиты Telegram.
