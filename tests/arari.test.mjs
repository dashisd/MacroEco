import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyArariQuadrant } from '../src/lib/arari.ts'

test('A-RARI quadrant classification matches the five published states', () => {
  assert.equal(classifyArariQuadrant(80, 70)?.id, 'red')
  assert.equal(classifyArariQuadrant(65, 40)?.id, 'best')
  assert.equal(classifyArariQuadrant(50, 50)?.id, 'range')
  assert.equal(classifyArariQuadrant(25, 70)?.id, 'release')
  assert.equal(classifyArariQuadrant(25, 40)?.id, 'pocket')
})

test('A-RARI quadrant classifier leaves uncovered threshold gaps undefined', () => {
  assert.equal(classifyArariQuadrant(35, 70), null)
  assert.equal(classifyArariQuadrant(80, 50), null)
})
