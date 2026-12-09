import test from 'node:test'
import assert from 'node:assert/strict'
import { beats, trainerApplies, teamElement, calcStrength, matchOutcome, mulberry32, shuffleWith } from '../src/engine.js'
const player = (slot, element, base_strength) => ({ slot, element, base_strength })
for (const [a, b] of [['morality', 'erudition'], ['erudition', 'luck'], ['luck', 'morality']]) {
  test(`RULE: ${a} beats ${b}, never reverse/self/null`, () => {
    assert.equal(beats(a, b), true); assert.equal(beats(b, a), false)
    assert.equal(beats(a, a), false); assert.equal(beats(null, b), false); assert.equal(beats(a, null), false)
  })
}
test('RULE: universal and elemental trainers apply to the intended cards', () => {
  assert.equal(trainerApplies({ element: null }, 'luck'), true)
  assert.equal(trainerApplies({ element: 'morality' }, 'luck'), false)
  assert.equal(trainerApplies({ element: 'morality' }, 'morality'), true)
})
test('RULE: team element is based on average, not sum or card count', () => {
  assert.equal(teamElement([player(1, 'morality', 9), player(2, 'luck', 6), player(3, 'luck', 6)], null), 'morality')
  assert.equal(teamElement([], null), null)
})
test('RULE: elemental trainer can change the team element', () => {
  assert.equal(teamElement([player(1, 'morality', 9), player(2, 'luck', 8)], { element: 'luck', trainer_coeff: 1.4 }), 'luck')
})
test('RULE: exact base, trainer, advantage and rounding', () => {
  const value = calcStrength([player(1, 'morality', 9)], { element: null, trainer_coeff: '1.4' }, [], [player(2, 'erudition', 4)], null, [])
  assert.deepEqual(value, { base: 9, trainer: 4, el: 'morality', adv: 1.25, advPts: 3, buffs: 0, debuffs: 0, total: 16 })
})
test('RULE: matching buff and superior debuff have x1.25 multipliers', () => {
  const v = calcStrength([player(1, 'morality', 8)], null,
    [{ card: { effectValue: 4, element: 'morality' }, targetSlot: 1 }], [], null,
    [{ card: { effectValue: 4, element: 'luck' }, targetSlot: 1 }])
  assert.equal(v.buffs, 5); assert.equal(v.debuffs, 5); assert.equal(v.total, 8)
})
test('RULE: effects with absent targets do not affect total', () => {
  const v = calcStrength([player(1, 'luck', 8)], null, [{ card: { effectValue: 100 }, targetSlot: 99 }], [], null, [])
  assert.equal(v.total, 8)
})
test('RULE: engine effect contract produces a finite buff result', () => {
  const played = [{ card: { effectValue: 3, element: null }, targetSlot: 1 }]
  assert.equal(calcStrength([player(1, 'luck', 10)], null, played, [], null, []).total, 13)
})
for (const [scores, rounds, expected] of [
  [[1, 1], [{ round: 1, winnerSeat: 0 }, { round: 2, winnerSeat: 1 }], { finished: false }],
  [[3, 0], [{ winnerSeat: 0 }, { winnerSeat: 0 }, { winnerSeat: 0 }], { finished: true, winnerSeat: 0, reason: 'score' }],
  [[0, 3], [{ winnerSeat: 1 }, { winnerSeat: 1 }, { winnerSeat: 1 }], { finished: true, winnerSeat: 1, reason: 'score' }],
  [[2, 2], [{}, {}, {}, { winnerSeat: 1 }], { finished: true, winnerSeat: 1, reason: 'tiebreak' }],
  [[1, 1], [{}, {}, {}, { winnerSeat: null }], { finished: true, winnerSeat: null, reason: 'draw' }],
  [[2, 1], [{}, {}, {}, { winnerSeat: 1 }], { finished: true, winnerSeat: 0, reason: 'rounds' }],
]) test(`RULE: match outcome ${JSON.stringify(scores)} / ${rounds.length} rounds`, () => assert.deepEqual(matchOutcome(scores, rounds), expected))
test('RULE: seeded shuffle is reproducible, preserves input and contains every card once', () => {
  const original = Array.from({ length: 20 }, (_, i) => i)
  const a = shuffleWith(original, mulberry32(42)), b = shuffleWith(original, mulberry32(42))
  assert.deepEqual(a, b); assert.deepEqual([...a].sort((x,y) => x-y), original)
  assert.deepEqual(original, Array.from({ length: 20 }, (_, i) => i))
  assert.notDeepEqual(a, shuffleWith(original, mulberry32(43)))
  assert.deepEqual(shuffleWith([], mulberry32(0)), [])
})
