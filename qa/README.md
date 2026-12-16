# Проверки «Поликарт»

Общий QA-запуск для `UITP-back` и соседнего `UITP-front`. Прикладной код не изменяется. Известные дефекты оставлены в виде падающих регрессионных тестов, без `skip` и подгонки ожидаемого результата.

## Подготовка

Нужны Node.js 22+, npm, pnpm, Python 3, Docker Compose и Google Chrome. Две копии репозиториев должны лежать рядом:

```text
workspace/
  UITP-back/   # ветка qa/automated-tests из backend PR
  UITP-front/  # ветка qa/automated-tests из frontend PR
```

Из `UITP-back` в Windows с уже запущенным Docker Desktop:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File qa/setup.ps1
node qa/run.mjs
```

Для Linux/macOS из `UITP-back`:

```sh
npm --prefix server ci
pnpm --dir ../UITP-front install --frozen-lockfile
npm --prefix qa ci
python3 -m venv qa/.venv
qa/.venv/bin/python -m pip install -r qa/requirements-report.txt
docker compose -f qa/docker-compose.qa.yml up -d --wait
node qa/run.mjs
```

Для другого расположения фронтенда задайте `UITP_FRONT_DIR` абсолютным путём. Для Python можно задать `PYTHON`. Каталог инициализации SQL читается из этого backend checkout. Все обращения тестов идут к localhost; серверные API-тесты отказываются работать с БД вне QA-порта 55439.

Базы QA временные, на tmpfs. Порт БД — 55439, API — 3189, отдельный API таймаутов — 3190, фронтенд — 4189. Проверка таймаутов использует отдельную БД: серверы не вмешиваются в presence друг друга. Остановить только QA-контейнер: `docker compose -f qa/docker-compose.qa.yml stop`.

## Выбор отдельных проверок

```sh
node qa/run.mjs unit api smoke
node qa/run.mjs frontend types qa-types lint build
node qa/run.mjs e2e load
node qa/run.mjs report
```

При падениях процесс возвращает ненулевой код и продолжает остальные выбранные проверки. Отчёты сохраняются в `qa/artifacts`, исключённом из Git. Нагрузочный тест стоит последним: он воспроизводит зависание пула и потому может сделать этот временный API неотзывчивым до завершения запуска.

## Просмотр

`node qa/run.mjs frontend-regressions` проверяет в Chrome применение и отмену бафа, ничью и блокировку добора. Эти проверки запускают отдельный Vite на порту 4191 и подставляют ответы API; Docker и БД не нужны. HTML-отчёт: `qa/artifacts/frontend-regressions-report/index.html`. Они дополняют браузерные проверки с настоящим сервером и БД (`e2e`).

- `artifacts/REPORT_RU.md` — понятная сводка.
- `artifacts/TEST_RESULTS.html` — JUnit2HTML со всеми сценариями и падениями.
- `artifacts/frontend-coverage/index.html` — Vitest/V8.
- `artifacts/backend-coverage/index.html` — c8/V8, включая реальные API-запросы.
- `artifacts/vitest/index.html` — интерфейс Vitest.
- `artifacts/playwright/index.html` — Playwright со скриншотами и trace.

Из `UITP-back` можно запустить стандартный preview:

```sh
node ../UITP-front/node_modules/vite/bin/vite.js preview --outDir qa/artifacts --host 127.0.0.1 --port 4190
```

Затем открыть `http://127.0.0.1:4190/REPORT_RU.html`. У Playwright можно использовать и `node qa/node_modules/@playwright/test/cli.js show-report qa/artifacts/playwright`.

Покрытие показывает выполненные строки и ветви, а не гарантирует корректность. Браузерные проверки не прибавляются к метрике фронтенда. Первый аудит выполнен на backend `5ca7fda` / frontend `af5ea96`; при переносе QA проверяется обновлённый backend `88dd8b1` / frontend `1dad934`. Старые числа не выдаются за результат текущей версии. Проблема преобразования эффектов B01 уже исправлена upstream и проверяется API-тестом.
