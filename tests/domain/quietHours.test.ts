import { describe, expect, it } from 'vitest'
import { DEFAULT_QUIET_HOURS, hourInWindow, inQuietHours, parseQuietHours } from '../../src/domain/quietHours.js'

/** 与 Python 测试里的 naive datetime 对应：按宿主本地时间构造。 */
const local = (year: number, month: number, day: number, hour: number, minute = 0) =>
  new Date(year, month - 1, day, hour, minute)

describe('parseQuietHours (ported from QuietHoursParseTests)', () => {
  it('returns the window', () => {
    expect(parseQuietHours('0,8')).toEqual([0, 8])
    expect(parseQuietHours('23,8')).toEqual([23, 8])
  })

  it('tolerates spaces and fullwidth punctuation', () => {
    expect(parseQuietHours(' 0 ， 8 ')).toEqual([0, 8])
    expect(parseQuietHours('23、8')).toEqual([23, 8])
    expect(parseQuietHours('23；8')).toEqual([23, 8])
    expect(parseQuietHours('23;8')).toEqual([23, 8])
    expect(parseQuietHours('23 8')).toEqual([23, 8])
  })

  it('returns null for disabled values', () => {
    for (const raw of ['0,0', '8,8', '', '   ', null, undefined]) {
      expect(parseQuietHours(raw), String(raw)).toBeNull()
    }
  })

  it('returns null for invalid values', () => {
    for (const raw of ['abc', '1', '1,2,3', '24,3', '-1,5', '1.5,3', '0,24']) {
      expect(parseQuietHours(raw), String(raw)).toBeNull()
    }
  })

  it('accepts a two-element list like the Python helper', () => {
    expect(parseQuietHours([0, 8])).toEqual([0, 8])
    expect(parseQuietHours([' 23', '8'])).toEqual([23, 8])
    expect(parseQuietHours([0, 8, 20])).toBeNull()
  })
})

describe('hourInWindow (ported from QuietHoursParseTests)', () => {
  it('handles a same-day window', () => {
    expect(hourInWindow(0, 8, 0)).toBe(true)
    expect(hourInWindow(0, 8, 7)).toBe(true)
    expect(hourInWindow(0, 8, 8)).toBe(false)
    expect(hourInWindow(0, 8, 22)).toBe(false)
  })

  it('handles a window crossing midnight', () => {
    expect(hourInWindow(23, 8, 23)).toBe(true)
    expect(hourInWindow(23, 8, 0)).toBe(true)
    expect(hourInWindow(23, 8, 7)).toBe(true)
    expect(hourInWindow(23, 8, 8)).toBe(false)
    expect(hourInWindow(23, 8, 22)).toBe(false)
  })

  it('is never inside when start equals end', () => {
    expect(hourInWindow(5, 5, 5)).toBe(false)
  })
})

describe('inQuietHours (ported from QuietHoursParseTests)', () => {
  it('uses the injected clock', () => {
    expect(inQuietHours('23,8', local(2026, 1, 1, 2, 30))).toBe(true)
    expect(inQuietHours('23,8', local(2026, 1, 1, 23, 0))).toBe(true)
    expect(inQuietHours('23,8', local(2026, 1, 1, 8, 0))).toBe(false)
    expect(inQuietHours('23,8', local(2026, 1, 1, 12, 0))).toBe(false)
  })

  it('fails open when the setting is missing or invalid', () => {
    const now = local(2026, 1, 1, 3)
    expect(inQuietHours(undefined, now)).toBe(false)
    expect(inQuietHours(null, now)).toBe(false)
    expect(inQuietHours('', now)).toBe(false)
    expect(inQuietHours(DEFAULT_QUIET_HOURS, now)).toBe(false)
    expect(inQuietHours('oops', now)).toBe(false)
  })

  it('defaults to the current local time', () => {
    expect(typeof inQuietHours('0,23')).toBe('boolean')
  })
})
