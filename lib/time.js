// 谷时规则：全部按北京时间计算，不依赖运行机器所在的时区。
export const ZONE = 'Asia/Shanghai'
export const ZONE_OFFSET_MS = 8 * 60 * 60 * 1000
export const MINUTE_MS = 60 * 1000
export const RULE_TEXT = '北京时间周一至周五 09:00–12:00、14:00–18:00 为峰时，其余时段为谷时'

function shanghaiParts(now) {
  const shifted = new Date(now + ZONE_OFFSET_MS)
  return {
    weekday: shifted.getUTCDay(), // 0 是周日
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
  }
}

export function isPeak(now) {
  const { weekday, hour } = shanghaiParts(now)
  if (weekday === 0 || weekday === 6) return false
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

export function isValley(now) {
  return !isPeak(now)
}

/** 谷时返回“现在”；峰时返回当天 12:00 或 18:00 的北京时间。 */
export function nextValleyStart(now) {
  const { hour } = shanghaiParts(now)
  if (!isPeak(now)) return now
  // 峰时只可能是工作日的 9–12 或 14–18，所以谷时起点一定在同一天。
  const boundaryHour = hour < 12 ? 12 : 18
  return Date.UTC(
    new Date(now + ZONE_OFFSET_MS).getUTCFullYear(),
    new Date(now + ZONE_OFFSET_MS).getUTCMonth(),
    new Date(now + ZONE_OFFSET_MS).getUTCDate(),
    boundaryHour,
  ) - ZONE_OFFSET_MS
}

export function formatClock(now) {
  const { hour, minute } = shanghaiParts(now)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}
