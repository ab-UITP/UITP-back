// Игровые правила «Поликарты» — серверный перенос src/modules/Game/rules/strength.ts (фронт).
// Порядок расчёта: база → тренер → стихия команды → преимущество ×1.25 → бафы/дебафы.
export const WINS_TO_FINISH = 3
export const MAX_ROUNDS = 4

// morality > erudition > luck > morality
const ELEMENT_CYCLE = { morality: 'erudition', erudition: 'luck', luck: 'morality' }

export function beats(a, b) {
  return !!a && !!b && ELEMENT_CYCLE[a] === b
}

// Тренер усиливает игроков: со стихией — только свою стихию, без стихии — всех.
export function trainerApplies(trainer, cardElement) {
  return !trainer.element || trainer.element === cardElement
}

/** Стихия команды: у какой стихии выше средняя сила после тренера. */
export function teamElement(table, trainer) {
  const perElement = new Map()
  for (const card of table) {
    const strength = card.base_strength * (trainer && trainerApplies(trainer, card.element) ? Number(trainer.trainer_coeff) : 1)
    perElement.set(card.element, [...(perElement.get(card.element) ?? []), strength])
  }
  if (!perElement.size) return null
  const averages = [...perElement].map(([element, values]) => [element, values.reduce((a, b) => a + b, 0) / values.length])
  return averages.sort((a, b) => b[1] - a[1])[0][0]
}

/**
 * Расчёт силы стороны.
 * @param table     карты-игроки на столе (строки match_cards JOIN card_definitions)
 * @param trainer   выбранный тренер или null
 * @param myBuffs   мои сыгранные бафы   [{ card, targetSlot }]
 * @param oppDebuffs дебафы соперника, целевые карты лежат у меня на столе [{ card, targetSlot }]
 * @param oppTable  стол соперника, oppTrainer его тренер — нужны для преимущества стихий
 */
export function calcStrength(table, trainer, myBuffs, oppTable, oppTrainer, oppDebuffs) {
  const base = table.reduce((sum, card) => sum + card.base_strength, 0)
  const withTrainer = table.reduce(
    (sum, card) => sum + card.base_strength * (trainer && trainerApplies(trainer, card.element) ? Number(trainer.trainer_coeff) : 1),
    0,
  )
  const element = teamElement(table, trainer)
  const opponentElement = teamElement(oppTable, oppTrainer)
  const advantage = beats(element, opponentElement) ? 1.25 : 1

  let buffs = 0
  for (const played of myBuffs) {
    const target = table.find((card) => card.slot === played.targetSlot)
    if (target) buffs += played.card.effectValue * (played.card.element && played.card.element === target.element ? 1.25 : 1)
  }
  let debuffs = 0
  for (const played of oppDebuffs) {
    const target = table.find((card) => card.slot === played.targetSlot)
    if (target) debuffs += played.card.effectValue * (beats(played.card.element, target.element) ? 1.25 : 1)
  }

  return {
    base,
    trainer: Math.round(withTrainer - base),
    el: element,
    adv: advantage,
    advPts: Math.round(withTrainer * (advantage - 1)),
    buffs: Math.round(buffs),
    debuffs: Math.round(debuffs),
    total: Math.round(withTrainer * advantage + buffs - debuffs),
  }
}

/**
 * Итог матча по протоколу прототипа: 3 победы, максимум 4 раунда;
 * при равном счёте побеждает взявший четвёртый раунд.
 * @param scores [очки хоста, очки гостя]
 * @param roundRecords [{round, winnerSeat}]
 */
export function matchOutcome(scores, roundRecords) {
  const scoreDecided = scores[0] >= WINS_TO_FINISH || scores[1] >= WINS_TO_FINISH
  const roundsPlayed = roundRecords.length
  if (!scoreDecided && roundsPlayed < MAX_ROUNDS) return { finished: false }
  let winnerSeat = scores[0] > scores[1] ? 0 : scores[1] > scores[0] ? 1 : null
  let reason = scoreDecided ? 'score' : 'rounds'
  if (winnerSeat === null && roundsPlayed > 0) {
    winnerSeat = roundRecords[roundsPlayed - 1].winnerSeat
    reason = 'tiebreak'
  }
  return { finished: true, winnerSeat, reason: winnerSeat === null ? 'draw' : reason }
}

/** Отладочная детерминированная перетасовка: seed пишется в match_events (аудит раздачи). */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffleWith(items, random) {
  const result = items.slice()
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}
