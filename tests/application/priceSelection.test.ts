import { describe, expect, it } from 'vitest'
import { PriceCandidateCache } from '../../src/application/price/candidates.js'
import { PriceSelectionService } from '../../src/application/price/priceSelection.js'
import { ItadGame } from '../../src/infrastructure/itad/client.js'

const game = (id: string) => new ItadGame(id, id, '', '', '', id)

describe('PriceSelectionService', () => {
  it('consumes only a valid in-range selection for the same session', () => {
    let now = 100
    const service = new PriceSelectionService(new PriceCandidateCache(() => now))
    service['cache'].put('a', [game('1'), game('2')])
    service['cache'].put('b', [game('3')])
    expect(service.intercept('b', '1').consumed).toBe(true)
    expect(service.intercept('a', '1')).toMatchObject({ consumed: true, selected: { sessionKey: 'a' }, index: 0 })
    expect(service.intercept('a', '1').consumed).toBe(false)
  })

  it('leaves ordinary and invalid numeric messages untouched', () => {
    const service = new PriceSelectionService(new PriceCandidateCache(() => 100))
    service['cache'].put('a', [game('1')])
    expect(service.intercept('a', 'hello')).toEqual({ consumed: false, expired: null })
    expect(service.intercept('a', '2')).toEqual({ consumed: false, expired: null })
    expect(service.intercept('a', '1').consumed).toBe(true)
  })

  it('reports expired candidates and removes them', () => {
    let now = 100
    const service = new PriceSelectionService(new PriceCandidateCache(() => now))
    service['cache'].put('a', [game('1')])
    now += 181
    expect(service.intercept('a', '1')).toMatchObject({ consumed: false, expired: { sessionKey: 'a' } })
    expect(service.intercept('a', '1')).toEqual({ consumed: false, expired: null })
  })
})
