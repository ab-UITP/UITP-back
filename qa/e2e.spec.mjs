import { test, expect } from '@playwright/test'
const password='Qa_password_123'
let n=0
const unique=()=>`browser_${Date.now().toString(36)}_${++n}`
async function registerUI(page){
  const name=unique();await page.goto('/');await page.getByLabel('Логин игрока').fill(name)
  await page.locator('#player-pass').fill(password);await page.locator('#player-pass2').fill(password)
  await page.getByRole('button',{name:'Зарегистрироваться',exact:true}).click()
  await expect(page.getByRole('button',{name:'Создать матч',exact:true})).toBeVisible();return name
}
async function account(context){
  const name=unique(),r=await context.request.post('/api/v1/auth/register',{data:{name,password}})
  expect(r.status()).toBe(201);return name
}
async function pair(browser){
  const contexts=await Promise.all([browser.newContext({baseURL:'http://127.0.0.1:4189'}),browser.newContext({baseURL:'http://127.0.0.1:4189'})])
  const pages=await Promise.all(contexts.map(c=>c.newPage()))
  for(const p of pages)await registerUI(p)
  await pages[0].getByRole('button',{name:'Создать матч',exact:true}).click()
  await expect(pages[0].getByRole('heading',{name:'Матч создан'})).toBeVisible()
  const invite=pages[0].url()
  await pages[1].goto(invite);await pages[1].getByRole('button',{name:'Присоединиться',exact:true}).click()
  for(const p of pages)await expect(p.getByRole('heading',{name:'Выберите тренера'})).toBeVisible()
  return {contexts,pages,invite,id:new URL(invite).pathname.split('/').at(-1)}
}
async function trainers(pages){
  for(const p of pages){await p.locator('.trainers button.gcard').first().click();await p.getByRole('button',{name:'Взять тренера и начать'}).click()}
  for(const p of pages)await expect(p.getByRole('button',{name:'Готово, вскрываем'})).toBeVisible()
}
test('E01: registration, reload, logout and login work in the actual browser',async({page})=>{
  const name=await registerUI(page);await page.reload();await expect(page.getByRole('button',{name:'Создать матч'})).toBeVisible()
  await page.getByRole('button',{name:'Выйти из аккаунта',exact:true}).click();await expect(page.getByRole('heading',{name:'Создайте аккаунт'})).toBeVisible()
  await page.getByText('Вход',{exact:true}).click();await page.getByLabel('Логин игрока').fill(name);await page.locator('#player-pass').fill(password)
  await page.getByRole('button',{name:'Войти',exact:true}).click();await expect(page.getByRole('button',{name:'Создать матч'})).toBeVisible()
})
test('E02: password mismatch blocks registration with a visible explanation',async({page})=>{
  await page.goto('/');await page.getByLabel('Логин игрока').fill(unique());await page.locator('#player-pass').fill(password);await page.locator('#player-pass2').fill('different')
  await expect(page.getByText('Пароли не совпадают',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Зарегистрироваться',exact:true})).toBeDisabled()
})
test('E03: invalid invitation has a clear escape back to menu',async({page,context})=>{
  await account(context);await page.goto('/m/00000000-0000-4000-8000-000000000099?code=BAD')
  await expect(page.getByText(/Ссылка больше не работает/)).toBeVisible();await page.getByRole('button',{name:'В меню',exact:true}).click();await expect(page.getByRole('button',{name:'Создать матч'})).toBeVisible()
})
test('E04: unknown route shows the 404 page',async({page})=>{
  await page.goto('/not-a-real-route');await expect(page.locator('body')).toContainText(/404|не найден/i)
})
test('E05: both players complete a real match entirely through the UI',async({browser})=>{
  test.setTimeout(120000)
  const {contexts,pages}=await pair(browser)
  try{
    await trainers(pages)
    for(let round=1;round<=4;round++){
      for(const p of pages)await p.getByRole('button',{name:'Готово, вскрываем',exact:true}).click()
      await expect(pages[0].locator('.result-title, .reveal-grid')).toBeVisible()
      if(await pages[0].locator('.result-title').count())break
      for(const p of pages){
        await p.getByRole('button',{name:'Дальше: добор карт'}).click()
        await p.locator('.row').nth(0).locator('button.gcard').first().click()
        await p.getByRole('button',{name:'Сбросить и дальше'}).click()
        const hand=p.locator('.row').nth(1).locator('button.gcard')
        await hand.nth(0).click();await hand.nth(1).click();await p.getByRole('button',{name:new RegExp(`Начать раунд ${round+1}`)}).click()
      }
    }
    for(const p of pages)await expect(p.locator('.result-title')).toBeVisible()
    const score0=await pages[0].locator('.rounds').innerText(),score1=await pages[1].locator('.rounds').innerText()
    expect(score0).toContain('Раунд');expect(score1).toContain('Раунд')
    await pages[0].screenshot({path:'artifacts/full-match.png',fullPage:true})
  }finally{await Promise.all(contexts.map(c=>c.close()))}
})
test('E06: reload restores a running match, surrender updates both players',async({browser})=>{
  const {contexts,pages}=await pair(browser)
  try{
    await trainers(pages);await pages[0].reload();await expect(pages[0].getByRole('button',{name:'Готово, вскрываем'})).toBeVisible()
    await pages[0].getByRole('button',{name:'Сдаться',exact:true}).click()
    await pages[0].getByRole('dialog').getByRole('button',{name:'Сдаться',exact:true}).click()
    await expect(pages[0].locator('.result-title')).toHaveText('Поражение');await expect(pages[1].locator('.result-title')).toHaveText('Победа!')
  }finally{await Promise.all(contexts.map(c=>c.close()))}
})
test('E07 / F04: rejected trainer request releases waiting and lets player retry',async({browser})=>{
  const {contexts,pages}=await pair(browser),p=pages[0]
  const errors=[];p.on('pageerror',error=>errors.push(error.message))
  try{
    await p.route('**/api/v1/matches/*/moves',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'UNAVAILABLE',message:'Temporary outage'})}))
    await p.locator('.trainers button.gcard').first().click();await p.getByRole('button',{name:'Взять тренера и начать'}).click()
    await expect(p.getByRole('button',{name:'Взять тренера и начать'})).toBeEnabled()
    await expect(p.locator('body')).toContainText(/ошиб|повтор|Temporary outage/i)
    await p.unroute('**/api/v1/matches/*/moves')
    await p.getByRole('button',{name:'Взять тренера и начать'}).click()
    await expect(p.getByRole('button',{name:'Взять тренера и начать'})).toBeDisabled()
    await expect(p.getByText('Не удалось подтвердить тренера. Повторите попытку.')).toHaveCount(0)
    await pages[1].locator('.trainers button.gcard').first().click()
    await pages[1].getByRole('button',{name:'Взять тренера и начать'}).click()
    for(const page of pages)await expect(page.getByRole('button',{name:'Готово, вскрываем'})).toBeVisible()
    expect(errors).toEqual([])
  }finally{await Promise.all(contexts.map(c=>c.close()))}
})

test('E11 / F04: lost trainer response recovers the accepted choice without a duplicate POST',async({browser})=>{
  const {contexts,pages}=await pair(browser),p=pages[0];let posts=0
  const errors=[];p.on('pageerror',error=>errors.push(error.message))
  try{
    await p.route('**/api/v1/matches/*/moves',async route=>{
      posts++;const response=await route.fetch();expect(response.status()).toBe(201)
      await route.abort('failed')
    })
    await p.locator('.trainers button.gcard').first().click()
    await p.getByRole('button',{name:'Взять тренера и начать'}).click()
    await expect(p.getByText(/Тренер выбран/)).toBeVisible()
    await expect(p.getByRole('button',{name:'Взять тренера и начать'})).toBeDisabled()
    await pages[1].locator('.trainers button.gcard').first().click()
    await pages[1].getByRole('button',{name:'Взять тренера и начать'}).click()
    for(const page of pages)await expect(page.getByRole('button',{name:'Готово, вскрываем'})).toBeVisible()
    expect(posts).toBe(1);expect(errors).toEqual([])
  }finally{await Promise.all(contexts.map(c=>c.close()))}
})
test('E08: a third player cannot enter a started match',async({browser})=>{
  const {contexts,pages,invite}=await pair(browser),third=await browser.newContext({baseURL:'http://127.0.0.1:4189'})
  try{
    await account(third);const p=await third.newPage();await p.goto(invite);await expect(p.getByText(/Ссылка больше не работает/)).toBeVisible();await expect(p.getByRole('button',{name:'Присоединиться'})).toHaveCount(0)
  }finally{await third.close();await Promise.all(contexts.map(c=>c.close()))}
})
test('E09: server outage can be retried without reloading the page',async({page})=>{
  let fail=true
  await page.route('**/api/v1/health',async route=>{if(fail)await route.fulfill({status:503,body:'{}',contentType:'application/json'});else await route.continue()})
  await page.goto('/');await expect(page.getByRole('heading',{name:'Нет соединения'})).toBeVisible()
  fail=false;await page.getByRole('button',{name:'Повторить',exact:true}).click();await expect(page.getByRole('heading',{name:'Создайте аккаунт'})).toBeVisible()
})
test('E10: registration screen remains usable at mobile width',async({page})=>{
  await page.setViewportSize({width:390,height:844});await page.goto('/');await expect(page.getByLabel('Логин игрока')).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  await page.screenshot({path:'artifacts/mobile-registration.png',fullPage:true})
})
