import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { hostname } from 'node:os'
import { isLocalHost, registerOriginGuard } from '../origin-guard.js'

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

describe('origin guard against DNS rebinding', () => {
  const build = async (signIn: boolean): Promise<FastifyInstance> => {
    const app = Fastify()
    registerOriginGuard(app, { signIn })
    for (const url of ['/api/config', '/api/health', '/mcp', '/']) app.get(url, async () => ({ ok: true }))
    app.post('/api/config', async () => ({ saved: true }))
    await app.ready()
    return app
  }
  afterEach(() => {
    delete process.env.OPENBRIDGE_PUBLIC_URL
  })

  it('refuses a rebound page, whose requests are same-site and mostly carry no Origin', async () => {
    const app = await build(false)
    const read = await app.inject({ method: 'GET', url: '/api/config', headers: { host: 'evil.example:8582' } })
    expect(read.statusCode).toBe(403)
    expect(read.json().error).toBe('host not allowed')
    const write = await app.inject({
      method: 'POST',
      url: '/api/config',
      headers: { host: 'evil.example:8582', origin: 'http://evil.example:8582' },
    })
    expect(write.statusCode).toBe(403)
    await app.close()
  })

  it('answers at the addresses a home network gives the bridge', async () => {
    const app = await build(false)
    const hosts = ['192.168.1.98:8582', '127.0.0.1:8582', '[::1]:8582', 'localhost:8582', 'nubipi:8582', 'bridge.local']
    for (const host of [...hosts, hostname()]) {
      const res = await app.inject({ method: 'GET', url: '/api/config', headers: { host } })
      expect(res.statusCode, host).toBe(200)
    }
    await app.close()
  })

  it('answers at the address in OPENBRIDGE_PUBLIC_URL and at no other public name', async () => {
    process.env.OPENBRIDGE_PUBLIC_URL = 'https://bridge.example.com'
    const app = await build(false)
    const own = { host: 'bridge.example.com', origin: 'https://bridge.example.com' }
    expect((await app.inject({ method: 'POST', url: '/api/config', headers: own })).statusCode).toBe(200)
    const other = await app.inject({ method: 'GET', url: '/api/config', headers: { host: 'evil.example' } })
    expect(other.statusCode).toBe(403)
    await app.close()
  })

  it('leaves the paths meant for other sites alone', async () => {
    const app = await build(false)
    for (const url of ['/api/health', '/mcp', '/']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: 'bridge.example.com' } })
      expect(res.statusCode, url).toBe(200)
    }
    await app.close()
  })

  it('does not check the host when sign-in gates the API, and still refuses another origin', async () => {
    const app = await build(true)
    const own = { host: 'bridge.example.com', origin: 'https://bridge.example.com' }
    expect((await app.inject({ method: 'GET', url: '/api/config', headers: own })).statusCode).toBe(200)
    const evil = { host: 'bridge.example.com', origin: 'https://evil.example' }
    expect((await app.inject({ method: 'GET', url: '/api/config', headers: evil })).statusCode).toBe(403)
    await app.close()
  })

  it('reads the whole Host, so a name that starts with a local one is still refused', async () => {
    // A comma is legal in a URL host, and a site can make such a name resolve.
    const app = await build(false)
    const host = 'localhost,x.evil.example:8582'
    expect((await app.inject({ method: 'GET', url: '/api/config', headers: { host } })).statusCode).toBe(403)
    const write = await app.inject({ method: 'POST', url: '/api/config', headers: { host, origin: `http://${host}` } })
    expect(write.statusCode).toBe(403)
    const mixed = await app.inject({
      method: 'POST',
      url: '/api/config',
      headers: { host: 'localhost:8582', origin: 'http://localhost:8582,http://evil.example' },
    })
    expect(mixed.statusCode).toBe(403)
    await app.close()
  })

  it('tells a home network name from a public one', () => {
    for (const host of [
      '10.0.0.5',
      '[fe80::1]:8582',
      'LOCALHOST',
      'pi.lan',
      'pi.home.arpa',
      'pi.internal',
      'pi.local.',
    ]) {
      expect(isLocalHost(host), host).toBe(true)
    }
    for (const host of [
      'evil.example',
      'local.evil.example',
      '192.168.1.98.evil.example',
      'evil.example:8582',
      'localhost,evil.example',
      'localhost evil.example',
      'evil.example@localhost',
      '',
    ]) {
      expect(isLocalHost(host), host).toBe(false)
    }
    expect(isLocalHost(undefined)).toBe(false)
  })
})
