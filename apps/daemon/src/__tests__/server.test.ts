import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// Test config in a temp directory: mirrors ~/.openbridge structure
const TEST_HOME = join(tmpdir(), `openbridge-test-${Date.now()}`)
const TEST_DIR = join(TEST_HOME, '.openbridge')
const CONFIG_PATH = join(TEST_DIR, 'config.json')
const PLUGINS_DIR = join(TEST_DIR, 'plugins')
const HB_PLUGINS_DIR = join(PLUGINS_DIR, 'homebridge')
const OB_PLUGINS_DIR = join(PLUGINS_DIR, 'openbridge')

// The port written into the test config.json. Distinct from the port a test
// server actually binds: see listen() below.
const TEST_PORT = 19582

// Set by listen() to whatever port the OS handed the current test server.
let BASE = ''

/**
 * Start a test server on an ephemeral port and point BASE at it.
 *
 * Every server here used to bind one hardcoded port. When an instance was slow
 * to release it the next listen() blocked until the test timed out, and the
 * test after that reached the *previous* server, which no longer had this
 * test's mocks installed, so it failed with a confusing wrong-status assertion
 * rather than anything resembling the real cause. Letting the OS pick the port
 * removes the contention entirely.
 */
async function listen(server: { listen: (opts: object) => Promise<unknown>; server: { address: () => unknown } }) {
  await server.listen({ port: 0, host: '127.0.0.1' })
  const address = server.server.address() as { port: number }
  BASE = `http://localhost:${address.port}`
}

function writeConfig(config: Record<string, unknown>) {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2))
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
}

const baseConfig = {
  bridge: {
    name: 'Test Bridge',
    port: TEST_PORT,
    hapPort: 59826,
    pincode: '111-22-333',
    logLevel: 'error',
  },
  platforms: [],
  plugins: [
    {
      name: 'test-native-plugin',
      enabled: true,
      config: { foo: 'bar' },
    },
  ],
  disabledPlugins: [],
}

describe('OpenBridge Server API', () => {
  beforeAll(() => {
    // Create test directories
    mkdirSync(TEST_DIR, { recursive: true })
    mkdirSync(HB_PLUGINS_DIR, { recursive: true })
    mkdirSync(OB_PLUGINS_DIR, { recursive: true })

    // Set env vars before importing daemon
    process.env.HOME = TEST_HOME
    process.env.OPENBRIDGE_VERSION = '0.0.0-test'
  })

  afterAll(() => {
    try {
      rmSync(TEST_HOME, { recursive: true, force: true })
    } catch {
      /* ignore cleanup errors */
    }
  })

  describe('Health & System', () => {
    beforeEach(() => {
      writeConfig(baseConfig)
    })

    it('GET /api/health returns status ok', async () => {
      // Import server lazily to pick up env changes
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/health`)
        const data = await res.json()

        expect(res.status).toBe(200)
        expect(data.status).toBe('ok')
        expect(data.version).toBe('0.0.0-test')
        expect(data.timestamp).toBeDefined()
      } finally {
        await server.close()
      }
    })

    it('GET /api/qr returns null when no HAP bridge', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/qr`)
        const data = await res.json()

        expect(data.setupURI).toBeNull()
        expect(data.pincode).toBeNull()
      } finally {
        await server.close()
      }
    })

    it('GET /api/qr returns pairing info when HAP bridge is set', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const hapInfo = { setupURI: 'X-HM://test', pincode: '111-22-333' }
      const server = await createServer(registry, null, hapInfo, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/qr`)
        const data = await res.json()

        expect(data.setupURI).toBe('X-HM://test')
        expect(data.pincode).toBe('111-22-333')
      } finally {
        await server.close()
      }
    })
  })

  describe('Plugin Management', () => {
    it('GET /api/plugins returns registered plugins', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      // Register a test plugin
      registry.register({
        manifest: { name: 'test-plugin', version: '1.0.0', description: 'A test' },
      })
      registry.updateStatus('test-plugin', 'running')

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/plugins`)
        const data = await res.json()

        expect(data.plugins).toHaveLength(1)
        expect(data.plugins[0].manifest.name).toBe('test-plugin')
        expect(data.plugins[0].status).toBe('running')
      } finally {
        await server.close()
      }
    })

    it("carries a device's declared actions through to the UI, and runs one", async () => {
      // A reboot is spelled differently on every device family and missing from
      // most, so the plugin declares what it has and the product renders only
      // that. The descriptor is what makes the button appear; the control that
      // shares its id is what runs.
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const instance: any = registry.register({ manifest: { name: 'actions-plugin', version: '1.0.0' } })
      registry.updateStatus('actions-plugin', 'running')
      instance.devices = {
        'dev-1': {
          id: 'dev-1',
          name: 'Pool Filter',
          widgetType: 'switch',
          pluginId: 'actions-plugin',
          actions: [{ id: 'reboot', label: 'Reboot', confirm: 'The whole box restarts.' }],
        },
      }

      let ran = 0
      const controls = new Map<string, (value: unknown) => void | Promise<void>>([['dev-1::reboot', () => void ran++]])

      const server = await createServer(registry, null, null, [], new Set(), controls)
      await listen(server)

      try {
        const listed = await (await fetch(`${BASE}/api/devices`)).json()
        const device = listed.devices.find((d: any) => d.id === 'dev-1')
        expect(device.actions).toEqual([{ id: 'reboot', label: 'Reboot', confirm: 'The whole box restarts.' }])

        const res = await fetch(`${BASE}/api/devices/dev-1/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ control: 'reboot', value: true }),
        })
        expect(res.status).toBe(200)
        expect(ran).toBe(1)
      } finally {
        await server.close()
      }
    })

    it('reports a device that has stopped answering, rather than showing it as fine', async () => {
      // The outage this exists for: the plugin kept running while the devices
      // it polls had moved and gone silent, so every indicator stayed green.
      // Plugin status and device health are different questions.
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const instance: any = registry.register({ manifest: { name: 'health-plugin', version: '1.0.0' } })
      registry.updateStatus('health-plugin', 'running')
      instance.devices = {
        fresh: { id: 'fresh', name: 'Gate', widgetType: 'gate', pluginId: 'health-plugin' },
        silent: { id: 'silent', name: 'Pool Filter', widgetType: 'switch', pluginId: 'health-plugin' },
        never: { id: 'never', name: 'New Thing', widgetType: 'switch', pluginId: 'health-plugin' },
      }
      instance.telemetry = {
        fresh: { _updatedAt: new Date().toISOString() },
        silent: { _updatedAt: new Date(Date.now() - 36 * 3600 * 1000).toISOString() },
        never: {},
      }

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const { devices } = await (await fetch(`${BASE}/api/devices`)).json()
        const byId = Object.fromEntries(devices.map((d: any) => [d.id, d]))

        expect(byId.fresh.health.status).toBe('ok')
        expect(byId.fresh.health.reason).toBeNull()

        expect(byId.silent.health.status).toBe('stale')
        expect(byId.silent.health.reason).toMatch(/36 hours/)
        // The plugin is healthy, so the device must be blamed, not the plugin.
        expect(byId.silent.pluginStatus).toBe('running')

        // Never reported is not the same as broken.
        expect(byId.never.health.status).toBe('unknown')
      } finally {
        await server.close()
      }
    })

    it('persists a Homebridge plugin by package name, not the platform name it registers under', async () => {
      // The loader looks plugins up by npm package name. A compat plugin is
      // registered under its *platform* name, so persisting the registry id
      // wrote a key the loader never matched and the plugin started anyway.
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const instance = registry.register({ manifest: { name: 'ShellyDS9', version: '?.?.?' } }, 'ShellyDS9')
      instance.source = 'homebridge'
      instance.platformName = 'ShellyDS9'
      instance.packageName = 'homebridge-shelly-ds9'

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        await fetch(`${BASE}/api/plugins/ShellyDS9/disabled`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disabled: true }),
        })

        const disabled = (readConfig() as any).disabledPlugins
        expect(disabled).toContain('homebridge-shelly-ds9')
        expect(disabled).not.toContain('ShellyDS9')
      } finally {
        await server.close()
      }
    })

    it('clears a stale entry written under the old platform-name key when re-enabling', async () => {
      writeConfig({ ...baseConfig, disabledPlugins: ['ShellyDS9'] })
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const instance = registry.register({ manifest: { name: 'ShellyDS9', version: '?.?.?' } }, 'ShellyDS9')
      instance.source = 'homebridge'
      instance.platformName = 'ShellyDS9'
      instance.packageName = 'homebridge-shelly-ds9'

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        await fetch(`${BASE}/api/plugins/ShellyDS9/disabled`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disabled: false }),
        })

        // Both aliases must go, or the plugin stays off despite the toggle.
        expect((readConfig() as any).disabledPlugins).toEqual([])
      } finally {
        await server.close()
      }
    })

    it('POST /api/plugins/:id/disabled toggles disabled state', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      registry.register({
        manifest: { name: 'toggle-test', version: '1.0.0' },
      })
      registry.updateStatus('toggle-test', 'running')

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        // Disable
        const res1 = await fetch(`${BASE}/api/plugins/toggle-test/disabled`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disabled: true }),
        })
        const data1 = await res1.json()
        expect(data1.disabled).toBe(true)

        // Verify persisted to config
        const cfg = readConfig()
        expect((cfg as any).disabledPlugins).toContain('toggle-test')

        // Re-enable
        const res2 = await fetch(`${BASE}/api/plugins/toggle-test/disabled`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disabled: false }),
        })
        const data2 = await res2.json()
        expect(data2.disabled).toBe(false)

        const cfg2 = readConfig()
        expect((cfg2 as any).disabledPlugins).not.toContain('toggle-test')
      } finally {
        await server.close()
      }
    })
  })

  describe('Config Management', () => {
    it('GET /api/config returns config content', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/config`)
        const data = await res.json()

        expect(data.content).toBeDefined()
        const parsed = JSON.parse(data.content)
        expect(parsed.bridge.name).toBe('Test Bridge')
      } finally {
        await server.close()
      }
    })

    it('POST /api/config saves valid JSON', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const newConfig = { ...baseConfig, bridge: { ...baseConfig.bridge, name: 'Updated Bridge' } }
        const res = await fetch(`${BASE}/api/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: JSON.stringify(newConfig, null, 2) }),
        })

        expect(res.ok).toBe(true)

        // Verify file was written
        const saved = readConfig()
        expect((saved as any).bridge.name).toBe('Updated Bridge')
      } finally {
        await server.close()
      }
    })

    it('POST /api/config rejects invalid JSON', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'not valid json {{' }),
        })

        expect(res.ok).toBe(false)
      } finally {
        await server.close()
      }
    })
  })

  describe('Bridge Config', () => {
    it('GET /api/bridge returns bridge settings', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/bridge`)
        const data = await res.json()

        expect(data.name).toBe('Test Bridge')
        expect(data.port).toBe(TEST_PORT)
        expect(data.pincode).toBe('111-22-333')
      } finally {
        await server.close()
      }
    })

    it('POST /api/bridge updates bridge config', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/bridge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'New Bridge Name' }),
        })
        expect(res.ok).toBe(true)

        const saved = readConfig()
        expect((saved as any).bridge.name).toBe('New Bridge Name')
      } finally {
        await server.close()
      }
    })
  })

  describe('Device Management', () => {
    it('GET /api/devices returns devices from registry', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      // Register a plugin with devices
      const instance = registry.register({
        manifest: { name: 'device-plugin', version: '1.0.0' },
      })
      instance.devices = {
        'dev-1': {
          id: 'dev-1',
          name: 'Test Switch',
          widgetType: 'switch',
          pluginId: 'device-plugin',
        },
      }
      instance.telemetry = {
        'dev-1': { active: true, _updatedAt: new Date().toISOString() },
      }
      registry.updateStatus('device-plugin', 'running')

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/devices`)
        const data = await res.json()

        expect(data.devices).toHaveLength(1)
        expect(data.devices[0].id).toBe('dev-1')
        expect(data.devices[0].name).toBe('Test Switch')
        expect(data.devices[0].telemetry.active).toBe(true)
        expect(data.devices[0].pluginStatus).toBe('running')
      } finally {
        await server.close()
      }
    })

    it('POST /api/devices/:id/control calls registered handler', async () => {
      writeConfig(baseConfig)
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      let controlledValue: unknown = null
      const controls = new Map<string, (value: unknown) => void>()
      controls.set('dev-1::active', (value) => {
        controlledValue = value
      })

      // Register device
      const instance = registry.register({
        manifest: { name: 'ctrl-plugin', version: '1.0.0' },
      })
      instance.devices = {
        'dev-1': { id: 'dev-1', name: 'Switch', widgetType: 'switch', pluginId: 'ctrl-plugin' },
      }
      registry.updateStatus('ctrl-plugin', 'running')

      const server = await createServer(registry, null, null, [], new Set(), controls)
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/devices/dev-1/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ control: 'active', value: false }),
        })

        expect(res.ok).toBe(true)
        expect(controlledValue).toBe(false)
      } finally {
        await server.close()
      }
    })
  })

  describe('Marketplace Uninstall', () => {
    it('DELETE /api/marketplace/uninstall prunes config.plugins', async () => {
      const config = {
        ...baseConfig,
        plugins: [
          { name: 'keep-this', config: {} },
          { name: 'remove-this', config: {} },
        ],
      }
      writeConfig(config)

      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      // Register the plugin to be removed
      registry.register({
        manifest: { name: 'remove-this', version: '1.0.0' },
      })

      // Create a proper npm package structure so npm uninstall works
      writeFileSync(join(HB_PLUGINS_DIR, 'package.json'), JSON.stringify({ dependencies: { 'remove-this': '1.0.0' } }))
      const pkgDir = join(HB_PLUGINS_DIR, 'node_modules', 'remove-this')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), '{"name":"remove-this","version":"1.0.0"}')

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/marketplace/uninstall/remove-this`, {
          method: 'DELETE',
        })
        const data = await res.json()

        expect(data.uninstalled).toBe('remove-this')

        // Verify plugin removed from config
        const saved = readConfig()
        const plugins = (saved as any).plugins as { name: string }[]
        expect(plugins).toHaveLength(1)
        expect(plugins[0].name).toBe('keep-this')

        // Verify removed from registry
        expect(registry.get('remove-this')).toBeUndefined()
      } finally {
        await server.close()
      }
    })

    it('DELETE /api/marketplace/uninstall prunes config.platforms', async () => {
      const config = {
        ...baseConfig,
        platforms: [
          { platform: 'KeepPlatform', plugin: `${HB_PLUGINS_DIR}/node_modules/keep-plugin/dist/index.js` },
          { platform: 'RemovePlatform', plugin: `${HB_PLUGINS_DIR}/node_modules/remove-plugin/dist/index.js` },
        ],
      }
      writeConfig(config)

      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      // Create proper npm package structure
      writeFileSync(
        join(HB_PLUGINS_DIR, 'package.json'),
        JSON.stringify({ dependencies: { 'remove-plugin': '1.0.0' } }),
      )
      const pkgDir = join(HB_PLUGINS_DIR, 'node_modules', 'remove-plugin')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), '{"name":"remove-plugin","version":"1.0.0"}')

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/marketplace/uninstall/remove-plugin`, {
          method: 'DELETE',
        })

        expect(res.ok).toBe(true)

        const saved = readConfig()
        const platforms = (saved as any).platforms as { platform: string }[]
        expect(platforms).toHaveLength(1)
        expect(platforms[0].platform).toBe('KeepPlatform')
      } finally {
        await server.close()
      }
    })
  })

  describe('Accord sign-in callback (multi-account rules)', () => {
    const ISSUER = 'https://accord.test'
    const KID = 'test-key'
    let keyPair: CryptoKeyPair
    let publicJwk: JsonWebKey & { kid: string; alg: string; use: string }

    beforeAll(async () => {
      keyPair = (await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify'],
      )) as CryptoKeyPair
      publicJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' }
    })

    async function signJwt(
      claims: Record<string, unknown>,
      header: Record<string, unknown> = { alg: 'RS256', kid: KID },
      privateKey: CryptoKey = keyPair.privateKey,
    ): Promise<string> {
      const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
      const signingInput = `${enc(header)}.${enc(claims)}`
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, Buffer.from(signingInput))
      return `${signingInput}.${Buffer.from(sig).toString('base64url')}`
    }

    /** The shape Accord signs for an app's sign-in (accord src/identity/lib/app-token.ts). */
    function baseClaims(): Record<string, unknown> {
      const now = Math.floor(Date.now() / 1000)
      return {
        sub: 'u-jose',
        email: 'jose@nubisco.io',
        role: 'admin',
        app_id: '6f1c2e0a-0000-4000-8000-000000000001',
        app: 'openbridge',
        aud: 'openbridge',
        iss: ISSUER,
        iat: now,
        exp: now + 300,
      }
    }

    /** `member` answers Accord's members route; with it, the client credentials are set. */
    async function withAuthServer(
      fn: (base: string) => Promise<void>,
      member?: () => Response,
      issuerEnv: string = ISSUER,
    ) {
      writeConfig(baseConfig)
      process.env.ACCORD_ENABLED = 'true'
      process.env.ACCORD_ISSUER = issuerEnv
      process.env.ACCORD_APP_ID = 'openbridge'
      if (member) {
        process.env.ACCORD_CLIENT_ID = 'client-test'
        process.env.ACCORD_CLIENT_SECRET = 'not-a-real-secret'
      }

      const realFetch = globalThis.fetch
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url === `${ISSUER}/.well-known/jwks.json`) {
          return Promise.resolve(new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 }))
        }
        if (member && url === `${ISSUER}/api/auth/token`) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'm2m', expires_in: 300 }), { status: 200 }),
          )
        }
        if (member && url.startsWith(`${ISSUER}/api/m2m/members/`)) return Promise.resolve(member())
        return realFetch(input, init)
      })

      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const server = await createServer(new PluginRegistry(), null, null, [], new Set(), new Map())
      await listen(server)

      try {
        await fn(BASE)
      } finally {
        fetchSpy.mockRestore()
        delete process.env.ACCORD_ENABLED
        delete process.env.ACCORD_ISSUER
        delete process.env.ACCORD_APP_ID
        delete process.env.ACCORD_CLIENT_ID
        delete process.env.ACCORD_CLIENT_SECRET
        await server.close()
      }
    }

    async function postCallback(base: string, body: Record<string, unknown>, route = '/auth/accord/callback') {
      return fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    }

    it('accepts a valid token for this app and sets a session cookie', async () => {
      await withAuthServer(async (base) => {
        const res = await postCallback(base, { token: await signJwt(baseClaims()) })
        expect(res.status).toBe(200)
        expect(res.headers.get('set-cookie')).toContain('openbridge_session=')
        const data = await res.json()
        expect(data.user).toEqual({ id: 'u-jose', email: 'jose@nubisco.io' })
      })
    })

    it('still answers on the route names from before Accord, for one release', async () => {
      await withAuthServer(async (base) => {
        const res = await postCallback(base, { token: await signJwt(baseClaims()) }, '/auth/platform/callback')
        expect(res.status).toBe(200)
        const config = await fetch(`${base}/auth/platform/config`)
        expect((await config.json()).enabled).toBe(true)
      })
    })

    it('rejects a token that names no app at all', async () => {
      await withAuthServer(async (base) => {
        const { app: _app, aud: _aud, ...claims } = baseClaims()
        const res = await postCallback(base, { token: await signJwt(claims) })
        expect(res.status).toBe(401)
        expect((await res.json()).error).toBe('wrong_app')
      })
    })

    it('rejects a token issued to a different app', async () => {
      await withAuthServer(async (base) => {
        const res = await postCallback(base, {
          token: await signJwt({ ...baseClaims(), app: 'analytics', aud: 'analytics' }),
        })
        expect(res.status).toBe(401)
        expect((await res.json()).error).toBe('wrong_app')
      })
    })

    it('rejects a renewal whose subject changed (expected_sub mismatch)', async () => {
      await withAuthServer(async (base) => {
        const res = await postCallback(base, { token: await signJwt(baseClaims()), expected_sub: 'u-tools' })
        expect(res.status).toBe(409)
        expect((await res.json()).error).toBe('subject_mismatch')
      })
    })

    it('refuses a person Accord no longer counts as a member, even with a fresh token', async () => {
      await withAuthServer(
        async (base) => {
          const res = await postCallback(base, { token: await signJwt(baseClaims()) })
          expect(res.status).toBe(403)
          expect((await res.json()).error).toBe('not_a_member')
          expect(res.headers.get('set-cookie')).toBeNull()
        },
        () => new Response(JSON.stringify({ error: 'not_a_member' }), { status: 404 }),
      )
    })

    it('lets a person in on the token alone when Accord cannot be asked', async () => {
      await withAuthServer(
        async (base) => {
          const res = await postCallback(base, { token: await signJwt(baseClaims()) })
          expect(res.status).toBe(200)
        },
        () => new Response('bad gateway', { status: 502 }),
      )
    })

    it('reads the old PLATFORM_* names when the new ones are not set', async () => {
      const { loadAuthConfig } = await import('../auth.js')
      process.env.PLATFORM_ENABLED = 'true'
      process.env.PLATFORM_ISSUER = 'https://legacy.test/'
      process.env.PLATFORM_APP_ID = 'legacy-app'
      try {
        const config = loadAuthConfig()
        expect(config.enabled).toBe(true)
        expect(config.issuer).toBe('https://legacy.test')
        expect(config.appId).toBe('legacy-app')
        process.env.ACCORD_ISSUER = 'https://accord.test'
        expect(loadAuthConfig().issuer).toBe('https://accord.test')
      } finally {
        delete process.env.PLATFORM_ENABLED
        delete process.env.PLATFORM_ISSUER
        delete process.env.PLATFORM_APP_ID
        delete process.env.ACCORD_ISSUER
      }
    })

    it('accepts a renewal when the subject matches expected_sub', async () => {
      await withAuthServer(async (base) => {
        const res = await postCallback(base, { token: await signJwt(baseClaims()), expected_sub: 'u-jose' })
        expect(res.status).toBe(200)
      })
    })

    // The same tokens are let in and turned away, with the same answers, as by
    // the verifier OpenBridge used to carry a copy of (apps/daemon/src/accord-client.ts
    // before 2026-11-30). Every row passed against that copy before it was
    // replaced by @nubisco/accord-client, and passes against the library now.
    describe('the same tokens as before the shared library', () => {
      const now = () => Math.floor(Date.now() / 1000)
      type TCase = [name: string, token: () => Promise<string>, status: number, error?: string]
      const cases: TCase[] = [
        ['a sign-in token for openbridge', () => signJwt(baseClaims()), 200],
        ['one that names the app in `app` only', () => signJwt({ ...baseClaims(), aud: undefined }), 200],
        [
          'one whose `aud` is a list that names openbridge',
          () => signJwt({ ...baseClaims(), aud: ['x', 'openbridge'] }),
          200,
        ],
        [
          'one whose `app` is openbridge, whatever `aud` says',
          () => signJwt({ ...baseClaims(), aud: 'analytics' }),
          200,
        ],
        ['one issued a little ahead of this clock', () => signJwt({ ...baseClaims(), iat: now() + 30 }), 200],
        ['one about to expire', () => signJwt({ ...baseClaims(), exp: now() + 2 }), 200],
        [
          'one for another app',
          () => signJwt({ ...baseClaims(), app: 'analytics', aud: 'analytics' }),
          401,
          'wrong_app',
        ],
        [
          'one whose `app` is another app, even when `aud` names openbridge',
          () => signJwt({ ...baseClaims(), app: 'analytics', aud: 'openbridge' }),
          401,
          'wrong_app',
        ],
        ['one that names no app', () => signJwt({ ...baseClaims(), app: undefined, aud: undefined }), 401, 'wrong_app'],
        ['one that expired seconds ago', () => signJwt({ ...baseClaims(), exp: now() - 10 }), 401, 'invalid_token'],
        [
          'one for another app that expired seconds ago',
          () => signJwt({ ...baseClaims(), app: 'analytics', aud: 'analytics', exp: now() - 10 }),
          401,
          'invalid_token',
        ],
        ['one that expired hours ago', () => signJwt({ ...baseClaims(), exp: now() - 7200 }), 401, 'invalid_token'],
        ['one from another issuer', () => signJwt({ ...baseClaims(), iss: 'https://evil.test' }), 401, 'invalid_token'],
        [
          'one whose issuer has a trailing slash',
          () => signJwt({ ...baseClaims(), iss: `${ISSUER}/` }),
          401,
          'invalid_token',
        ],
        [
          'one signed by a key Accord does not publish, under its kid',
          async () => {
            const other = (await crypto.subtle.generateKey(
              {
                name: 'RSASSA-PKCS1-v1_5',
                modulusLength: 2048,
                publicExponent: new Uint8Array([1, 0, 1]),
                hash: 'SHA-256',
              },
              true,
              ['sign', 'verify'],
            )) as CryptoKeyPair
            return signJwt(baseClaims(), { alg: 'RS256', kid: KID }, other.privateKey)
          },
          401,
          'invalid_token',
        ],
        [
          'one with a kid Accord does not publish',
          () => signJwt(baseClaims(), { alg: 'RS256', kid: 'other' }),
          401,
          'invalid_token',
        ],
        ['one with no kid', () => signJwt(baseClaims(), { alg: 'RS256' }), 401, 'invalid_token'],
        ['one that asks for HS256', () => signJwt(baseClaims(), { alg: 'HS256', kid: KID }), 401, 'invalid_token'],
        [
          'one that asks for no algorithm',
          () => signJwt(baseClaims(), { alg: 'none', kid: KID }),
          401,
          'invalid_token',
        ],
        [
          'one whose payload was changed after signing',
          async () => {
            const [h, , sig] = (await signJwt(baseClaims())).split('.')
            const forged = Buffer.from(JSON.stringify({ ...baseClaims(), sub: 'u-someone-else' })).toString('base64url')
            return `${h}.${forged}.${sig}`
          },
          401,
          'invalid_token',
        ],
        ['something that is not a JWT', async () => 'not-a-jwt', 401, 'invalid_token'],
      ]

      it.each(cases)('%s', async (_name, token, status, error) => {
        await withAuthServer(async (base) => {
          const res = await postCallback(base, { token: await token() })
          expect(res.status).toBe(status)
          if (error) expect((await res.json()).error).toBe(error)
        })
      })

      // Tokens Accord never signs for a sign-in, which the copy let through and
      // the library turns away: a machine's or an agent's token, an ID token,
      // and tokens missing a claim every sign-in token carries.
      const refusedNow: [name: string, claims: () => Record<string, unknown>][] = [
        ['a machine token for openbridge', () => ({ ...baseClaims(), gty: 'client_credentials', token_use: 'access' })],
        ['a token an agent holds for someone', () => ({ ...baseClaims(), act: { sub: 'agent' } })],
        ['an ID token', () => ({ ...baseClaims(), nonce: 'n', auth_time: now() })],
        ['a token with no app_id', () => ({ ...baseClaims(), app_id: undefined })],
        ['a token that names openbridge in `aud` only', () => ({ ...baseClaims(), app: undefined })],
        ['a token with no subject', () => ({ ...baseClaims(), sub: undefined })],
        ['a token with no expiry', () => ({ ...baseClaims(), exp: undefined })],
        ['a token issued minutes ahead of this clock', () => ({ ...baseClaims(), iat: now() + 600 })],
      ]

      it.each(refusedNow)('turns away %s, which the copied verifier let in', async (_name, claims) => {
        await withAuthServer(async (base) => {
          const res = await postCallback(base, { token: await signJwt(claims()) })
          expect(res.status).toBe(401)
          expect((await res.json()).error).toBe('invalid_token')
        })
      })

      it('still trims a trailing slash from the configured issuer', async () => {
        await withAuthServer(
          async (base) => {
            const res = await postCallback(base, { token: await signJwt(baseClaims()) })
            expect(res.status).toBe(200)
          },
          undefined,
          `${ISSUER}/`,
        )
      })
    })
  })

  describe('Update Check', () => {
    beforeEach(() => {
      writeConfig(baseConfig)
    })

    it('GET /api/updates/check reads the latest version from the npm registry', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      // Release notes come from GitHub and are cosmetic, so a rate-limited API
      // must not stop the check from offering the update.
      const realFetch = globalThis.fetch
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url.startsWith('https://registry.npmjs.org/')) {
          return Promise.resolve(new Response('{"version":"9.9.9"}', { status: 200 }))
        }
        if (url.startsWith('https://api.github.com/')) {
          return Promise.resolve(new Response('{"message":"API rate limit exceeded"}', { status: 403 }))
        }
        return realFetch(input, init)
      })

      try {
        const res = await fetch(`${BASE}/api/updates/check`)
        const data = await res.json()

        expect(res.status).toBe(200)
        expect(data.current).toBe('0.0.0-test')
        expect(data.latest).toBe('9.9.9')
        expect(data.updateAvailable).toBe(true)
        expect(data.releaseUrl).toBe('https://github.com/nubisco/openbridge/releases/tag/v9.9.9')
        expect(data.releaseNotes).toBeNull()
      } finally {
        fetchSpy.mockRestore()
        await server.close()
      }
    })

    it('GET /api/updates/check reports latest null when the registry is unreachable', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      const realFetch = globalThis.fetch
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url.startsWith('https://registry.npmjs.org/') || url.includes('github.com')) {
          return Promise.reject(new TypeError('fetch failed'))
        }
        return realFetch(input, init)
      })

      try {
        const res = await fetch(`${BASE}/api/updates/check`)
        const data = await res.json()

        expect(res.status).toBe(200)
        expect(data.current).toBe('0.0.0-test')
        expect(data.latest).toBeNull()
        expect(data.updateAvailable).toBe(false)
      } finally {
        fetchSpy.mockRestore()
        await server.close()
      }
    })

    // A test run is a source checkout, which has no supervisor to restart it,
    // so the check must offer instructions rather than a self-update button.
    it('GET /api/updates/check reports the install method and its manual command', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      const realFetch = globalThis.fetch
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url.startsWith('https://registry.npmjs.org/')) {
          return Promise.resolve(new Response('{"version":"9.9.9"}', { status: 200 }))
        }
        if (url.includes('github.com')) return Promise.reject(new TypeError('fetch failed'))
        return realFetch(input, init)
      })

      try {
        const data = await (await fetch(`${BASE}/api/updates/check`)).json()

        expect(data.updateMethod).toBe('manual')
        expect(data.installMethod).toBe('source')
        expect(data.updateCommand).toContain('git pull')
        expect(data.pinnedTo).toBeNull()
      } finally {
        fetchSpy.mockRestore()
        await server.close()
      }
    })

    it('POST /api/updates/apply refuses when the install cannot replace itself', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      try {
        const res = await fetch(`${BASE}/api/updates/apply`, { method: 'POST' })
        expect(res.status).toBe(503)
        expect((await res.json()).message).toContain('cannot update itself')
      } finally {
        await server.close()
      }
    })
  })

  describe('Device Metrics', () => {
    beforeEach(() => {
      writeConfig(baseConfig)
    })

    async function serverWithMetricDevice() {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      registry.register({
        manifest: { name: 'shelly-test', version: '1.0.0' },
      } as never)
      const entry = registry.get('shelly-test')!
      entry.instance.devices = {
        'shelly-abc-p1': {
          id: 'shelly-abc-p1',
          name: 'Home - Phase B',
          widgetType: 'energy_meter',
          pluginId: 'shelly-test',
          metrics: [
            { key: 'power', label: 'Power', unit: 'W', kind: 'instant' },
            { key: 'totalForwardEnergy', label: 'Energy', unit: 'kWh', kind: 'cumulative' },
          ],
        },
        plain: { id: 'plain', name: 'No Metrics', widgetType: 'switch', pluginId: 'shelly-test' },
      }

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)
      return server
    }

    it('lists a device metrics when no metric is requested', async () => {
      const server = await serverWithMetricDevice()
      try {
        const res = await fetch(`${BASE}/api/devices/shelly-abc-p1/metrics`)
        const data = await res.json()

        expect(res.status).toBe(200)
        expect(data.metrics.map((m: { key: string }) => m.key)).toEqual(['power', 'totalForwardEnergy'])
        // No series until a metric is named, so the UI can build its selector
        // without paying for a range read.
        expect(data.series).toBeNull()
      } finally {
        await server.close()
      }
    })

    it('returns an empty metric list for a device that declares none', async () => {
      const server = await serverWithMetricDevice()
      try {
        const res = await fetch(`${BASE}/api/devices/plain/metrics`)
        const data = await res.json()
        expect(res.status).toBe(200)
        expect(data.metrics).toEqual([])
      } finally {
        await server.close()
      }
    })

    it('404s for an unknown device', async () => {
      const server = await serverWithMetricDevice()
      try {
        const res = await fetch(`${BASE}/api/devices/nope/metrics`)
        expect(res.status).toBe(404)
      } finally {
        await server.close()
      }
    })

    it('404s for a metric the device does not report', async () => {
      const server = await serverWithMetricDevice()
      try {
        const res = await fetch(`${BASE}/api/devices/shelly-abc-p1/metrics?metric=humidity`)
        expect(res.status).toBe(404)
      } finally {
        await server.close()
      }
    })

    it('rejects an inverted range rather than returning nonsense', async () => {
      const server = await serverWithMetricDevice()
      try {
        const res = await fetch(`${BASE}/api/devices/shelly-abc-p1/metrics?metric=power&from=2000&to=1000`)
        expect(res.status).toBe(400)
      } finally {
        await server.close()
      }
    })

    it('returns an empty series with resolution metadata when nothing is recorded yet', async () => {
      const server = await serverWithMetricDevice()
      try {
        const res = await fetch(`${BASE}/api/devices/shelly-abc-p1/metrics?metric=power&from=1000&to=2000`)
        const data = await res.json()

        expect(res.status).toBe(200)
        expect(data.series.metric.unit).toBe('W')
        expect(data.series.points).toEqual([])
        // The UI needs the resolution to label the axis even with no data.
        expect(data.series.resolution).toBeGreaterThan(0)
      } finally {
        await server.close()
      }
    })
  })

  describe('Marketplace Search', () => {
    beforeEach(() => {
      writeConfig(baseConfig)
    })

    it('GET /api/marketplace/search returns native plugins alongside Homebridge ones', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      // npm has no OR for keywords, so the route must issue one query per
      // keyword. Each mocked response answers only its own keyword, exactly as
      // the real registry does.
      const realFetch = globalThis.fetch
      const queried: string[] = []
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url.startsWith('https://registry.npmjs.org/-/v1/search')) {
          const isNative = url.includes('openbridge-plugin')
          queried.push(isNative ? 'openbridge-plugin' : 'homebridge-plugin')
          const body = isNative
            ? {
                objects: [{ package: { name: '@nubisco/openbridge-shelly-platform' }, searchScore: 0.9 }],
                total: 2,
                time: 'now',
              }
            : {
                objects: [
                  { package: { name: 'homebridge-shelly-ds9' }, searchScore: 0.5 },
                  // Also returned by the native query: must not appear twice.
                  { package: { name: '@nubisco/openbridge-shelly-platform' }, searchScore: 0.9 },
                ],
                total: 5651,
                time: 'now',
              }
          return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
        }
        return realFetch(input, init)
      })

      try {
        const res = await fetch(`${BASE}/api/marketplace/search?q=shelly`)
        const data = await res.json()

        expect(res.status).toBe(200)
        expect(queried.sort()).toEqual(['homebridge-plugin', 'openbridge-plugin'])

        const names = data.objects.map((o: { package: { name: string } }) => o.package.name)
        expect(names).toContain('@nubisco/openbridge-shelly-platform')
        expect(names).toContain('homebridge-shelly-ds9')

        // Deduped by package name, and ordered by npm's own relevance score.
        expect(names.filter((n: string) => n === '@nubisco/openbridge-shelly-platform')).toHaveLength(1)
        expect(names[0]).toBe('@nubisco/openbridge-shelly-platform')
      } finally {
        fetchSpy.mockRestore()
        await server.close()
      }
    })

    it('GET /api/marketplace/search surfaces registry failures', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const registry = new PluginRegistry()

      const server = await createServer(registry, null, null, [], new Set(), new Map())
      await listen(server)

      const realFetch = globalThis.fetch
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input)
        if (url.startsWith('https://registry.npmjs.org/-/v1/search')) {
          return Promise.resolve(new Response('upstream boom', { status: 500 }))
        }
        return realFetch(input, init)
      })

      try {
        const res = await fetch(`${BASE}/api/marketplace/search?q=shelly`)
        expect(res.status).toBe(502)
      } finally {
        fetchSpy.mockRestore()
        await server.close()
      }
    })
  })

  describe('Camera video', () => {
    it('serves a snapshot, and a live stream that stops when the viewer leaves', async () => {
      const { createServer } = await import('../server.js')
      const { PluginRegistry } = await import('@nubisco/openbridge-core')
      const { videoSources, MAX_VIEWERS_PER_DEVICE } = await import('../video.js')
      const { PassThrough } = await import('stream')
      const signals: AbortSignal[] = []
      videoSources.set('cam-test', {
        snapshot: async () => Buffer.from('JPEGDATA'),
        live(signal) {
          signals.push(signal)
          const out = new PassThrough()
          const tick = setInterval(() => out.write('--frame\r\nContent-Type: image/jpeg\r\n\r\nJPEG\r\n'), 20)
          signal.addEventListener('abort', () => {
            clearInterval(tick)
            out.end()
          })
          return { stream: out, boundary: 'frame' }
        },
      })
      const server = await createServer(new PluginRegistry(), null, null, [], new Set(), new Map())
      await listen(server)
      try {
        const snap = await fetch(`${BASE}/api/devices/cam-test/snapshot`)
        expect(snap.headers.get('content-type')).toBe('image/jpeg')
        expect(await snap.text()).toBe('JPEGDATA')
        expect((await fetch(`${BASE}/api/devices/nothing/snapshot`)).status).toBe(404)

        // Up to the cap, viewers are let in. One more is turned away.
        const viewers = await Promise.all(
          Array.from({ length: MAX_VIEWERS_PER_DEVICE }, async () => {
            const ac = new AbortController()
            const res = await fetch(`${BASE}/api/devices/cam-test/live`, { signal: ac.signal })
            return { ac, res }
          }),
        )
        expect(viewers[0].res.headers.get('content-type')).toBe('multipart/x-mixed-replace; boundary=frame')
        const first = await viewers[0].res.body!.getReader().read()
        expect(new TextDecoder().decode(first.value)).toContain('--frame')
        expect((await fetch(`${BASE}/api/devices/cam-test/live`)).status).toBe(429)

        // A viewer that leaves stops its stream and frees its place.
        viewers[0].ac.abort()
        await new Promise((r) => setTimeout(r, 150))
        expect(signals[0].aborted).toBe(true)
        const again = new AbortController()
        const res = await fetch(`${BASE}/api/devices/cam-test/live`, { signal: again.signal })
        expect(res.status).toBe(200)
        again.abort()
        for (const v of viewers.slice(1)) v.ac.abort()
      } finally {
        await server.close()
      }
    })
  })
})
