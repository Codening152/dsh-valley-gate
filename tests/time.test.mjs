import test from 'node:test'
import assert from 'node:assert/strict'
import { isPeak, isValley, nextValleyStart, formatClock, ZONE } from '../lib/time.js'

// 2026-12-23 是周三。
const at = (iso) => Date.parse(iso)

test('工作日北京时间 09:00–12:00 是峰时', () => {
  assert.equal(ZONE, 'Asia/Shanghai')
  assert.equal(isPeak(at('2026-12-23T08:59:59.999+08:00')), false)
  assert.equal(isPeak(at('2026-12-23T09:00:00.000+08:00')), true)
  assert.equal(isPeak(at('2026-12-23T11:59:59.999+08:00')), true)
  assert.equal(isPeak(at('2026-12-23T12:00:00.000+08:00')), false)
})

test('工作日北京时间 14:00–18:00 是峰时', () => {
  assert.equal(isPeak(at('2026-12-23T13:59:59.999+08:00')), false)
  assert.equal(isPeak(at('2026-12-23T14:00:00.000+08:00')), true)
  assert.equal(isPeak(at('2026-12-23T17:59:59.999+08:00')), true)
  assert.equal(isPeak(at('2026-12-23T18:00:00.000+08:00')), false)
})

test('晚上、周末都是谷时（即使是工作日的钟点）', () => {
  assert.equal(isValley(at('2026-12-23T20:00:00+08:00')), true)
  assert.equal(isValley(at('2026-12-24T03:30:00+08:00')), true)
  assert.equal(isPeak(at('2026-12-26T10:00:00+08:00')), false) // 周六
  assert.equal(isPeak(at('2026-12-27T15:00:00+08:00')), false) // 周日
  assert.equal(isValley(at('2026-12-28T09:00:00+08:00')), false) // 周一
})

test('峰时顺延到当天 12:00 或 18:00', () => {
  assert.equal(nextValleyStart(at('2026-12-23T09:00:00+08:00')), at('2026-12-23T12:00:00+08:00'))
  assert.equal(nextValleyStart(at('2026-12-23T11:59:59.999+08:00')), at('2026-12-23T12:00:00+08:00'))
  assert.equal(nextValleyStart(at('2026-12-23T14:00:00+08:00')), at('2026-12-23T18:00:00+08:00'))
  assert.equal(nextValleyStart(at('2026-12-23T17:59:59.999+08:00')), at('2026-12-23T18:00:00+08:00'))
})

test('谷时不会顺延', () => {
  for (const timestamp of [
    at('2026-12-23T12:00:00+08:00'),
    at('2026-12-23T18:00:00+08:00'),
    at('2026-12-26T10:00:00+08:00'),
    at('2026-12-23T23:59:59+08:00'),
  ]) {
    assert.equal(nextValleyStart(timestamp), timestamp)
  }
})

test('按北京时间显示时钟，不受运行机器时区影响', () => {
  assert.equal(formatClock(at('2026-12-23T18:00:00+08:00')), '18:00')
  assert.equal(formatClock(Date.UTC(2026, 11, 23, 16, 5)), '00:05')
})
