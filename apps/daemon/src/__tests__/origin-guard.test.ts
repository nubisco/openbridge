import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { registerOriginGuard } from '../origin-guard.js'

describe('origin guard', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = Fastify()
    registerOriginGuard(app)
    for (const url of ['/api/devices', '/api/health', '/ws/shell', '/mcp', '/oauth/token', '/']) {
      app.get(url, async () => ({ ok: true }))
    }
    app.post('/api/devices/lamp/control', async () => ({ ok: true }))
    await app.ready()
  })
  afterAll(() => app.close())

  const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string>) =>
    app.inject({ method, url, headers: { host: 'bridge.local:8582', ...headers } })

  it('refuses the API and the sockets to another site', async () => {
    const evil = { origin: 'https://evil.example' }
    expect((await call('GET', '/api/devices', evil)).statusCode).toBe(403)
    expect((await call('POST', '/api/devices/lamp/control', evil)).statusCode).toBe(403)
    expect((await call('GET', '/ws/shell', evil)).statusCode).toBe(403)
  })

  it('refuses another spelling of a guarded path', async () => {
    const res = await call('GET', '/API/%64evices', { origin: 'https://evil.example' })
    expect(res.statusCode).toBe(403)
  })

  it('lets its own page in at the address the request was sent to', async () => {
    expect((await call('GET', '/api/devices', { origin: 'http://bridge.local:8582' })).statusCode).toBe(200)
  })

  it('refuses another site that names itself in X-Forwarded-Host', async () => {
    // Page JavaScript may set this header, so it proves nothing about a proxy.
    const forged = { origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' }
    expect((await call('GET', '/api/devices', forged)).statusCode).toBe(403)
    expect((await call('POST', '/api/devices/lamp/control', forged)).statusCode).toBe(403)
    expect((await call('GET', '/ws/shell', forged)).statusCode).toBe(403)
  })

  describe('behind a proxy that rewrites the host', () => {
    const proxied = { host: 'localhost:8582', origin: 'https://openbridge.example.test' }
    afterEach(() => {
      delete process.env.OPENBRIDGE_PUBLIC_URL
    })

    it('lets its own page in when OPENBRIDGE_PUBLIC_URL names that address', async () => {
      process.env.OPENBRIDGE_PUBLIC_URL = 'https://openbridge.example.test/'
      expect((await call('GET', '/api/devices', proxied)).statusCode).toBe(200)
    })

    it('refuses that page when the address is not configured, whatever the proxy forwards', async () => {
      const res = await call('GET', '/api/devices', { ...proxied, 'x-forwarded-host': 'openbridge.example.test' })
      expect(res.statusCode).toBe(403)
    })

    it('still refuses another site when the address is configured', async () => {
      process.env.OPENBRIDGE_PUBLIC_URL = 'https://openbridge.example.test'
      const forged = { host: 'localhost:8582', origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' }
      expect((await call('GET', '/api/devices', forged)).statusCode).toBe(403)
    })

    it('ignores an OPENBRIDGE_PUBLIC_URL it cannot read', async () => {
      process.env.OPENBRIDGE_PUBLIC_URL = 'not a url'
      expect((await call('GET', '/api/devices', proxied)).statusCode).toBe(403)
      expect((await call('GET', '/api/devices', { origin: 'http://bridge.local:8582' })).statusCode).toBe(200)
    })
  })

  it('lets clients that are not browsers in', async () => {
    expect((await call('GET', '/api/devices', {})).statusCode).toBe(200)
  })

  it('refuses an origin it cannot read', async () => {
    expect((await call('GET', '/api/devices', { origin: 'null' })).statusCode).toBe(403)
  })

  it('leaves the paths meant for other sites alone', async () => {
    const evil = { origin: 'https://claude.example' }
    expect((await call('GET', '/mcp', evil)).statusCode).toBe(200)
    expect((await call('GET', '/oauth/token', evil)).statusCode).toBe(200)
    expect((await call('GET', '/api/health', evil)).statusCode).toBe(200)
    expect((await call('GET', '/', evil)).statusCode).toBe(200)
  })
})
