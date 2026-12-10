# Stream Panel workflow

## Работа агентов

- Начинай рабочий чат на GPT-6.2 Sol (`gpt-6.2-sol`, Low). Он оркестратор: дробит работу, ставит задачи, проверяет diff и тесты, принимает результат.
- Для субагентов используй только GPT-6 Luna (`gpt-6-luna`) с уровнем Medium. Если нельзя явно задать именно эту модель и уровень, не делегируй и не заменяй их другими.
- На каждую новую атомарную задачу, требующую делегирования, назначай отдельного исполнителя. После приёмки закрой его. Вложенные запуски не допускаются.
- Делегируй только обособленные задачи с проверяемым результатом. Передай цель, границы работы, нужные файлы или исходники и критерии приёмки. Не копируй всю историю чата без необходимости.
- Потолок — 4 активных субагента одновременно на весь рабочий чат, не считая основного агента и в пределах лимита среды. Запускай только столько, сколько есть независимых задач с проверяемым результатом.
- Основной агент одновременно выполняет свой отдельный участок и координирует субагентов. Пока они работают, продвигай свой участок и не дублируй их работу. Основной агент проверяет и объединяет результаты. Если независимой работы больше нет, дождись нужного результата без циклического опроса.
- Веди параллельно только независимые задачи. Не выдавай одну и ту же работу нескольким исполнителям. Независимое ревью допустимо, если у него отдельная цель.
- Принимай работу по результату и проверкам по критериям приёмки. Если результат не принят, дай тому же агенту конкретные замечания. После двух неудачных попыток разбери причину и смени подход, прежде чем давать новое поручение или запускать другого агента.
- Не опрашивай субагентов короткими вызовами по таймеру. Пока они работают, займись независимой задачей или дождись результата одним ожиданием вместо цикла опросов.
- Не держи субагентов ради ожидания CI. Зафиксируй SHA и ожидаемую проверку. Оркестратор проверяет CI вручную в активном чате, без фоновых мониторов, как указано ниже.

## Development and release

- Preserve data, collection, profile isolation and rollback checkpoints during UI work.
- Complete local review, appropriate tests and responsive checks before handing a PR to CI.
- User preference: check CI and deployment manually in the active conversation. Do not
  create background monitors, scheduled checks or automations for CI or deployments.
- Check the repository, PR number and reviewed head SHA. Merge only after the exact
  head's Quality gate succeeds; stop on failures, conflicts or unexpected commits.
- After merging to dev, create the scoped dev-to-main release PR, check its exact source
  tree and successful CI, then merge. Existing production deployment runs only after main CI.
- Confirm deployment and release health manually before reporting completion.
