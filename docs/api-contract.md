# HTTP API ранней версии

Это контракт реализованных routes (`apps/daemon/src/server.ts`, `hosted.ts`, `people-routes.ts`, `streams-routes.ts`, `donations-routes.ts`; схемы тел запросов — `route-schemas.ts`), а не список будущих endpoints. База URL: `<HTTPS origin>/api/v1`. Ответы JSON, времена UTC epoch milliseconds; отсутствующее время — null, деньги в minor units — **строки**. UI отображает время по МСК (`Europe/Moscow`) независимо от зоны браузера; часовой пояс настраивается только для аналитики (`timezone`).

## Вход и защита

Серверный вход: POST /auth/login {username,password} → {csrf,user}; публичной регистрации и /bootstrap нет. Secure HttpOnly SameSite=Lax cookie sp_session на / действует 30 дней с момента входа, хранится в SQLite в виде хэша. GET /auth/me возвращает свой профиль; POST /auth/logout требует CSRF и отзывает текущую сессию. Перезапуск не отзывает сессии автоматически. Все записи требуют точный Origin и X-CSRF-Token, точный Host проверяется для всех запросов. Оба аккаунта могут выбрать любой из двух профилей: клиент передаёт X-Stream-Panel-Profile, сервер проверяет допустимое значение. Данные и OAuth state остаются изолированными по профилю.

Публичный URL — HTTPS за reverse proxy; backend слушает 127.0.0.1 или, на сервере с прокси в Docker, частный адрес bridge (`STREAM_PANEL_BIND_HOST`). GET /healthz проверяет workers без токенов/учётных данных, возвращает ok и release. Во время maintenance API возвращает 503 SERVER_UPDATING. OAuth callbacks DA/YouTube требуют ту же парольную сессию и short-lived одноразовый state. Утилита createApplication сохраняет старый локальный bootstrap только для низкоуровневых fixture-тестов; production entrypoint использует createHostedApplication.

YouTube: POST /youtube/connect {clientId,clientSecret?} → {url}, GET /oauth/youtube/callback, POST /youtube/disconnect {}, GET /youtube/data → {snapshots,messages}. Секреты и токены никогда не выдаются; snapshots/report, channel, broadcasts и ограниченные последние 200 сообщений принадлежат подключённому каналу текущего профиля. Денежные значения YouTube amountMicros хранятся в исходном строковом формате, не суммируются с minor units DA. POST /backup — общий шифрованный снимок обоих профилей, возвращает только имя закрытого серверного файла. Не чаще 1 запроса/10 минут, без настроенного backup key — 503 BACKUP_NOT_CONFIGURED; GET /backups возвращает каталог и список зашифрованных файлов, раздельные local/cloud статусы; GET /backups/:filename скачивает только .spbk с Content-Disposition attachment. Оба маршрута требуют действующую сессию; чужой Origin, cross-site, обход пути и симлинки запрещены. Ключ расшифрования через API не передаётся.

## Чтение

| GET path                  | Параметры                             | Ответ                                                                                                                                      |
| ------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `/status`                 | —                                     | Twitch/DA `{state,detail,account?,capabilities,lastEventAt?}`, device, публичная config, csrf и gaps. Секретов нет                         |
| `/sessions`               | —                                     | До100 последних: id, account_id, stream_id, kind, started_at_ms, recording_started_at_ms, ended_at_ms, end_quality, event_count            |
| `/summary`                | `session?`                            | Базовые KPI + uniquePersons/Identities, messagesPerMinuteOfSession, coverage, chattersOverTime, gapCount, uniquePersonsObserved. Chatters — из последнего complete poll, не Twitch view count |
| `/events`                 | `session?`, `person?`, `from?`, `to?` | До200 событий, по времени убывание. `[from,to)` фильтрует known occurred_at; unknown не попадает в time range                              |
| `/persons`                | `search?`                             | До500 групп с identity; поиск по имени/aliases; id, display_name, revision, event_count, sources                                           |
| `/persons/:id`            | —                                     | Person, identities, aliases, последние200events                                                                                            |
| `/persons/:id/stats`      | `session?`                            | KPI: messageCount, donationTotals, first/last event & observed, observedMinutesThisSession, avgObservedMinutes, avgFirstObservedOffsetMs   |
| `/persons/tops`           | `by=messages\|donations\|observed_minutes`, `session?`, `limit?` | Топ людей (до100); честные метки messages/donations/observed minutes                                                       |
| `/insights`               | `session?`                            | Карточки паттернов (regular, chatty_absent, silent_presence, donor_no_twitch, first_timer, coverage_hole, collection_gaps, returning_after_gap); пустой массив если нет |
| `/persons/:id/candidates` | —                                     | Person IDs по имени группы и identity aliases; предложение, не подтверждение                                                               |
| `/presence`               | `session`, `person`, `from`, `to`     | `{minuteStartMs,state}[]`; state: observed / not_observed / unknown; UTC minute boundaries, диапазон≤31days                                |
| `/merges`                 | —                                     | До100 аудитов: id, source_person_id, target_person_id, created_at_ms, undone_at_ms                                                         |

Event содержит id (JSON tuple string, не UUID),source,account_id,external_id,type,identity_id,display_name,person_id,occurred_at_ms,received_at_ms,source_time,time_quality,transport,payload. В API нет raw payload_json. В donation payload: amountMinor,currency,text,actorName. Неподтверждённое время видно явно. Person IDs / identity IDs / session IDs — UUID.

## Изменения

| POST path                    | JSON body                                                               | Результат / инвариант                                                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/persons/:id/rename`        | `{name}`                                                                | `{ok:true}`; непустое имя≤200 символов                                                                                                                      |
| `/persons/merge`             | `{sourceId,targetId,sourceRevision,targetRevision}`                     | `{id:mergeId}`; ревизии обоих составов проверяются; конфликт409                                                                                             |
| `/merges/:id/undo`           | `{}`                                                                    | `{ok:true}`; состав и ревизии должны совпасть                                                                                                               |
| `/persons/split`             | `{identityIds:string[],name,revision}`                                  | `{id:newPersonId}`; все identity из одной группы, ревизия совпадает. Fact IDs сохраняются                                                                   |
| `/twitch/connect`            | `{clientId,extended?:boolean}`                                          | `{verificationUri,userCode,expiresAt}`; async DCF, состояние через status                                                                                   |
| `/twitch/disconnect`         | `{}`                                                                    | `{ok:true}`; остановка и удаление access/refresh                                                                                                            |
| `/donationalerts/connect`    | `{clientId?,clientSecret?,accessToken?,refreshToken?,utcOffsetMinutes}` | `utcOffsetMinutes` (integer от −840 до 840 или null) проверяется для совместимости, но не используется: время DA API всегда трактуется как UTC (`DA_API_UTC_OFFSET_MINUTES=0`). При accessToken `{ok:true}`, иначе `{url}`. Пустые Client ID/secret сохраняют прежнее |
| `/donationalerts/disconnect` | `{}`                                                                    | `{ok:true}`; удаляет access/refresh и отменяет OAuth state                                                                                                  |
| `/donationalerts/rescan`     | `{}`                                                                    | `{ok,history,pending}` после завершения проверки. При неполном импорте `ok=false`, `pending` — число записей в очереди. Без `recent=1` проверяются все страницы                                                                                |
| `/backup`                    | `{}`                                                                    | `{filename}` после online backup, verification и atomic rename в backups                                                                                    |

DA OAuth callback: `GET /oauth/donationalerts/callback?code=…&state=…`. Отсутствующий/неверный state отвергается, обмен кода не происходит. Это штатный redirect провайдера; не хранить его URL в отчётах.

## Ошибки и ограничения

`{error:"UPPERCASE_CODE"}`:401 вход,403Host/Origin/CSRF,409 конфликт,404 не найдено,400 некорректный запрос,413 превышение body limit,503 недоступность worker/хранилища,500 неизвестный внутренний отказ. Ошибки валидации Fastify не выводят тело/секреты; UI показывает ошибку, не подменяет её успехом.

Нет cursor pagination, общего currency/excluded-identity фильтра, экспорта и durable rejection/owner rules. Лента честно показывает лимит 200. Для выбранной минуты UI делает отдельный запрос к базе, поэтому старые минуты доступны независимо от последних 200 глобальных событий. Person-list ограничен 500, поиск выполняется сервером.

Same-origin policy и ошибки проверены HTTP injection tests и работающим браузером. JSON schema есть на каждом POST: лишние поля отвергаются, преобразование строк в числа/boolean отключено, массив split имеет ограничение и уникальные ID. Ошибка остановленного worker/очереди/SQLite возвращает 503; конфликт — 409, отсутствующий объект — 404. Ошибки проверки входных данных возвращают 400, превышение body limit — 413; известные файловые отказы — 503, неизвестные внутренние ошибки — 500. Пути файлов и SQL из сообщений ошибок не выдаются клиенту.

## Аналитика

`GET /analytics?from=<UTC ms>&to=<UTC ms>` — до 1000 пересекающихся эфиров (иначе `ANALYTICS_RANGE_TOO_LARGE`); ограничения по числу дней нет, большие исторические диапазоны считаются фоновым заданием (`preparing`). `to` больше текущего времени обрезается до него. Дополнительные параметры: `source=all|twitch|youtube`, `category=<Twitch category ID>`, `timezone=Europe/Moscow` (валидная IANA zone), `minSessions` (0–1000, default 3), `minMinutes` (0–129600, default 30), `minMessages` (0–1000000, default 5), `coreRule=either|both|frequency`, `chatWindowMinutes=1..30` (default 5). IDs владельцев и исключения берутся из серверной конфигурации профиля, а не из запроса клиента.

Ответ: `filters`, `summary`, `audience`, `categories`, `availableCategories`, `timeline`, `hours`, `streamComparison`, `sessions`, `excluded`. В audience: источник, стабильный ID, сообщения, множество посещённых сессий, отдельные `observedMinutes` / `estimatedChatMinutes`, `intervals {from,to,session,kind}`, `visits` (число сегментов сигнала, не доказанные входы), `core`, DA donations в minor-unit строках. В streamComparison `newInPeriod`/`returning` относятся к предыдущим эфирам только в выбранном периоде. Частота ядра также вычисляется внутри выбранных фильтров.

Twitch категория привязана ко времени, включая смену внутри эфира. YouTube использует эту же историю по времени simulcast; нет Twitch-сессии — нет придуманной атрибуции YouTube эфиру. Неизвестная старая категория сохраняется неизвестной. Агрегатные view counters не фильтруются по личности; отсутствующий счётчик не приравнивается нулю. Персональная статистика исключает owner ID и bot aliases, исходные события остаются в истории.

Большие выборки/развёртка минут ограничены (`ANALYTICS_RANGE_TOO_LARGE`, HTTP 400): требуется меньший диапазон. Возвращается список аккаунтов, не обещание точного числа разных людей между YouTube и Twitch. Cursor pagination/экспорт и независимая идентификация YouTube↔Twitch пока не реализованы.

Аналитика возвращает все минуты записанного выбранного интервала, включая успешные пустые опросы и неизвестные промежутки. Категория содержит `observedKnownMinutes`, `coverageRatio`, `observedPerKnownMinute`; участник — `sessionRatio`, `observedMinutesPerSession`. Исторические aliases ботов и стабильный owner ID исключаются даже после переименования/отключения. Окно YouTube, начавшееся до границы периода, обрезается; сообщение вне периода не увеличивает счётчик.

`youtubeReport` — последняя агрегатная дневная выгрузка YouTube Analytics (с собственными `start`, `end`, `updatedAt`), для всего канала, отдельно от фильтров персональной аналитики. Последний привязанный `youtubeAccountId` сохраняется после disconnect, без сохранения отключённых токенов.

### Постоянники и состав столбцов

`GET /api/v1/analytics` принимает `regularThresholdPercent` (число 0–100, по умолчанию 80). Постоянник имеет сигналы наблюдений/чата на доле выбранных записанных эфиров не ниже порога. Категория ограничивает знаменатель эфирами с выбранной категорией; классификация фиксирована для всего выбранного диапазона, не вычисляется заново для каждого столбца. Донат без наблюдений/сообщений не подтверждает посещение. При пустой выборке доля постоянников — `null`.

Участник возвращает `attendanceSessionIds`, `attendanceRatio`, `regular`; существующие `sessionIds` описывают всю активность, включая донаты. Summary: `attendees`, `regulars`, `regularShare` (0–1 или null). Timeline: `regularObserved`, `regularEstimated`, `regularMessages` — подмножества соответствующих полных показателей. Один участник учитывается в минуте один раз даже при смене и возврате категории внутри минуты. Владельцы/боты исключены до классификации.

График усредняет полную и регулярную аудиторию по одному набору известных минут; сообщения суммирует. Жёлтый сегмент занимает пропорциональную часть полной высоты снизу, не прибавляется к ней. Общий счётчик площадки не имеет персональной разбивки. Twitch и YouTube accounts не считаются одним человеком без подтверждённой связи; оценки YouTube не становятся доказанным временем просмотра.

## Заметки, теги и ручное ядро

- GET /persons/:id/notes → записи {id,person_id,body,created_at_ms,updated_at_ms,revision}. POST того же пути {body} создаёт отдельную запись. POST /persons/:id/notes/:noteId/update {body,revision}; POST .../delete {revision}. body 1–10000 символов; createdAt не меняется, updatedAt не уменьшается. Несовпадение revision — 409 NOTE_CONFLICT.
- GET /persons/:id/metadata → {revision,tags,manualCore}. POST того же пути {revision,tags,manualCore}; максимум 50 тегов по 64 символа, пустые запрещены, пробелы по краям убираются, повторы удаляются. manualCore = null/true/false. Изменение атомарно повышает Person revision; устаревшая revision — 409 REVISION_CONFLICT.
- Все записи требуют парольную/локальную fixture-сессию, CSRF и Origin. Данные изолированы по выбранному профилю. Заметки и теги учитывают активные цепочки merge без потери исходного владельца. Ручное ядро применяется к целевой карточке; raw events и подтверждение attendance не изменяет.


## Исправления и ручные донаты — schema11

GET /donations?person=<id>&offset=0&limit=50&includeDeleted=false возвращает items/total/offset/limit; limit 1–100. GET /donations/:id и /donations/:id/audit возвращают текущую запись и историю исправлений. POST /donations принимает personId, amount (точная десятичная строка до двух знаков), currency, occurredAtMs, message, sourceName. Ручное создание требует известной даты. POST /donations/:id/update принимает те же поля плюс revision; неизвестная исходная дата может оставаться null. POST /donations/:id/delete и /restore принимают только revision. Конфликт возвращает 409; все мутации защищены auth/CSRF/Origin и строгой схемой.

Исходные события неизменны. Поправки, tombstone и аудит сохраняются отдельно; отчёты читают effective_events. Повторный импорт не возвращает удалённый донат. Переназначение одного доната не меняет остальные донаты одноимённого автора. DonationAlerts anonymous без actor получают отдельную сущность Аноним в пределах account/profile; одноимённый Twitch не связывается автоматически. Поддерживаются все 10 кодов из [справочника DonationAlerts](https://www.donationalerts.com/api/v1/currencies) на 16.12.2026, включая исторические валюты с отключённым приёмом платежей. RUB учитывается напрямую. Для USD, EUR, BYN, KZT, UAH, BRL, TRY, PLN и UZS сохраняется исходная сумма и применяется курс ЦБ на московскую дату доната с учётом номинала. До получения курса или уточнения даты донат остаётся в журнале без включения в рублёвый итог.


POST /persons {name} создаёт отдельную ручную карточку без платформенной identity и событий. name 1–200 символов после обязательной проверки непустого trimmed значения; одноимённые люди не объединяются автоматически. Карточка доступна для донатов/заметок/меток, дата просмотра/follow/attendance остаются неизвестными. Endpoint защищён теми же auth/CSRF/Origin/body guards.

Viewer timeline points expose `viewersPartial` when an active platform lacks a count. `viewers` then contains the sum of available platform measurements; both missing remains null. Complete aggregate averages exclude partial points. A platform source filter leaves the other platform count null.

Manual start/stop endpoints are retired (404). Platform discovery owns stream lifecycle; historical manual recordings remain readable and removable. `/overview` includes compact `records.online` and `records.messages` values with their first achievement timestamps. Unchanged stream records reuse revision-addressed derived cache entries.

### Версии открытого экрана

`GET /api/v1/changes?view=analytics&viewer=<browser-id>&session=<optional-id>` — авторизованный профильный запрос. Возвращает `versions` (activity, people, donations, follows, subscribers), `activeStream`, ревизию выбранного логического `stream`, `dataEpoch`, `configRevision`, `connectionRevision`, `checkedAt`, `sync` и `release`. Это метаданные, без отчёта и секретов. `viewer` ограничен 64 символами; только `view=analytics` продлевает интерес к предварительной обработке этого профиля.

`GET /api/v1/analytics` принимает `panel=dynamics|time|audience` для сокращённого ответа и `attendanceOnly=1` для исключения людей без посещённых эфиров до пагинации. Параметры не меняют базовые расчёты отчёта. Без них прежний полный контракт сохранён.

## Полный список маршрутов

Сверено с кодом; поля и ответы маршрутов, не описанных выше, — в `route-schemas.ts` и обработчиках. `POST /api/v1/bootstrap` регистрируется только во встроенном режиме без серверных аккаунтов; на сервере его нет.

- `server.ts`: `GET /api/v1/auth/me`, `POST /api/v1/backup`, `POST /api/v1/bootstrap`, `GET /api/v1/changes`, `POST /api/v1/donationalerts/connect`, `POST /api/v1/donationalerts/disconnect`, `POST /api/v1/donationalerts/rescan`, `POST /api/v1/donationalerts/timezone`, `POST /api/v1/integrations/credentials`, `GET /api/v1/settings`, `POST /api/v1/settings`, `GET /api/v1/status`, `POST /api/v1/twitch/connect`, `POST /api/v1/twitch/disconnect`, `POST /api/v1/youtube/connect`, `GET /api/v1/youtube/data`, `POST /api/v1/youtube/disconnect`, `GET /oauth/donationalerts/callback`, `GET /oauth/youtube/callback`
- `hosted.ts`: `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`, `POST /api/v1/backup`, `POST /api/v1/backup/key`, `GET /api/v1/backups`, `GET /api/v1/backups/:filename`, `POST /api/v1/backups/restore`, `GET /api/v1/sessions/match-profile`, `GET /healthz`, `GET /oauth/:provider/callback`
- `people-routes.ts`: `GET /api/v1/donor-nicknames`, `GET /api/v1/insights`, `GET /api/v1/merges`, `POST /api/v1/merges/:id/undo`, `GET /api/v1/persons`, `GET /api/v1/persons/:id`, `GET /api/v1/persons/:id/activity`, `GET /api/v1/persons/:id/bot`, `POST /api/v1/persons/:id/bot`, `GET /api/v1/persons/:id/candidates`, `POST /api/v1/persons/:id/classification`, `GET /api/v1/persons/:id/donor-bindings`, `POST /api/v1/persons/:id/donor-bindings`, `GET /api/v1/persons/:id/following`, `POST /api/v1/persons/:id/human`, `GET /api/v1/persons/:id/metadata`, `POST /api/v1/persons/:id/metadata`, `GET /api/v1/persons/:id/notes`, `POST /api/v1/persons/:id/notes`, `POST /api/v1/persons/:id/notes/:noteId/delete`, `POST /api/v1/persons/:id/notes/:noteId/update`, `GET /api/v1/persons/:id/platform-links`, `POST /api/v1/persons/:id/rename`, `GET /api/v1/persons/:id/stats`, `GET /api/v1/persons/classifications`, `POST /api/v1/persons/merge`, `GET /api/v1/persons/options`, `GET /api/v1/persons/page`, `POST /api/v1/persons/split`, `GET /api/v1/persons/tops`, `GET /api/v1/splits`, `POST /api/v1/splits/:id/undo`
- `streams-routes.ts`: `GET /api/v1/analytics`, `GET /api/v1/analytics/audience`, `GET /api/v1/analytics/clock`, `GET /api/v1/analytics/clock-summary`, `GET /api/v1/analytics/subscriber-streams`, `GET /api/v1/analytics/subscribers`, `GET /api/v1/events`, `GET /api/v1/events/recent`, `GET /api/v1/followers/changes`, `POST /api/v1/followers/person`, `GET /api/v1/overview`, `GET /api/v1/presence`, `GET /api/v1/sessions`, `GET /api/v1/sessions/:id/current-chat`, `POST /api/v1/sessions/:id/delete`, `GET /api/v1/sessions/:id/followers`, `GET /api/v1/sessions/:id/metadata`, `GET /api/v1/sessions/:id/supplementary-chat`, `POST /api/v1/sessions/:id/unmerge`, `GET /api/v1/sessions/match`, `POST /api/v1/sessions/merge`, `GET /api/v1/summary`
- `donations-routes.ts`: `GET /api/v1/donations`, `POST /api/v1/donations`, `GET /api/v1/donations/:id`, `POST /api/v1/donations/:id/assign`, `GET /api/v1/donations/:id/audit`, `GET /api/v1/donations/:id/candidates`, `POST /api/v1/donations/:id/restore`
