import { test, expect } from '@playwright/test'
import { gameState } from '../../UITP-front/tests/fixtures.ts'

// Frontend integration only: deterministic API responses, no database or Docker.
async function openGame(page, initial = gameState()) {
  const fixture = { state: initial, posts: 0, onMove: null }
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/health')) return route.fulfill({ json: { ok: true } })
    if (path.endsWith('/me')) return route.fulfill({ json: { name: 'Alice' } })
    if (path.endsWith('/moves')) {
      fixture.posts++
      if (fixture.onMove) await fixture.onMove()
      return route.fulfill({ status: 201, json: fixture.state })
    }
    if (path.includes('/matches/')) {
      await new Promise(resolve => setTimeout(resolve, 100))
      return route.fulfill({ json: fixture.state })
    }
    return route.fulfill({ status: 404, json: { error: 'UNEXPECTED_QA_ROUTE' } })
  })
  await page.goto(`/m/${initial.matchId}`)
  return fixture
}
const card = (page, name) => page.getByRole('button', { name: new RegExp(`^(Игрок|Бафф|Дебафф) ${name},`) })

test('F01: buff is applied once, undo restores it, and reapplying works', async ({ page }) => {
  await openGame(page)
  await card(page, 'Buff').click(); await card(page, 'One').click()
  await expect(page.locator('.mod')).toHaveCount(1)
  await expect(page.locator('.mod')).toHaveText('+3')
  await page.locator('[title="Убрать Buff"]').click()
  await expect(page.locator('.mod')).toHaveCount(0)
  await card(page, 'Buff').click(); await card(page, 'One').click()
  await expect(page.locator('.mod')).toHaveCount(1)
})

test('F02: server draw is neutral; surrender with equal scores is a defeat', async ({ page }) => {
  const fixture = await openGame(page)
  await expect(page.getByRole('button', { name: 'Готово, вскрываем' })).toBeVisible()
  fixture.state = gameState({ stateVersion: 2, phase: 'FINISHED', status: 'CLOSED', scores: [1, 1], finished: { winnerSeat: null, reason: 'draw', youWon: false, resultReason: 'Равный результат' } })
  await expect(page.locator('.result-title')).toHaveText('Ничья')
  await expect(page.locator('.result-title')).not.toHaveClass(/lose/)
  fixture.state = gameState({ stateVersion: 3 })
  await page.reload()
  await expect(page.getByRole('button', { name: 'Готово, вскрываем' })).toBeVisible()
  fixture.state = gameState({ stateVersion: 4, phase: 'FINISHED', status: 'CLOSED', scores: [1, 1], finished: { winnerSeat: 1, reason: 'surrender', youWon: false, resultReason: 'Вы сдались' } })
  await expect(page.locator('.result-title')).toHaveText('Поражение')
})

test('F03: refill controls stay locked during POST and after confirmation', async ({ page }) => {
  const s = gameState({ phase: 'REFILL' }), fixture = await openGame(page, s)
  await card(page, 'One').click()
  await page.getByRole('button', { name: 'Сбросить и дальше' }).click()
  await card(page, 'Two').click(); await card(page, 'Three').click()
  let release
  fixture.onMove = () => new Promise(resolve => { release = resolve })
  await page.getByRole('button', { name: 'Начать раунд 2' }).click()
  await expect.poll(() => fixture.posts).toBe(1)
  for (const button of await page.locator('.table button').all()) await expect(button).toBeDisabled()
  fixture.state = gameState({ phase: 'REFILL', stateVersion: 2, you: { ...s.you, refillDone: true } })
  release()
  await expect(page.getByText('Добор подтверждён. Ждём соперника.')).toBeVisible()
  for (const button of await page.locator('.table button').all()) await expect(button).toBeDisabled()
  expect(fixture.posts).toBe(1)
})
