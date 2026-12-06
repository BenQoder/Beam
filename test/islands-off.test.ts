import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { beamPlugin } from '../src/vite'
import { CookieSession, __beamCreateBeamInternals } from '../src/createBeam'

describe('apps without React islands', () => {
  it('the core entry does not load the islands runtime; the client entry does', () => {
    const core = fs.readFileSync(path.join(__dirname, '../src/core.ts'), 'utf8')
    const client = fs.readFileSync(path.join(__dirname, '../src/client.ts'), 'utf8')
    expect(core).not.toMatch(/import ['"]\.\/islands['"]/)
    expect(client).toMatch(/import ['"]\.\/islands['"]/)
    expect(client).toMatch(/export \* from ['"]\.\/core['"]/)
  })

  it('beamPlugin({ islands: false }) aliases the client entry to core', () => {
    const alias = (beamPlugin({ islands: false }) as any).config().resolve.alias[0]
    expect(alias.find.test('@benqoder/beam/client')).toBe(true)
    expect(alias.find.test('@benqoder/beam/client-extra')).toBe(false)
    expect(alias.replacement).toBe('@benqoder/beam/core')
    expect((beamPlugin({}) as any).config().resolve).toBeUndefined()
  })

  it('createBeam({ islands: false }) refuses island responses', () => {
    const base = { env: {}, user: null, request: new Request('https://example.com'), session: new CookieSession() }
    const off = __beamCreateBeamInternals.createBeamContext({ ...base, islands: false })
    expect(() => off.island('cart', { count: 1 })).toThrow(/islands are disabled/)
    expect(() => off.removeIsland('cart')).toThrow(/islands are disabled/)

    const on = __beamCreateBeamInternals.createBeamContext(base)
    expect(on.island('cart', { count: 1 })).toEqual({ islands: { cart: { count: 1 } } })
    expect('islands' in on).toBe(false)
  })
})
