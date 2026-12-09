"""Prepare a reviewable local snapshot; does not commit, push or publish anything."""
from pathlib import Path
import json,re,shutil
qa=Path(__file__).resolve().parent
source=qa/'artifacts';target=qa/'reports'/'2026-12-09'
target.mkdir(parents=True,exist_ok=True)
def redact(text):
    text=re.sub(r'(?:file:///)?[A-Za-z]:[\\/]+Users[\\/]+[^\\/]+[\\/]+(?:[^\\/\n<>"\r]+[\\/]+)*?(UITP-back|UITP-front)[\\/]+',r'\1/',text,flags=re.I)
    return text
names=['REPORT_RU.md','REPORT_RU.html','TEST_RESULTS.html','summary.json','combined.xml','backend-unit.xml','backend-api.xml','frontend.xml','e2e.xml','load.xml','load.json','load-during.json','full-match.png','mobile-registration.png']
for name in names:
    p=source/name
    if p.exists():shutil.copy2(p,target/name)
for name in ['frontend-coverage','backend-coverage']:
    shutil.copytree(source/name,target/name,dirs_exist_ok=True)
for p in target.rglob('*'):
    if p.is_file() and p.suffix.lower() in {'.html','.json','.xml','.txt','.md','.js','.css','.info'}:
        text=p.read_text(encoding='utf-8')
        if p.suffix=='.json':
            def walk(v):
                if isinstance(v,str):return redact(v)
                if isinstance(v,list):return [walk(x) for x in v]
                if isinstance(v,dict):return {redact(k):walk(x) for k,x in v.items()}
                return v
            text=json.dumps(walk(json.loads(text)),ensure_ascii=False,indent=2)
        else:text=redact(text)
        p.write_text(text,encoding='utf-8')
readme=(target/'REPORT_RU.md').read_text(encoding='utf-8')
readme+='\n## Снимок отчётов\n\nHTML-файлы и каталоги покрытия можно скачать и открыть локально. GitHub показывает исходный HTML, не исполняя его. Для нового прогона используйте qa/README.md. Raw V8, cookie, сессии, логи сервисов и браузерные trace в снимок не включены.\n'
(target/'README.md').write_text(readme,encoding='utf-8')
print(f'Prepared {sum(p.is_file() for p in target.rglob("*"))} report files')
