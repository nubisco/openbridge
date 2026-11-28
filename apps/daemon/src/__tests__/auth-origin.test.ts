import { describe, it, expect } from 'vitest'
import { resolveAuthOrigin } from '../auth.js'

describe('resolveAuthOrigin', () => {
  it('uses ACCORD_AUTH_ORIGIN when it is set, without a trailing slash', () => {
    expect(resolveAuthOrigin('https://accord.nubisco.io', 'https://auth.example/')).toBe('https://auth.example')
  })

  it("falls back to the issuer, Nubisco's included", () => {
    expect(resolveAuthOrigin('https://accord.nubisco.io', undefined)).toBe('https://accord.nubisco.io')
    expect(resolveAuthOrigin('https://id.example', undefined)).toBe('https://id.example')
    expect(resolveAuthOrigin('https://id.example', '  ')).toBe('https://id.example')
  })

  it('is null when no issuer is configured', () => {
    expect(resolveAuthOrigin(null, undefined)).toBeNull()
  })
})
