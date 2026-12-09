"""Generate a portable QA summary from actual JUnit/V8 output, without changing test status."""
from pathlib import Path
from datetime import datetime, timezone
import json, html, re, xml.etree.ElementTree as ET
a=Path(__file__).resolve().parent/'artifacts'
s=json.loads((a/'summary.json').read_text(encoding='utf-8'))
files=[('Бэкенд: unit','backend-unit.xml'),('Бэкенд: HTTP и PostgreSQL','backend-api.xml'),('Фронтенд: Vitest','frontend.xml'),('Браузер: Chrome / Playwright','e2e.xml'),('Нагрузка: 20 матчей','load.xml')]
rows=[];failed=[]
for name,filename in files:
    cases=list(ET.parse(a/filename).getroot().iter('testcase'))
    bad=[c for c in cases if c.find('failure') is not None or c.find('error') is not None]
    skipped=sum(c.find('skipped') is not None for c in cases)
    rows.append({'name':name,'total':len(cases),'passed':len(cases)-len(bad)-skipped,'failed':len(bad),'skipped':skipped})
    failed.extend(c.get('name','') for c in bad)
s['suites']=rows;s['totals']={key:sum(r[key] for r in rows) for key in ['total','passed','failed','skipped']}
(a/'summary.json').write_text(json.dumps(s,ensure_ascii=False,indent=2),encoding='utf-8')
fc=s['frontend']['coverage'];bc=s['backendCoverage'];t=s['totals']
smoke=(a/'smoke-runner.log').read_text(encoding='utf-8') if (a/'smoke-runner.log').exists() else ''
match=re.search(r'итог: (\d+) ok, (\d+) fail',smoke)
md=f'''# Отчёт проверки QA-веток

Дата: {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}.

Версии приложения: backend `{s['applicationRevisions']['backend']}`; frontend integration `{s['applicationRevisions']['frontend']}`.

## Результат

{t['total']} автотеста: **{t['passed']} прошли, {t['failed']} упали, {t['skipped']} пропущены**. Падающие регрессии оставлены видимыми. Изменений прикладного `src` в QA-ветках нет.

| Уровень | Всего | Прошли | Упали |
|---|---:|---:|---:|
'''
for r in rows:md+=f"| {r['name']} | {r['total']} | {r['passed']} | {r['failed']} |\n"
md+=f'''
## Покрытие

| Код | Строки | Ветвления | Функции |
|---|---:|---:|---:|
| Frontend Vitest/V8 | {fc['lines']['pct']}% | {fc['branches']['pct']}% | {fc['functions']['pct']}% |
| Backend c8/V8 | {bc['lines']['pct']}% | {bc['branches']['pct']}% | {bc['functions']['pct']}% |

Это покрытие исполнения кода, а не доля доказанной корректности. Frontend-метрика относится к unit/component-прогону, backend-метрика объединяет unit/API/smoke/load. Методики подсчёта строк различаются.

## Что изменилось после первого локального аудита

На upstream backend уже исправлено преобразование сыгранных эффектов в формат движка (старый дефект B01). End-to-end API-тест с точными +3/−2 сохранён, он проверяет исправление. Каталог расширен до 54 карт. Новые изображения фронтенда проверяются по img/alt, а не по удалённому текстовому макету карточки.

## Подтверждённые проверки

- Аккаунты, вход/выход, срок сессии, неверный пароль.
- Приглашения, права участников, скрытые карты и ограничения двух мест.
- Запрет чужих карт, неверных фаз, повторных эффектов и запрещённых целей; отсутствие изменений после отказа.
- Повтор одного clientMoveId применяется один раз; одновременная готовность не дублирует расчёт.
- Long-poll, полная партия в Chrome, перезагрузка и сдача.
- 404, неверное приглашение, восстановление health-проверки и мобильный экран.
- Таймауты офлайн/онлайн в отдельной БД.

## Падающие проверки

'''
md+='\n'.join('- '+name for name in failed)+'\n'
md+='\n## Дополнительные проверки\n\n'
for name in ['types','qa-types','lint','build']:
    result=s.get('validation',{}).get(name)
    if result:md+=f"- {name}: {'успешно' if result['exitCode']==0 else 'не проходит'} (код {result['exitCode']}).\n"
md+='''
## Как читать дефекты

- B02/B05: неверные JSON-типы принимаются либо дают 500 вместо контролируемого 4xx.
- B04: неправильный effects принимается как пустой подтверждённый ход.
- F01: выбранный баф дублируется в черновике и прогнозе.
- F02: ничья обозначается заголовком «Поражение».
- F03: кнопка добора визуально не блокируется во время запроса; обработчик ограничивает повтор.
- F04: после HTTP 503 при выборе тренера ожидание не снимается.
- В актуальном upstream RoundBoard.vue отсутствуют импорты teamElement и PROFILE_BONUS: typecheck/typecheck:qa не проходят. QA-ветка не исправляет этот прикладной файл.
- Нагрузка: сначала проверяется одновременное создание 20 матчей. Если этот этап зависает, дальнейшие 40 long-poll читателей и параллельный раунд считаются заблокированными, а не успешными. Диагностика — load-during.json; причина исходного зависания — получение второго соединения общего пула внутри уже открытой транзакции.

## Ограничения

Не выполнялись production/TLS-аудит, Firefox/WebKit, длительный soak и все сочетания карт. Временный старый сервер front/server не входит в текущую сетевую интеграцию. Полноценный аудит безопасности не заявляется. Различие множителей эффектов фронта и бэка требует отдельного согласования правил.

## Отчёты и запуск

- TEST_RESULTS.html — стандартный JUnit2HTML: все сценарии и причины падений.
- frontend-coverage/index.html и backend-coverage/index.html — стандартные отчёты покрытия.
- Локально artifacts/playwright/index.html содержит скриншоты и trace браузерных падений.
- Инструкции — qa/README.md. Отчёты сохраняются локально и не публикуются автоматически.
'''
if match:md+=f"\nИсходный smoke: {match[1]} проверок прошли, {match[2]} упали. Число зависит от длины случайной партии.\n"
(a/'REPORT_RU.md').write_text(md,encoding='utf-8')
table=''.join('<tr>'+''.join(f'<td>{html.escape(str(r[k]))}</td>' for k in ['name','total','passed','failed'])+'</tr>' for r in rows)
doc=f'''<!doctype html><html lang="ru"><meta charset="utf-8"><title>Поликарты — QA</title><style>body{{font:16px/1.6 system-ui;max-width:1100px;margin:32px auto;padding:0 24px}}td,th{{border:1px solid #ddd;padding:10px}}table{{border-collapse:collapse}}pre{{white-space:pre-wrap;font:inherit}}</style><h1>Поликарты — проверка QA-веток</h1><p><a href="TEST_RESULTS.html">JUnit2HTML — тесты</a> · <a href="frontend-coverage/index.html">Покрытие фронта</a> · <a href="backend-coverage/index.html">Покрытие бэка</a></p><table><tr><th>Уровень</th><th>Всего</th><th>Прошли</th><th>Упали</th></tr>{table}</table><pre>{html.escape(md)}</pre></html>'''
(a/'REPORT_RU.html').write_text(doc,encoding='utf-8')
print(json.dumps(t,ensure_ascii=False))
