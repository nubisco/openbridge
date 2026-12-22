import Fastify from 'fastify'
import cors from '@fastify/cors'
import websocket from '@fastify/websocket'
import fastifyStatic from '@fastify/static'
import type { WebSocket } from '@fastify/websocket'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, chmodSync } from 'fs'
import { resolve, dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { spawn } from 'child_process'
import { createRequire } from 'module'
import os from 'os'

const _req = createRequire(import.meta.url)
import type { PluginRegistry, Plugin } from '@nubisco/openbridge-core'
import { Logger } from '@nubisco/openbridge-logger'
import type { LogEntry } from '@nubisco/openbridge-logger'
import type { HomebridgeAPI } from '@nubisco/openbridge-compatibility-homebridge'
import { startMetrics, onMetrics, getHistory } from './metrics.js'
import { energyBuckets, type EnergySample } from './energy-history.js'
import {
  acceptNameClaim,
  acceptPictureClaim,
  legacyAccordEnvInUse,
  loadAuthConfig,
  registerAuthRoutes,
} from './auth.js'
import { AccordMembers, accordMemberCredentials, memberCheckIntervalMs } from './accord-members.js'
import { memberGate, startMemberWatch } from './member-watch.js'
import {
  controlDevice,
  deviceEvents as readDeviceEvents,
  deviceMetrics,
  deviceObservations,
  listAccessories,
  listDevices,
  readLogs,
  setCharacteristic,
  type BridgeContext,
} from './services/bridge.js'
import { AccessStore } from './access.js'
import { registerHouseRoutes } from './house-routes.js'
import type { HouseStore } from './house.js'
import { registerNotificationRoutes } from './notification-routes.js'
import { openBridgeUpdate, pluginUpdate, type NotificationStore } from './notifications.js'
import { isMcpEnabled, registerMcpRoutes } from './mcp/index.js'
import { registerOauthRoutes } from './mcp/oauth.js'

const log = Logger.create('system')

const __dirname = dirname(fileURLToPath(import.meta.url))

// Version: resolved in version.ts so the CLI can read it without loading this module.
import { APP_VOLUME, VERSION_FILE, OPENBRIDGE_VERSION } from './version.js'
export { OPENBRIDGE_VERSION }
import {
  CURRENT_DIR,
  PACKAGE_NAME,
  PREVIOUS_DIR,
  STAGING_DIR,
  detectInstall,
  fetchLatestVersion,
  fetchReadyVersion,
  waitForTarballs,
  fetchReleaseNotes,
  globalPrefix,
  installedVersionAt,
  npmInstall,
  npmInstallGlobal,
  releaseUrl,
  restartDaemon,
  versionOnDisk,
} from './updater.js'

// Self-update state (shared with WebSocket clients)
type UpdateStage = 'idle' | 'downloading' | 'extracting' | 'swapping' | 'restarting' | 'error'
interface UpdateProgress {
  stage: UpdateStage
  progress?: number
  message?: string
  version?: string
}
let updateProgress: UpdateProgress = { stage: 'idle' }
const updateListeners = new Set<(msg: UpdateProgress) => void>()

// Resolve UI dist: env override → npm layout (../ui-dist) → monorepo dev layout
const uiDist =
  [process.env.OPENBRIDGE_UI_PATH, resolve(__dirname, '../ui-dist'), resolve(__dirname, '../../../apps/ui/dist')]
    .filter(Boolean)
    .find((p) => existsSync(p!)) ?? ''
const uiAvailable = !!uiDist

// Set once the optional node-pty dependency is confirmed loadable (see /ws/shell below).
let shellAvailable = false

import { OPENBRIDGE_HOME, OB_PLUGINS_DIR, HB_PLUGINS_DIR } from './daemon.js'
import { videoSources } from './video.js'
import { DeviceEventLog } from './device-events.js'
import { ObservationStore, validateObservation } from './observations.js'
import type { HomeKitVisibility } from './homekit-visibility.js'
import { resolveShell } from './shell.js'
import {
  CONVERTIBLE_SERVICES,
  isConvertible,
  type HomeKitServiceTypes,
  type ServiceTypeKey,
} from './homekit-service-type.js'
import { packageAuthor } from './package-author.js'
import { registerOriginGuard } from './origin-guard.js'

export interface HapInfo {
  /** Null when the bridge could not be published. */
  setupURI: string | null
  pincode: string | null
  /** Why HomeKit is unavailable. Absent when the bridge published normally. */
  error?: string
}

export interface LocalPlugin {
  name: string
  version: string
  description: string
  author: string
  path: string
  platform?: string
  displayName?: string
}

export async function createServer(
  registry: PluginRegistry,
  hapAPI: HomebridgeAPI | null = null,
  hapInfo: HapInfo | null = null,
  localPluginSources: string[] = [],
  knownHbPackageNames: Set<string> = new Set(),
  controls: Map<string, (value: unknown) => void | Promise<void>> = new Map(),
  restrictedControls: Set<string> = new Set(),
  homekitVisibility: HomeKitVisibility | null = null,
  homekitServiceTypes: HomeKitServiceTypes | null = null,
  /**
   * Resolve the HAP accessory a native plugin published for one of its
   * devices. Native plugins add accessories to the bridge directly, so they
   * never appear in /api/accessories; this is how the UI reaches them.
   */
  resolveNativeAccessory: ((deviceId: string) => unknown | null) | null = null,
  /** UUID of the accessory a native plugin published for a device, if any. */
  nativeAccessoryUuid: ((deviceId: string) => string | null) | null = null,
  /** Per-device event timeline, written by plugins through ctx.recordEvent. */
  deviceEvents: DeviceEventLog | null = null,
  /** Person-reported observations for devices that cannot measure themselves. */
  observations: ObservationStore | null = null,
  /**
   * Machine state to attach to an observation, asked of the plugin at submit
   * time. Without it a report is unusable: a house at 24 degrees with cold
   * radiators on a sunny afternoon and one the heating worked to reach are the
   * same number and opposite evidence.
   */
  observationContext: ((deviceId: string) => Record<string, unknown> | undefined) | null = null,
  /** The bell. Absent in tests that do not exercise it, and then no routes are added. */
  notifications: NotificationStore | null = null,
  /** The house plan, and through it each device's room. Absent in tests that do not exercise it. */
  house: HouseStore | null = null,
) {
  const app = Fastify({ logger: false })

  // What the REST routes below and the MCP tools both read from.
  const bridge: BridgeContext = {
    registry,
    home: OPENBRIDGE_HOME,
    hapAPI,
    controls,
    restrictedControls,
    deviceEvents,
    observations,
    homekitServiceTypes,
    nativeAccessoryUuid,
    house,
  }

  // @fastify/cors 11 narrowed its default to the CORS-safelisted methods. Keep the
  // set it allowed before, so cross-origin clients see the same preflight answers.
  // WWW-Authenticate is exposed so a browser-based MCP connector can read the
  // 401 that tells it where to sign in.
  await app.register(cors, {
    origin: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    exposedHeaders: ['WWW-Authenticate'],
  })
  await app.register(websocket)

  // Optional: sign-in with Accord. No-op when ACCORD_ENABLED is unset.
  const authConfig = loadAuthConfig()

  // Other websites never reach the API or the sockets, signed in or not.
  // Registered before the sign-in routes so it runs first.
  registerOriginGuard(app, { signIn: authConfig.enabled && Boolean(authConfig.issuer) })

  for (const legacy of legacyAccordEnvInUse()) {
    log.warn(
      `${legacy} is the old name of ${legacy.replace(/^PLATFORM_/, 'ACCORD_')}. Rename it: the old name stops working in a later release.`,
    )
  }
  // With client credentials, the daemon asks Accord about each signed-in
  // person at sign-in and every few minutes (accord-members.ts).
  const memberCredentials = accordMemberCredentials()
  const accordMembers =
    authConfig.enabled && authConfig.authOrigin && memberCredentials
      ? new AccordMembers({ origin: authConfig.authOrigin, ...memberCredentials })
      : null
  const authControl = await registerAuthRoutes(app, authConfig, {
    ...(accordMembers ? { checkMember: (userId: string) => accordMembers.check(userId) } : {}),
    log: (m) => log.warn(m),
  })
  if (authConfig.enabled) {
    log.info(
      `Accord sign-in enabled, issuer=${authConfig.issuer ?? 'unset'} authOrigin=${authConfig.authOrigin ?? 'unset'} appId=${authConfig.appId ?? 'unset'} memberCheck=${accordMembers ? 'on' : 'off'}`,
    )
    if (!accordMembers) {
      log.warn(
        'ACCORD_CLIENT_ID and ACCORD_CLIENT_SECRET are not set, so a person removed or deactivated in Accord keeps their session until it expires.',
      )
    }
  }

  // ─── Notifications (the bell) ─────────────────────────────────────────────
  if (notifications) registerNotificationRoutes(app, notifications, authConfig)

  // ─── House plan ───────────────────────────────────────────────────────────
  if (house) registerHouseRoutes(app, house)

  // ─── MCP ──────────────────────────────────────────────────────────────────
  // A second door onto the same functions, for AI agents. Off unless
  // OPENBRIDGE_MCP=on. On, it is token only, always, whether or not dashboard
  // sign-in is on. See mcp/index.ts.
  // Created whether or not MCP is on, so a person who loses access also loses
  // any token they made while it was.
  const accessStore = new AccessStore(join(OPENBRIDGE_HOME, 'access.json'))

  // What ends a person's access when Accord no longer counts them as a member,
  // wherever that is found out: the sweep below, or a token they present.
  const endAccess = (userId: string) => {
    authControl.endSessions(userId)
    accessStore.revokeOwner(userId)
    notifications?.forgetUser(userId)
  }
  const ownerAllowed = accordMembers
    ? memberGate({ checkMember: (userId) => accordMembers.check(userId), onGone: endAccess })
    : undefined
  if (isMcpEnabled(process.env.OPENBRIDGE_MCP)) {
    await registerMcpRoutes(app, {
      bridge,
      store: accessStore,
      ...(ownerAllowed ? { ownerAllowed } : {}),
      bridgeName: () => {
        try {
          return JSON.parse(readFileSync(join(OPENBRIDGE_HOME, 'config.json'), 'utf8'))?.bridge?.name ?? null
        } catch {
          return null
        }
      },
    })
    await registerOauthRoutes(app, { store: accessStore, authConfig, ...(ownerAllowed ? { ownerAllowed } : {}) })
    log.info('MCP endpoint enabled at /mcp')
  } else {
    // Settings asks, so it can say how to turn the endpoint on.
    app.get('/api/access', async () => ({ enabled: false }))
    // Answered here rather than by the dashboard's catch-all, which would hand
    // an MCP client an HTML page and a 200.
    app.all('/mcp', async (_req, reply) =>
      reply
        .status(404)
        .send({ error: 'The MCP endpoint is off on this bridge. Start OpenBridge with OPENBRIDGE_MCP=on.' }),
    )
  }

  // ─── Accord membership ────────────────────────────────────────────────────
  if (accordMembers && authConfig.sessions) {
    const sessions = authConfig.sessions
    const watch = startMemberWatch({
      // Everyone who holds something: a session, or an MCP token, grant or
      // code without one. A connector keeps working with no browser open.
      activeUserIds: () => [...new Set([...sessions.activeUserIds(), ...accessStore.ownerIds()])],
      checkMember: (userId) => accordMembers.check(userId),
      onGone: endAccess,
      onMember: (userId, check) => {
        if (!check.email) return
        const name = acceptNameClaim(check.name)
        const picture = acceptPictureClaim(authConfig.issuer, check.picture)
        sessions.updateProfile(userId, {
          email: check.email,
          ...(name ? { name } : {}),
          ...(picture ? { picture } : {}),
        })
      },
      intervalMs: memberCheckIntervalMs(),
      log: (m) => log.warn(m),
    })
    app.addHook('onClose', async () => watch.stop())
  }

  // Start live metrics collection
  startMetrics(2000)

  // ─── Health ───────────────────────────────────────────────────────────────
  app.get('/api/health', async () => {
    return {
      status: 'ok',
      version: OPENBRIDGE_VERSION,
      timestamp: new Date().toISOString(),
      // Optional features that may be absent depending on how OpenBridge was installed.
      capabilities: { shell: shellAvailable, ui: uiAvailable },
    }
  })

  // ─── Update check ─────────────────────────────────────────────────────────
  // The npm registry is the source of truth: it is the only place that knows
  // what can actually be installed. A git tag can exist while the publish that
  // followed it failed, and offering that version would promise an update that
  // cannot complete. Release notes still come from GitHub, best-effort.
  // The last successful check is cached so a network blip reports the known
  // latest version rather than a confident "up to date".
  let lastKnownLatest: { version: string; notes: string | null } | null = null

  app.get('/api/updates/check', async () => {
    try {
      // Only a version npm can serve in full: one listed but still spreading
      // to the download servers would be offered, then fail with a 404.
      const version = await fetchReadyVersion()
      if (version && (version !== lastKnownLatest?.version || lastKnownLatest.notes === null)) {
        lastKnownLatest = { version, notes: await fetchReleaseNotes(version) }
      }
    } catch {
      // Network error, timeout, etc.: fall through to use lastKnownLatest
    }

    const latest = lastKnownLatest?.version ?? null
    if (notifications) openBridgeUpdate(notifications, OPENBRIDGE_VERSION, latest)
    const install = detectInstall()

    return {
      current: OPENBRIDGE_VERSION,
      latest,
      updateAvailable: latest !== null && latest !== OPENBRIDGE_VERSION,
      updateMethod: install.canSelfUpdate ? ('self' as const) : ('manual' as const),
      // What to run when we cannot do it ourselves, matched to how this
      // particular deployment was installed.
      updateCommand: install.command,
      /** Why self-update is unavailable, so the UI can say more than "not available". */
      updateBlockedBy: install.blockedBy ?? null,
      installMethod: install.method,
      pinnedTo: install.pinnedTo,
      releaseUrl: latest ? releaseUrl(latest) : null,
      releaseNotes: lastKnownLatest?.notes ?? null,
    }
  })

  // The bell hears about a new OpenBridge version without anybody opening the
  // dashboard, on the same six-hour rhythm as the plugin check below. The key
  // is the version, so every check after the first finds nothing to say.
  if (notifications) {
    const checkOwnUpdate = async () => {
      try {
        openBridgeUpdate(notifications, OPENBRIDGE_VERSION, await fetchReadyVersion())
      } catch {
        /* offline: the next check will try again */
      }
    }
    setTimeout(() => void checkOwnUpdate(), 90_000).unref()
    setInterval(() => void checkOwnUpdate(), 6 * 60 * 60_000).unref()
  }

  // ─── Update progress WebSocket ────────────────────────────────────────────
  app.get('/ws/updates', { websocket: true }, (ws: WebSocket) => {
    const listener = (msg: UpdateProgress) => {
      try {
        ws.send(JSON.stringify(msg))
      } catch {
        /* disconnected */
      }
    }
    updateListeners.add(listener)
    // Send current state immediately
    ws.send(JSON.stringify(updateProgress))
    ws.on('close', () => updateListeners.delete(listener))
  })

  // ─── Self-update apply ────────────────────────────────────────────────────
  // Install the new version into a staging prefix, then swap directories and
  // exit. Staging first means a failed download or a broken dependency tree
  // never touches the copy currently running, and the previous tree is kept
  // for rollback.
  app.post('/api/updates/apply', async () => {
    if (updateProgress.stage !== 'idle' && updateProgress.stage !== 'error') {
      throw { statusCode: 409, message: 'Update already in progress' }
    }

    const install = detectInstall()
    if (!install.canSelfUpdate) {
      throw {
        statusCode: 503,
        message:
          install.pinnedTo !== null
            ? `This deployment is pinned to ${install.pinnedTo}. Change the pin to move version.`
            : `This ${install.method} install cannot update itself (${install.blockedBy}). Run: ${install.command}`,
      }
    }

    function broadcast(msg: UpdateProgress) {
      updateProgress = msg
      for (const listener of updateListeners) listener(msg)
    }

    // An npm install replaces itself in place. There is no staging tree to swap,
    // because the package directory is the only copy and overwriting it while
    // the daemon runs is safe: what it is executing is already in memory.
    if (install.method === 'npm') {
      const prefix = globalPrefix()
      if (!prefix) throw { statusCode: 503, message: 'Could not determine the npm prefix to install into' }
      ;(async () => {
        try {
          broadcast({ stage: 'downloading', progress: 0, message: 'Checking npm for the latest version...' })
          const version = await fetchLatestVersion()
          if (!version) throw new Error('Could not resolve the latest version from the npm registry')
          if (version === OPENBRIDGE_VERSION) {
            broadcast({ stage: 'idle', message: `Already on v${version}` })
            return
          }
          broadcast({ stage: 'downloading', message: `Waiting for npm to finish publishing v${version}...`, version })
          if (!(await waitForTarballs(version))) {
            throw new Error(`v${version} is not fully on npm yet. Try again in a few minutes.`)
          }

          log.info(`Self-update: installing ${PACKAGE_NAME}@${version} into ${prefix}...`)
          broadcast({ stage: 'downloading', message: `Installing v${version} from npm...`, version })
          await npmInstallGlobal(prefix, version, (line) => {
            if (line) log.debug(`npm: ${line}`)
          })

          // Only believe it once the new version is on disk. A failed install
          // must leave the daemon running the old code, not exit into nothing.
          const onDisk = versionOnDisk()
          if (onDisk !== version) {
            throw new Error(`Install finished but the package reports ${onDisk ?? 'no version'}, expected ${version}`)
          }

          log.info(`Update to v${version} installed: restarting to pick it up...`)
          broadcast({ stage: 'restarting', message: `Restarting with v${version}...`, version })
          // The port Fastify actually bound, so the watchdog checks the right
          // one rather than a configured value that may have been overridden.
          const bound = app.server.address()
          const httpPort = typeof bound === 'object' && bound ? bound.port : 8582
          restartDaemon(httpPort, (m) => log.info(m))
        } catch (err: any) {
          // Nothing was swapped, so the running daemon is untouched and the old
          // version stays installed.
          log.error(`Self-update failed: ${err.message}`)
          broadcast({ stage: 'error', message: err.message })
        }
      })()

      return { updating: true }
    }

    try {
      mkdirSync(STAGING_DIR, { recursive: true })
    } catch {
      throw { statusCode: 503, message: 'Update volume not available. Mount /opt/openbridge as a Docker volume.' }
    }

    // Run update async: respond immediately
    ;(async () => {
      const { rmSync, renameSync } = await import('fs')
      try {
        // 1. Resolve the target version from the registry
        log.info('Self-update: resolving the latest version from npm...')
        broadcast({ stage: 'downloading', progress: 0, message: 'Checking npm for the latest version...' })
        const version = await fetchLatestVersion()
        if (!version) throw new Error('Could not resolve the latest version from the npm registry')
        if (version === OPENBRIDGE_VERSION) {
          broadcast({ stage: 'idle', message: `Already on v${version}` })
          return
        }
        broadcast({ stage: 'downloading', message: `Waiting for npm to finish publishing v${version}...`, version })
        if (!(await waitForTarballs(version))) {
          throw new Error(`v${version} is not fully on npm yet. Try again in a few minutes.`)
        }

        // 2. Install into staging. npm reports no usable progress, so the bar
        //    stays indeterminate rather than inventing a percentage.
        log.info(`Self-update: installing ${PACKAGE_NAME}@${version}...`)
        broadcast({ stage: 'downloading', message: `Installing v${version} from npm...`, version })
        rmSync(STAGING_DIR, { recursive: true, force: true })
        mkdirSync(STAGING_DIR, { recursive: true })
        await npmInstall(STAGING_DIR, version, (line) => {
          if (line) log.debug(`npm: ${line}`)
        })

        const staged = installedVersionAt(STAGING_DIR)
        if (staged !== version) {
          throw new Error(`Staged tree reports ${staged ?? 'no version'}, expected ${version}`)
        }

        // 3. Swap: current → previous, staging → current
        broadcast({ stage: 'swapping', message: 'Installing update...', version })
        rmSync(PREVIOUS_DIR, { recursive: true, force: true })
        if (existsSync(CURRENT_DIR)) renameSync(CURRENT_DIR, PREVIOUS_DIR)
        renameSync(STAGING_DIR, CURRENT_DIR)

        // 4. Record what is now on the volume, for version.ts and for rollback
        writeFileSync(
          VERSION_FILE,
          JSON.stringify(
            {
              version,
              arch: os.arch(),
              source: 'self-update',
              installedAt: new Date().toISOString(),
              previousVersion: OPENBRIDGE_VERSION,
            },
            null,
            2,
          ),
        )

        log.info(`Update to v${version} installed successfully: restarting...`)
        broadcast({ stage: 'restarting', message: `Restarting with v${version}...`, version })

        // 5. Restart by exiting: the container restart policy brings us back on
        //    the swapped-in tree. Self-update is only offered where that policy
        //    exists, so this is not a way to end up stopped.
        setTimeout(() => process.exit(0), 500)
      } catch (err: any) {
        log.error(`Self-update failed: ${err.message}`)
        broadcast({ stage: 'error', message: err.message })
        try {
          rmSync(STAGING_DIR, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
    })()

    return { updating: true }
  })

  // ─── Rollback ─────────────────────────────────────────────────────────────
  app.post('/api/updates/rollback', async () => {
    if (!existsSync(PREVIOUS_DIR)) {
      throw { statusCode: 404, message: 'No previous version available for rollback' }
    }

    const { rmSync, renameSync } = await import('fs')
    const rollbackDir = join(APP_VOLUME, 'rollback-tmp')

    // Read the version we are going back to before the swap destroys the record
    const rolledBackVersion = installedVersionAt(PREVIOUS_DIR) ?? 'unknown'

    // Swap: current → rollback-tmp, previous → current
    if (existsSync(CURRENT_DIR)) renameSync(CURRENT_DIR, rollbackDir)
    renameSync(PREVIOUS_DIR, CURRENT_DIR)
    rmSync(rollbackDir, { recursive: true, force: true })

    writeFileSync(
      VERSION_FILE,
      JSON.stringify(
        {
          version: rolledBackVersion,
          arch: os.arch(),
          source: 'rollback',
          installedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    )

    log.info(`Rolled back to v${rolledBackVersion}: restarting...`)

    setTimeout(() => process.exit(0), 300)

    return { rollingBack: true, version: rolledBackVersion }
  })

  // ─── System info ──────────────────────────────────────────────────────────
  app.get('/api/system', async () => {
    const ni = os.networkInterfaces()
    const ip =
      Object.values(ni)
        .flat()
        .find((a) => a && !a.internal && a.family === 'IPv4')?.address ?? 'N/A'
    return {
      os: `${os.type()} ${os.release()}`,
      arch: os.arch(),
      hostname: os.hostname(),
      user: os.userInfo().username,
      nodeVersion: process.version,
      ip,
      configPath: join(OPENBRIDGE_HOME, 'config.json'),
      obPluginsDir: OB_PLUGINS_DIR,
      hbPluginsDir: HB_PLUGINS_DIR,
      uptimeSystem: os.uptime(),
      uptimeProcess: process.uptime(),
    }
  })

  // ─── Device event timeline ────────────────────────────────────────────────
  //
  // Separate from the metric history: that answers "what was the voltage at
  // 3am", this answers "what happened, and what asked for it".
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/devices/:id/events',
    async (req, reply) => {
      if (!deviceEvents) return reply.code(503).send({ error: 'event log unavailable' })
      return { events: readDeviceEvents(bridge, req.params.id, Number(req.query.limit ?? 100)) }
    },
  )

  // ─── Camera video ─────────────────────────────────────────────────────────
  // A snapshot, and a live Motion JPEG stream an <img> plays as it arrives.
  // Both come from the device's plugin and run only while requested: the
  // stream's process stops the moment the viewer goes away.
  app.get<{ Params: { id: string } }>('/api/devices/:id/snapshot', async (req, reply) => {
    const source = videoSources.get(req.params.id)
    if (!source) return reply.code(404).send({ error: 'this device has no video' })
    try {
      const image = await source.snapshot()
      return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'no-store').send(image)
    } catch (err) {
      return reply.code(502).send({ error: `the camera did not return a picture: ${(err as Error).message}` })
    }
  })

  app.get<{ Params: { id: string } }>('/api/devices/:id/live', async (req, reply) => {
    const id = req.params.id
    const source = videoSources.get(id)
    if (!source?.live) return reply.code(404).send({ error: 'this device has no live video' })
    if (!videoSources.enter(id)) {
      return reply.code(429).send({ error: 'too many people are watching this camera, try again shortly' })
    }
    const stop = new AbortController()
    let left = false
    const leave = () => {
      if (left) return
      left = true
      stop.abort()
      videoSources.leave(id)
    }
    try {
      const { stream, boundary } = source.live(stop.signal)
      req.raw.on('close', leave)
      stream.on('end', leave)
      stream.on('error', leave)
      // The handler owns the response from here: Fastify must not answer too.
      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
        'Cache-Control': 'no-store',
        Connection: 'close',
      })
      stream.pipe(reply.raw)
    } catch (err) {
      leave()
      return reply.code(502).send({ error: `the camera did not start streaming: ${(err as Error).message}` })
    }
  })

  // ─── Observations ─────────────────────────────────────────────────────────
  // What a person reports about a room, for devices that control something
  // they cannot measure. See observations.ts for why this exists at all.
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    '/api/devices/:id/observations',
    async (req, reply) => {
      if (!observations) return reply.code(503).send({ error: 'observation store unavailable' })
      return deviceObservations(bridge, req.params.id, Number(req.query.limit ?? 100))
    },
  )

  app.post<{ Params: { id: string } }>('/api/devices/:id/observations', async (req, reply) => {
    if (!observations) return reply.code(503).send({ error: 'observation store unavailable' })

    const parsed = validateObservation(req.body)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })

    // The plugin's numbers are attached here rather than trusted from the
    // client, so a report cannot claim conditions that were not happening.
    const context = observationContext?.(req.params.id)
    const record = { ...parsed.value, ...(context ? { context } : {}) }

    try {
      observations.append(req.params.id, record)
    } catch (err) {
      return reply.code(507).send({ error: err instanceof Error ? err.message : String(err) })
    }
    return { observation: record, total: observations.count(req.params.id) }
  })

  // ─── HomeKit QR ───────────────────────────────────────────────────────────
  app.get('/api/qr', async () => {
    return hapInfo ?? { setupURI: null, pincode: null }
  })

  // ─── Live metrics WebSocket ───────────────────────────────────────────────
  app.get('/ws/metrics', { websocket: true }, (ws: WebSocket) => {
    // Send history immediately on connect
    ws.send(JSON.stringify({ type: 'history', data: getHistory() }))

    const unsub = onMetrics((snap) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'snapshot', data: snap }))
      }
    })

    ws.on('close', unsub)
  })

  // ─── Plugins ─────────────────────────────────────────────────────────────
  // Packages already being enriched, so a page that polls every few seconds
  // does not queue a fetch per tick for the same plugin.
  const enrichmentInFlight = new Set<string>()

  app.get('/api/plugins', async () => {
    const plugins = registry.getAll()
    // Attach cached enriched metadata to each plugin
    const cache = loadMetadataCache()
    for (const plugin of plugins) {
      const pkgName = plugin.manifest.name
      if (cache[pkgName]) {
        plugin.enrichedMetadata = cache[pkgName]
        continue
      }

      // Backfill anything the cache has never seen, in the background. A plugin
      // installed outside the marketplace flow had no path into the cache at
      // all, so it showed with no avatar, no sponsor link and no docs link
      // until someone pressed Refresh metadata, and nothing on the card hinted
      // that was why.
      if (!enrichmentInFlight.has(pkgName)) {
        enrichmentInFlight.add(pkgName)
        void fetchAndCacheEnrichedMetadata(pkgName)
          .catch((err) => log.debug(`Background metadata fetch failed for ${pkgName}: ${err}`))
          .finally(() => enrichmentInFlight.delete(pkgName))
      }
    }
    return { plugins }
  })

  // Re-scan HB plugins dir and register any newly installed packages
  app.post('/api/plugins/refresh', async () => {
    const manifestPath = join(HB_PLUGINS_DIR, 'package.json')
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const deps: Record<string, string> = manifest.dependencies ?? {}
        for (const pkgName of Object.keys(deps)) {
          if (registry.get(pkgName)) continue
          if (knownHbPackageNames.has(pkgName)) continue // already running via config.platforms
          const pkgJsonPath = join(HB_PLUGINS_DIR, 'node_modules', pkgName, 'package.json')
          if (!existsSync(pkgJsonPath)) continue
          try {
            const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
            const name: string = pkg.name ?? pkgName
            const pseudoPlugin: Plugin = {
              manifest: {
                name,
                version: pkg.version ?? '?.?.?',
                description: pkg.description ?? '',
                author: packageAuthor(pkg),
              },
            }
            const instance = registry.register(pseudoPlugin)
            instance.source = 'homebridge'
            registry.updateStatus(name, 'stopped')
            log.info(`Discovered plugin: ${name}`)
          } catch {
            /* skip */
          }
        }
      } catch {
        /* ignore */
      }
    }
    const plugins = registry.getAll()
    // Attach cached enriched metadata to each plugin
    const cache = loadMetadataCache()
    for (const plugin of plugins) {
      const pkgName = plugin.manifest.name
      if (cache[pkgName]) {
        plugin.enrichedMetadata = cache[pkgName]
      }
    }
    return { plugins }
  })

  app.get('/api/plugins/:id', async (req) => {
    const { id } = req.params as { id: string }
    const entry = registry.get(id)
    if (!entry) throw { statusCode: 404, message: `Plugin '${id}' not found` }
    const instance = entry.instance
    // Attach cached enriched metadata if available
    const cache = loadMetadataCache()
    const pkgName = instance.manifest.name
    if (cache[pkgName]) {
      instance.enrichedMetadata = cache[pkgName]
    }
    return instance
  })

  app.get('/api/plugins/:id/telemetry', async (req) => {
    const { id } = req.params as { id: string }
    const entry = registry.get(id)
    if (!entry) throw { statusCode: 404, message: `Plugin '${id}' not found` }
    return { telemetry: entry.instance.telemetry ?? {} }
  })

  // Returns all devices across all plugins with their descriptors and latest telemetry
  app.get('/api/devices', async () => {
    return { devices: listDevices(bridge) }
  })

  // ─── HomeKit visibility ─────────────────────────────────────────────────
  // Hiding is per accessory, not per plugin: one plugin often provides both
  // devices worth exposing (a switch) and devices HomeKit cannot represent
  // (an energy meter). Enforced at the bridge, so it applies to native and
  // Homebridge-compat plugins alike.
  app.get('/api/homekit/hidden', async () => {
    return { hidden: homekitVisibility?.hiddenList() ?? [] }
  })

  app.post('/api/homekit/visibility/:uuid', async (req) => {
    const { uuid } = req.params as { uuid: string }
    const { visible } = req.body as { visible?: boolean }
    if (typeof visible !== 'boolean') throw { statusCode: 400, message: 'visible (boolean) is required' }
    if (!homekitVisibility) throw { statusCode: 503, message: 'HomeKit bridge is not available' }

    const result = homekitVisibility.setVisible(uuid, visible)
    // `applied: false` means the preference is stored but the running bridge
    // could not be updated, so the Home app will not reflect it until restart.
    return { uuid, visible, ...result }
  })

  // ─── HomeKit service type ───────────────────────────────────────────────
  // A plugin publishing a generic relay as a Switch cannot know it drives a
  // light. HomeKit takes its tile, icon and Siri grammar from the service type
  // and re-typing in the Home app does not survive a restart, so the choice is
  // recorded here and re-applied every time the accessory is bridged.
  app.get('/api/homekit/service-types', async () => {
    return {
      overrides: homekitServiceTypes?.all() ?? {},
      // The UI builds its picker from this rather than hardcoding a parallel
      // list that could drift from what the daemon will actually accept.
      available: Object.entries(CONVERTIBLE_SERVICES).map(([key, def]) => ({
        key,
        label: def.label,
        serviceUuid: def.uuid,
      })),
    }
  })

  app.post('/api/homekit/service-type/:uuid', async (req) => {
    const { uuid } = req.params as { uuid: string }
    const { serviceUuid, type } = req.body as { serviceUuid?: string; type?: string | null }

    if (!serviceUuid) throw { statusCode: 400, message: 'serviceUuid is required' }
    if (!homekitServiceTypes) throw { statusCode: 503, message: 'HomeKit bridge is not available' }

    if (type != null && !(type in CONVERTIBLE_SERVICES)) {
      throw {
        statusCode: 400,
        message: `Unsupported type '${type}'. Expected one of: ${Object.keys(CONVERTIBLE_SERVICES).join(', ')}`,
      }
    }
    // Only On-based services are interchangeable; anything else would lose the
    // characteristics that give it meaning.
    if (type != null && !isConvertible(serviceUuid)) {
      throw { statusCode: 400, message: `Service ${serviceUuid} cannot be re-typed` }
    }

    homekitServiceTypes.set(uuid, serviceUuid, (type ?? null) as ServiceTypeKey | null)
    log.info(`HomeKit service type for ${uuid}/${serviceUuid} set to ${type ?? 'default'}`)

    // Never applied live: HomeKit caches an accessory's shape at pairing, so a
    // type swapped on a published accessory is not picked up until restart.
    return { uuid, serviceUuid, type: type ?? null, applied: false }
  })

  /**
   * The HAP accessory behind a native plugin's device, if it published one.
   *
   * Lets the devices inspector offer the same HomeKit controls for a native
   * device as for a compat one. Returns `accessory: null` rather than 404ing
   * when a plugin publishes no accessory at all, which is a normal state (a
   * telemetry-only device) and not an error.
   */
  app.get('/api/devices/:deviceId/accessory', async (req) => {
    const { deviceId } = req.params as { deviceId: string }
    const accessory = resolveNativeAccessory?.(deviceId) ?? null
    return { accessory }
  })

  // ─── Device rename ──────────────────────────────────────────────────────
  app.post('/api/devices/:deviceId/rename', async (req) => {
    const { deviceId } = req.params as { deviceId: string }
    const { name } = req.body as { name: string }
    if (!name?.trim()) throw { statusCode: 400, message: 'name is required' }

    // Update in registry (native devices)
    for (const instance of registry.getAll()) {
      if (instance.devices?.[deviceId]) {
        instance.devices[deviceId].name = name.trim()
        break
      }
    }

    // Update HAP accessory name if it exists
    if (hapAPI) {
      const raw = hapAPI.getRawAccessories?.() ?? []
      const acc = raw.find((a: any) => a.UUID === deviceId)
      if (acc) {
        // Find AccessoryInformation service and set Name characteristic
        for (const svc of acc.services ?? []) {
          for (const ch of svc.characteristics ?? []) {
            if (ch.displayName === 'Name' || ch.constructor?.name === 'Name') {
              try {
                ch.setValue(name.trim())
              } catch {
                /* ignore: some characteristics may not accept setValue */
              }
            }
          }
        }
        // Also update the displayName
        acc.displayName = name.trim()
      }
    }

    // Persist custom names to file
    const namesPath = join(OPENBRIDGE_HOME, 'device-names.json')
    let customNames: Record<string, string> = {}
    try {
      customNames = JSON.parse(readFileSync(namesPath, 'utf8'))
    } catch {
      /* start fresh */
    }
    customNames[deviceId] = name.trim()
    writeFileSync(namesPath, JSON.stringify(customNames, null, 2))

    log.info(`Device ${deviceId} renamed to "${name.trim()}"`)
    return { ok: true, deviceId, name: name.trim() }
  })

  app.post('/api/devices/:deviceId/control', async (req) => {
    const { deviceId } = req.params as { deviceId: string }
    const { control, value } = req.body as { control: string; value: unknown }
    await controlDevice(bridge, deviceId, control, value)
    return { ok: true }
  })

  /**
   * Metric-aware history.
   *
   * The older /history route below serves cumulative energy bucketed into
   * day/month/year kWh and is kept working unchanged, since the shipped UI
   * depends on it. This route serves any declared metric over an arbitrary
   * range, which is what per-phase charting needs.
   */
  app.get('/api/devices/:deviceId/metrics', async (req) => {
    const { deviceId } = req.params as { deviceId: string }
    const { metric, from, to, maxPoints } = req.query as Record<string, string>
    return deviceMetrics(bridge, deviceId, {
      metric: metric || undefined,
      from: from ? Number(from) : undefined,
      to: to ? Number(to) : undefined,
      maxPoints: Number(maxPoints) || undefined,
    })
  })

  app.get('/api/devices/:deviceId/history', async (req) => {
    const { deviceId } = req.params as { deviceId: string }
    const { period = 'day', date } = req.query as { period?: string; date?: string }

    const historyDir = join(OPENBRIDGE_HOME, 'energy-history')
    const filePath = join(historyDir, `${deviceId}.json`)

    let samples: EnergySample[] = []
    try {
      samples = JSON.parse(readFileSync(filePath, 'utf8'))
    } catch {
      return { period, date: date ?? new Date().toISOString().slice(0, 10), buckets: [] }
    }

    return energyBuckets(samples, period, date)
  })

  app.post('/api/plugins/:id/disabled', async (req) => {
    const { id } = req.params as { id: string }
    const { disabled } = req.body as { disabled: boolean }
    const entry = registry.get(id)
    if (!entry) throw { statusCode: 404, message: `Plugin '${id}' not found` }

    // Update the instance
    entry.instance.disabled = disabled

    // Persist to config.json under a disabledPlugins array
    try {
      let cfg: any = {}
      try {
        cfg = JSON.parse(readFileSync(configPath, 'utf8'))
      } catch {
        /* start fresh */
      }
      // Persist the npm package name when we know it, not the registry id.
      // A Homebridge-compat plugin is registered under its *platform* name
      // ("ShellyDS9") while the loader looks plugins up by *package* name
      // ("homebridge-shelly-ds9"), so writing the id here meant the loader
      // never matched and the plugin started anyway. For native plugins and
      // legacy config.platforms[] entries the two are the same value.
      const key = entry.instance.packageName ?? id
      // Remove every alias so a stale entry written under the old id cannot
      // keep a re-enabled plugin switched off.
      const aliases = new Set([id, key, entry.instance.platformName].filter(Boolean) as string[])
      const disabledPlugins = (cfg.disabledPlugins ?? []).filter((n: string) => !aliases.has(n))
      if (disabled) disabledPlugins.push(key)

      cfg.disabledPlugins = disabledPlugins
      writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
      log.info(`Plugin disabled state toggled: ${key} -> ${disabled}`)
    } catch (err) {
      log.warn(`Failed to persist disabled state: ${err}`)
    }

    return entry.instance
  })

  // ─── Accessories (HAP / Homebridge) ───────────────────────────────────────
  app.get('/api/accessories', async () => {
    return { accessories: listAccessories(bridge) }
  })

  // Write a characteristic value: triggers the platform's onSet handler
  app.post('/api/accessories/:uuid/characteristics', async (req) => {
    const { uuid } = req.params as { uuid: string }
    const { serviceUuid, charUuid, value } = req.body as { serviceUuid: string; charUuid: string; value: unknown }
    setCharacteristic(bridge, uuid, serviceUuid, charUuid, value)
    log.debug(`Set ${uuid} / ${serviceUuid} / ${charUuid} = ${value}`)
    return { uuid, serviceUuid, charUuid, value }
  })

  app.get('/api/accessories/debug', async () => {
    if (!hapAPI) return { hapAPI: false }
    const raw = hapAPI.getRawAccessories()
    return {
      count: raw.length,
      names: raw.map((a: any) => ({ displayName: a.displayName, UUID: a.UUID, category: a.category })),
    }
  })

  // ─── Bridge config (structured) ───────────────────────────────────────────
  app.get('/api/bridge', async () => {
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
      return cfg.bridge ?? {}
    } catch {
      return {}
    }
  })

  app.post('/api/bridge', async (req) => {
    const bridgeUpdate = req.body as Record<string, unknown>
    let cfg: any = {}
    try {
      cfg = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch {
      /* start fresh */
    }
    cfg.bridge = { ...(cfg.bridge ?? {}), ...bridgeUpdate }
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
    log.info('Bridge config saved')
    return { saved: true, bridge: cfg.bridge }
  })

  // ─── Telemetry (the anonymous install heartbeat) ──────────────────────────
  // One switch. The daemon reads it before every send, so a change here
  // applies at once and no restart is needed.
  app.get('/api/telemetry', async () => {
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
      return { installHeartbeat: cfg.telemetry?.installHeartbeat !== false }
    } catch {
      return { installHeartbeat: true }
    }
  })

  app.post('/api/telemetry', async (req) => {
    const { installHeartbeat } = (req.body ?? {}) as { installHeartbeat?: unknown }
    if (typeof installHeartbeat !== 'boolean') {
      throw { statusCode: 400, message: 'installHeartbeat must be a boolean' }
    }
    let cfg: any = {}
    try {
      cfg = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch {
      /* start fresh */
    }
    cfg.telemetry = { ...(cfg.telemetry ?? {}), installHeartbeat }
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
    log.info(`Install heartbeat ${installHeartbeat ? 'on' : 'off'}`)
    return { saved: true, installHeartbeat }
  })

  // ─── Config file editor ────────────────────────────────────────────────────
  const configPath = resolve(os.homedir(), '.openbridge', 'config.json')

  app.get('/api/config', async () => {
    try {
      return { content: readFileSync(configPath, 'utf8') }
    } catch {
      return { content: '{}' }
    }
  })

  app.post('/api/config', async (req) => {
    const { content } = req.body as { content: string }
    try {
      JSON.parse(content)
    } catch {
      throw { statusCode: 400, message: 'Invalid JSON' }
    }
    writeFileSync(configPath, content, 'utf8')
    log.info('Config saved')
    return { saved: true }
  })

  // Upsert a single platform entry (add or replace by platform name)
  app.post('/api/config/platform', async (req) => {
    const { platform } = req.body as { platform: Record<string, unknown> }
    if (!platform?.platform) throw { statusCode: 400, message: 'platform.platform is required' }
    let cfg: any = {}
    try {
      cfg = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch {
      /* start fresh */
    }
    const platforms: any[] = cfg.platforms ?? []
    const idx = platforms.findIndex((p: any) => p.platform === platform.platform)
    if (idx >= 0) platforms[idx] = platform
    else platforms.push(platform)
    cfg.platforms = platforms
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
    log.info(`Platform config saved: ${platform.platform}`)
    return { saved: true, platform: platform.platform }
  })

  // Get a single platform's config (or empty object if not configured)
  app.get('/api/config/platform/:name', async (req) => {
    const { name } = req.params as { name: string }
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
      const entry = (cfg.platforms ?? []).find((p: any) => p.platform === name)
      return { config: entry ?? null }
    } catch {
      return { config: null }
    }
  })

  // Get a single native plugin's config
  app.get('/api/config/plugin/:name', async (req) => {
    const { name } = req.params as { name: string }
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
      const entry = (cfg.plugins ?? []).find((p: any) => p.name === name)
      return { config: entry?.config ?? null }
    } catch {
      return { config: null }
    }
  })

  // Upsert a native plugin's config entry
  app.post('/api/config/plugin', async (req) => {
    const { name, config } = req.body as { name: string; config: Record<string, unknown> }
    if (!name) throw { statusCode: 400, message: 'name is required' }
    let cfg: any = {}
    try {
      cfg = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch {
      /* start fresh */
    }
    const plugins: any[] = cfg.plugins ?? []
    const idx = plugins.findIndex((p: any) => p.name === name)
    if (idx >= 0) plugins[idx] = { ...plugins[idx], config }
    else plugins.push({ name, enabled: true, config })
    cfg.plugins = plugins
    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
    log.info(`Plugin config saved: ${name}`)
    return { saved: true, name }
  })

  // ─── Homebridge plugin config ─────────────────────────────────────────────
  // A Homebridge-compat plugin's config can sit in either of two places, and
  // which one depends on how it was loaded:
  //
  //   - config.platforms[], keyed by *platform* name: the legacy form, for
  //     entries with an explicit `plugin` file path (daemon.ts, "Legacy").
  //   - config.plugins[], keyed by npm *package* name: what auto-discovered
  //     marketplace plugins actually read (daemon.ts, marketplace discovery).
  //
  // The UI only knows the platform name it is inspecting, so looking in one
  // place found nothing for the other kind and showed an empty editor: worse,
  // saving then wrote to a location the loader never reads. Both endpoints
  // below resolve across the two and report which one won, so a save round
  // trips back to where the config was found.
  type HbConfigLocation = 'platforms' | 'plugins'

  function readConfigFile(): any {
    try {
      return JSON.parse(readFileSync(configPath, 'utf8'))
    } catch {
      return {}
    }
  }

  function findHbConfig(
    cfg: any,
    platformName: string,
    packageName?: string,
  ): { config: Record<string, unknown> | null; location: HbConfigLocation | null } {
    const platformEntry = (cfg.platforms ?? []).find((p: any) => p.platform === platformName)
    if (platformEntry) return { config: platformEntry, location: 'platforms' }

    // Match on the package name when the UI knows it, else fall back to the
    // platform name: some entries are keyed that way.
    const pluginEntry = (cfg.plugins ?? []).find((p: any) => p.name === (packageName ?? platformName))
    if (pluginEntry) return { config: pluginEntry.config ?? {}, location: 'plugins' }

    return { config: null, location: null }
  }

  app.get('/api/config/hb-plugin/:name', async (req) => {
    const { name } = req.params as { name: string }
    const { packageName } = req.query as { packageName?: string }
    return findHbConfig(readConfigFile(), name, packageName)
  })

  app.post('/api/config/hb-plugin', async (req) => {
    const { name, packageName, config } = req.body as {
      name: string
      packageName?: string
      config: Record<string, unknown>
    }
    if (!name) throw { statusCode: 400, message: 'name is required' }

    const cfg = readConfigFile()
    const { location } = findHbConfig(cfg, name, packageName)

    if (location === 'platforms') {
      const platforms: any[] = cfg.platforms ?? []
      const idx = platforms.findIndex((p: any) => p.platform === name)
      platforms[idx] = { ...config, platform: name }
      cfg.platforms = platforms
    } else {
      // Default for anything not already in platforms[]: auto-discovered
      // plugins are read from plugins[], so a new entry must go there or the
      // save is silently ignored on the next start.
      const key = packageName ?? name
      const plugins: any[] = cfg.plugins ?? []
      const idx = plugins.findIndex((p: any) => p.name === key)
      if (idx >= 0) plugins[idx] = { ...plugins[idx], config }
      else plugins.push({ name: key, enabled: true, config })
      cfg.plugins = plugins
    }

    writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
    log.info(`Homebridge plugin config saved: ${name} (${location ?? 'plugins'})`)
    return { saved: true, name, location: location ?? 'plugins' }
  })

  // ─── Marketplace ──────────────────────────────────────────────────────────
  // Plugins are discovered by npm keyword. Native OpenBridge plugins declare
  // `openbridge-plugin`; Homebridge-compat ones declare `homebridge-plugin`.
  // npm's search API has no OR for keywords (both `a,b` and `a+b` mean AND and
  // return nothing), so each keyword needs its own query and the results are
  // merged here. Searching only one keyword hides an entire class of plugin
  // from the marketplace, including natives the user can actually install.
  const PLUGIN_KEYWORDS = ['homebridge-plugin', 'openbridge-plugin']

  app.get('/api/marketplace/search', async (req) => {
    const { q = '', from = '0', size = '20' } = req.query as Record<string, string>

    const results = await Promise.all(
      PLUGIN_KEYWORDS.map(async (keyword) => {
        const text = encodeURIComponent(`keywords:${keyword} ${q}`.trim())
        const url = `https://registry.npmjs.org/-/v1/search?text=${text}&size=${size}&from=${from}`
        const res = await fetch(url)
        if (!res.ok) throw { statusCode: 502, message: `npm registry error: ${res.status}` }
        return (await res.json()) as { objects?: any[]; total?: number; time?: string }
      }),
    )

    // Dedupe by package name: a plugin may legitimately declare both keywords.
    const seen = new Set<string>()
    const objects: any[] = []
    for (const result of results) {
      for (const obj of result.objects ?? []) {
        const name = obj?.package?.name
        if (!name || seen.has(name)) continue
        seen.add(name)
        objects.push(obj)
      }
    }

    // Restore npm's own relevance ordering across the merged set, then trim to
    // the requested page size so the response stays the shape the UI expects.
    objects.sort((a, b) => (b?.searchScore ?? 0) - (a?.searchScore ?? 0))

    return {
      objects: objects.slice(0, Number(size) || 20),
      total: results.reduce((sum, r) => sum + (r.total ?? 0), 0),
      time: results[0]?.time,
    }
  })

  // Probe a marketplace plugin to discover its platform name(s) without fully starting it
  app.get('/api/marketplace/plugin-info/:name', async (req) => {
    const { name } = req.params as { name: string }
    const pkgDir = join(HB_PLUGINS_DIR, 'node_modules', name)
    if (!existsSync(pkgDir)) throw { statusCode: 404, message: `Plugin '${name}' not installed` }

    const pkgJsonPath = join(pkgDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const mainFile = join(pkgDir, pkg.main ?? 'index.js')

    const platforms: string[] = []
    const spyAPI: any = {
      hap: { Characteristic: {}, Service: {}, Accessory: { Categories: {} }, uuid: { generate: () => '' } },
      platformAccessory: class {},
      // Handle both calling conventions:
      //   4-arg: registerPlatform(pluginName, platformName, Constructor, dynamic)
      //   3-arg: registerPlatform(platformName, Constructor, dynamic)
      registerPlatform: (...args: any[]) => {
        const platformName = typeof args[0] === 'string' && typeof args[1] === 'string' ? args[1] : args[0]
        if (typeof platformName === 'string') platforms.push(platformName)
      },
      registerAccessory: () => {},
      on: () => spyAPI,
      emit: () => false,
      version: '2.0.0',
      serverVersion: '2.0.0',
      user: {
        storagePath: () => join(os.homedir(), '.openbridge'),
        configPath: () => join(os.homedir(), '.openbridge', 'config.json'),
        persistPath: () => join(os.homedir(), '.openbridge', 'persist'),
        cachedAccessoryPath: () => join(os.homedir(), '.openbridge', 'accessories'),
      },
    }

    try {
      const { loadHomebridgePlugin } = await import('@nubisco/openbridge-compatibility-homebridge')
      const fn = loadHomebridgePlugin(mainFile)
      fn(spyAPI)
    } catch {
      /* plugin may fail without real HAP, but registration should have happened */
    }

    return { name, version: pkg.version, mainFile, platforms }
  })

  app.get('/api/marketplace/installed', async () => {
    const nmDir = join(HB_PLUGINS_DIR, 'node_modules')
    if (!existsSync(nmDir)) return { packages: [] }
    try {
      const pkgJson = join(HB_PLUGINS_DIR, 'package.json')
      if (!existsSync(pkgJson)) return { packages: [] }
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'))
      const deps = { ...pkg.dependencies }
      return {
        packages: Object.entries(deps).map(([name, version]) => {
          let mainFile = ''
          try {
            const pkgPath = join(nmDir, name, 'package.json')
            const p = JSON.parse(readFileSync(pkgPath, 'utf8'))
            mainFile = join(nmDir, name, p.main ?? 'index.js')
          } catch {
            /* ignore */
          }
          return { name, version, mainFile }
        }),
      }
    } catch {
      return { packages: [] }
    }
  })

  // OpenBridge native + local dev plugins
  // Always scans ~/.openbridge/plugins/openbridge (canonical install location)
  // plus any extra directories in config.localPluginSources (for dev/testing)
  app.get('/api/marketplace/local', async () => {
    const plugins: LocalPlugin[] = []
    const seen = new Set<string>()

    // Helper: scan a directory for openbridge-* sub-packages
    function scanDir(dir: string) {
      if (!existsSync(dir)) return
      let entries: string[]
      try {
        entries = readdirSync(dir, { encoding: 'utf8', withFileTypes: false }) as string[]
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.startsWith('openbridge-')) continue
        const pkgPath = join(dir, entry, 'package.json')
        if (!existsSync(pkgPath)) continue
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
          const name: string = pkg.name ?? entry
          if (seen.has(name)) continue // deduplicate across sources
          seen.add(name)
          plugins.push({
            name,
            version: pkg.version ?? '0.0.0',
            description: pkg.description ?? '',
            author: packageAuthor(pkg),
            path: join(dir, entry),
            platform: pkg.openbridge?.platform,
            displayName: pkg.openbridge?.displayName,
          })
        } catch {
          /* skip */
        }
      }
    }

    // 1. Canonical install location (highest priority: shows installed native plugins)
    scanDir(OB_PLUGINS_DIR)

    // 2. Extra dev/test directories from config
    for (const sourceDir of localPluginSources) scanDir(sourceDir)

    return { plugins }
  })

  // ─── Plugin metadata cache helpers ─────────────────────────────────────────
  const metadataCachePath = resolve(os.homedir(), '.openbridge', 'plugin-metadata-cache.json')

  function loadMetadataCache(): Record<string, any> {
    try {
      if (existsSync(metadataCachePath)) {
        return JSON.parse(readFileSync(metadataCachePath, 'utf8'))
      }
    } catch {
      /* ignore */
    }
    return {}
  }

  function saveMetadataCache(cache: Record<string, any>) {
    try {
      mkdirSync(dirname(metadataCachePath), { recursive: true })
      writeFileSync(metadataCachePath, JSON.stringify(cache, null, 2), 'utf8')
    } catch (err) {
      log.warn(`Failed to save metadata cache: ${err}`)
    }
  }

  async function fetchAndCacheEnrichedMetadata(pkgName: string): Promise<Record<string, any> | undefined> {
    try {
      // Direct call, not a fetch back into our own HTTP server. See the note on
      // enrichPackageMetadata: the old self-fetch guessed the wrong port and
      // failed silently, so no plugin ever got an avatar or a sponsor link.
      const enriched = await enrichPackageMetadata(pkgName)
      if (enriched) {
        const cache = loadMetadataCache()
        cache[pkgName] = enriched
        saveMetadataCache(cache)
        return enriched as Record<string, any>
      }
    } catch (err) {
      log.warn(`Failed to fetch enriched metadata for ${pkgName}: ${err}`)
    }
    return undefined
  }

  // ─── Plugin update checker ─────────────────────────────────────────────────
  // Queries npm registry for latest versions of all installed plugins and
  // sets `availableUpdate` on each PluginInstance when a newer version exists.

  async function checkPluginUpdates(): Promise<number> {
    const plugins = registry.getAll()
    let updatesFound = 0

    for (const plugin of plugins) {
      const name = plugin.manifest.name
      const currentVersion = plugin.manifest.version
      if (!currentVersion || currentVersion === '?.?.?') continue

      try {
        const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, {
          signal: AbortSignal.timeout(5000),
          headers: { Accept: 'application/json' },
        })
        if (!res.ok) continue
        const data = (await res.json()) as { version?: string }
        const latest = data.version
        if (!latest) continue

        if (latest !== currentVersion) {
          plugin.availableUpdate = latest
          updatesFound++
          if (notifications) pluginUpdate(notifications, { id: plugin.id, name, current: currentVersion }, latest)
        } else {
          plugin.availableUpdate = undefined
        }
      } catch {
        // npm unreachable for this package, skip
      }
    }

    if (updatesFound > 0) {
      log.info(`Plugin update check: ${updatesFound} update(s) available`)
    }
    return updatesFound
  }

  // Check for updates on startup (after a delay for plugins to register) and every 6 hours
  setTimeout(() => checkPluginUpdates(), 60_000)
  setInterval(() => checkPluginUpdates(), 6 * 60 * 60_000)

  app.get('/api/plugins/updates', async () => {
    const count = await checkPluginUpdates()
    const updates = registry
      .getAll()
      .filter((p) => p.availableUpdate)
      .map((p) => ({
        name: p.manifest.name,
        current: p.manifest.version,
        latest: p.availableUpdate,
      }))
    return { count, updates }
  })

  app.post('/api/marketplace/install', async (req) => {
    const { package: pkg } = req.body as { package: string }
    if (!pkg || !/^[a-z0-9@._/-]+$/i.test(pkg)) {
      throw { statusCode: 400, message: 'Invalid package name' }
    }
    mkdirSync(HB_PLUGINS_DIR, { recursive: true })
    await new Promise<void>((ok, fail) => {
      const child = spawn('npm', ['install', '--prefix', HB_PLUGINS_DIR, pkg], {
        stdio: 'pipe',
        env: { ...process.env },
      })
      child.on('close', (code) => (code === 0 ? ok() : fail(new Error(`npm exited with ${code}`))))
    })
    // Find the installed plugin's main file
    let mainFile = ''
    try {
      const pkgPath = join(HB_PLUGINS_DIR, 'node_modules', pkg, 'package.json')
      const p = JSON.parse(readFileSync(pkgPath, 'utf8'))
      mainFile = join(HB_PLUGINS_DIR, 'node_modules', pkg, p.main ?? 'index.js')
    } catch {
      /* ignore */
    }

    // Detect if native OpenBridge plugin and register immediately
    let isNative = false
    try {
      const pkgPath = join(HB_PLUGINS_DIR, 'node_modules', pkg, 'package.json')
      const p = JSON.parse(readFileSync(pkgPath, 'utf8'))
      isNative = (Array.isArray(p.keywords) && p.keywords.includes('openbridge-plugin')) || p.openbridge != null

      if (isNative) {
        // Register as a pseudo-plugin so it appears in the UI immediately
        // It will be fully loaded on next restart
        const pseudoPlugin: import('@nubisco/openbridge-core').Plugin = {
          manifest: {
            name: p.name ?? pkg,
            version: p.version ?? '?.?.?',
            description: p.description ?? '',
            author: packageAuthor(p),
          },
        }
        if (!registry.get(p.name ?? pkg)) {
          registry.register(pseudoPlugin)
          registry.updateStatus(p.name ?? pkg, 'stopped')
        }
        log.info(`Discovered plugin: ${p.name ?? pkg}`)
      }
    } catch {
      /* ignore detection errors */
    }

    // Fetch and cache enriched metadata in the background (non-blocking)
    fetchAndCacheEnrichedMetadata(pkg).catch((err) => log.warn(`Failed to cache metadata for ${pkg}: ${err}`))

    log.info(`Installed plugin: ${pkg}`)
    return { installed: pkg, mainFile, pluginsDir: HB_PLUGINS_DIR, isNative, needsRestart: isNative }
  })

  app.post('/api/marketplace/update/:name', async (req) => {
    const { name } = req.params as { name: string }
    if (!name || !/^[a-z0-9@._/-]+$/i.test(name)) {
      throw { statusCode: 400, message: 'Invalid package name' }
    }

    const entry = registry.get(name)
    const targetVersion = entry?.instance.availableUpdate
    const installArg = targetVersion ? `${name}@${targetVersion}` : name

    mkdirSync(HB_PLUGINS_DIR, { recursive: true })
    await new Promise<void>((ok, fail) => {
      const child = spawn('npm', ['install', '--prefix', HB_PLUGINS_DIR, installArg], {
        stdio: 'pipe',
        env: { ...process.env },
      })
      child.on('close', (code) => (code === 0 ? ok() : fail(new Error(`npm exited with ${code}`))))
    })

    // Update the in-memory manifest version so the UI reflects the change immediately
    if (entry) {
      try {
        const pkgPath = join(HB_PLUGINS_DIR, 'node_modules', name, 'package.json')
        const p = JSON.parse(readFileSync(pkgPath, 'utf8'))
        entry.instance.manifest.version = p.version ?? entry.instance.manifest.version
        entry.instance.manifest.description = p.description ?? entry.instance.manifest.description
      } catch {
        // If we can't read the new version, the restart will pick it up
      }
      entry.instance.availableUpdate = undefined
    }

    log.info(`Updated plugin: ${name} to ${targetVersion ?? 'latest'}`)
    return { updated: name, version: targetVersion ?? 'latest', needsRestart: true }
  })

  app.delete('/api/marketplace/uninstall/:name', async (req) => {
    const { name } = req.params as { name: string }
    if (!name || !/^[a-z0-9@._/-]+$/i.test(name)) {
      throw { statusCode: 400, message: 'Invalid package name' }
    }
    await new Promise<void>((ok, fail) => {
      const child = spawn('npm', ['uninstall', '--prefix', HB_PLUGINS_DIR, name], {
        stdio: 'pipe',
        env: { ...process.env },
      })
      child.on('close', (code) => (code === 0 ? ok() : fail(new Error(`npm exited with ${code}`))))
    })

    // Remove stale plugin instances from in-memory registry so /plugins updates immediately.
    const removedInstances = registry.unregisterWhere((instance) => {
      if (instance.manifest.name === name) return true
      const desc = instance.manifest.description ?? ''
      // Backward compatibility for older pseudo-plugin descriptions.
      return desc.includes(`Homebridge platform: ${name}`)
    })

    // Prune config.platforms AND config.plugins entries for this package.
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as any
      let changed = false

      // Remove from platforms (Homebridge-compat plugins)
      if (Array.isArray(cfg.platforms)) {
        const before = cfg.platforms.length
        cfg.platforms = cfg.platforms.filter((p: any) => {
          const pluginPath = String(p?.plugin ?? '')
          return !pluginPath.includes(`/node_modules/${name}/`)
        })
        if (cfg.platforms.length !== before) changed = true
      }

      // Remove from plugins (native OpenBridge plugins)
      if (Array.isArray(cfg.plugins)) {
        const before = cfg.plugins.length
        cfg.plugins = cfg.plugins.filter((p: any) => p?.name !== name)
        if (cfg.plugins.length !== before) changed = true
      }

      if (changed) {
        writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8')
      }
    } catch {
      /* ignore config pruning errors */
    }

    // Remove any symlink in the native plugins dir
    try {
      const { readdirSync, lstatSync, unlinkSync, readlinkSync } = await import('fs')
      const nativeDir = join(OPENBRIDGE_HOME, 'plugins', 'openbridge')
      if (existsSync(nativeDir)) {
        for (const entry of readdirSync(nativeDir)) {
          const entryPath = join(nativeDir, entry)
          try {
            const stat = lstatSync(entryPath)
            if (stat.isSymbolicLink()) {
              const target = readlinkSync(entryPath)
              if (entry.includes(name.replace(/^@[^/]+\//, '')) || target.includes(name)) {
                unlinkSync(entryPath)
                log.info(`Removed symlink: ${entryPath}`)
              }
            }
          } catch {
            /* skip */
          }
        }
      }
    } catch {
      /* ignore symlink cleanup errors */
    }

    // Clear metadata cache for this plugin
    try {
      const cache = loadMetadataCache()
      delete cache[name]
      saveMetadataCache(cache)
    } catch {
      /* ignore cache cleanup errors */
    }

    log.info(`Uninstalled plugin: ${name}`)
    return { uninstalled: name, removedInstances }
  })

  // ─── Daemon restart ───────────────────────────────────────────────────────
  app.post('/api/daemon/restart', async (_req, reply) => {
    log.info('Restart requested via API: respawning...')
    await reply.send({ restarting: true })
    setTimeout(() => {
      // In dev mode (OPENBRIDGE_DEV=true set by the dev script), tsx watch
      // detects the exit and restarts.
      if (process.env.OPENBRIDGE_DEV === 'true') {
        process.exit(0)
        return
      }
      // Otherwise hand over to the same watchdog the self-update uses, which
      // starts a replacement only if nothing else has by the time it looks.
      //
      // Spawning our own replacement unconditionally, which is what this did,
      // is wrong anywhere a supervisor is watching: under OpenRC
      // `supervise-daemon` both the child and the supervisor's respawn come
      // up, one wins the port and the other dies on EADDRINUSE, and the
      // orphan holding 8582 and 51829 outlives the service that is supposed
      // to own them. That failure has been diagnosed on the Pi more than
      // once, and it looks like a crash loop rather than a bad restart.
      const bound = app.server.address()
      restartDaemon(typeof bound === 'object' && bound ? bound.port : 8582, (m) => log.info(m))
    }, 300)
  })

  // ─── Logs ─────────────────────────────────────────────────────────────────
  app.get('/api/logs', async (req) => {
    const query = req.query as { plugin?: string; limit?: string }
    const entries = readLogs({ plugin: query.plugin, limit: query.limit ? parseInt(query.limit) : 200 })
    return { entries }
  })

  app.get('/ws/logs', { websocket: true }, (ws: WebSocket) => {
    log.debug('Log WebSocket client connected')
    const unsubscribe = Logger.subscribe((entry: LogEntry) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(entry))
    })
    ws.on('close', () => {
      unsubscribe()
      log.debug('Log WebSocket client disconnected')
    })
  })

  // ─── Plugin config schema ────────────────────────────────────────────────
  // Returns parsed config.schema.json for a given installed HB plugin
  app.get('/api/marketplace/plugin-schema/:name', async (req) => {
    const { name } = req.params as { name: string }
    const pkgDir = join(HB_PLUGINS_DIR, 'node_modules', name)
    const schemaPath = join(pkgDir, 'config.schema.json')
    if (!existsSync(schemaPath)) {
      // Also try at package root (some plugins ship it differently)
      const altPath = join(pkgDir, 'homebridge-ui', 'config.schema.json')
      if (existsSync(altPath)) return { schema: JSON.parse(readFileSync(altPath, 'utf8')) }
      return { schema: null }
    }
    return { schema: JSON.parse(readFileSync(schemaPath, 'utf8')) }
  })

  // Helper: Extract GitHub repo URL from various sources
  function extractGithubRepo(pkg: any): string | null {
    let repo = pkg.repository?.url ?? pkg.repository ?? pkg.homepage ?? pkg.links?.repository ?? ''
    if (typeof repo !== 'string') return null

    // Normalize common npm package repository URL forms:
    // - git+https://github.com/owner/repo.git
    // - https://github.com/owner/repo
    // - github:owner/repo
    // - git@github.com:owner/repo.git
    repo = repo
      .trim()
      .replace(/^github:/, 'https://github.com/')
      .replace(/^git\+/, '')
      .replace(/^git@github\.com:/, 'https://github.com/')

    const match = repo.match(/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/?#].*)?$/)
    return match ? `${match[1]}/${match[2]}` : null
  }

  function parseCompactGithubCount(raw: string): number | undefined {
    const text = raw.trim().toLowerCase().replace(/,/g, '')
    const m = text.match(/([0-9]*\.?[0-9]+)\s*([km])?/)
    if (!m) return undefined
    const value = Number(m[1])
    if (Number.isNaN(value)) return undefined
    if (m[2] === 'k') return Math.round(value * 1000)
    if (m[2] === 'm') return Math.round(value * 1_000_000)
    return Math.round(value)
  }

  /**
   * Build the enriched marketplace record for a package: npm stats, GitHub
   * stars and sponsors, docs link and README.
   *
   * A plain function rather than only an HTTP route, because the cache filler
   * used to reach it by fetching `http://localhost:${process.env.PORT ?? 8000}`.
   * The port is read from OPENBRIDGE_PORT, not PORT, so that env var is never
   * set and every call went to port 8000 where nothing listens. The failure was
   * swallowed by a `.catch(() => null)`, so enrichment silently did nothing for
   * every plugin: no avatar, no sponsor link, no docs link, and a metadata cache
   * that only ever aged. Calling it directly removes the guess entirely.
   */
  async function enrichPackageMetadata(name: string): Promise<Record<string, unknown>> {
    try {
      // Start with basic package info from npm registry
      const npmRes = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
        signal: AbortSignal.timeout(5000),
        headers: { Accept: 'application/json' },
      })
      if (!npmRes.ok) return { name }

      const npmData = (await npmRes.json()) as any
      const latestVersion = npmData['dist-tags']?.latest ?? npmData.version
      const packData = npmData.versions?.[latestVersion] ?? {}

      // Fetch npm download stats
      let weeklyDownloads: number | undefined
      try {
        const statsRes = await fetch(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(name)}`, {
          signal: AbortSignal.timeout(3000),
          headers: { Accept: 'application/json' },
        })
        if (statsRes.ok) {
          const stats = (await statsRes.json()) as { downloads?: number }
          weeklyDownloads = stats.downloads
        }
      } catch {
        /* stats not available */
      }

      // Extract GitHub repo and fetch stars + sponsors
      const githubRepo = extractGithubRepo(packData)
      let githubStars: number | undefined
      let githubSponsorsUrl: string | undefined

      if (githubRepo) {
        const owner = githubRepo.split('/')[0]
        if (owner) {
          // Keep sponsor link available even when GitHub API rate limits.
          githubSponsorsUrl = `https://github.com/sponsors/${owner}`
        }

        try {
          const ghRes = await fetch(`https://api.github.com/repos/${githubRepo}`, {
            signal: AbortSignal.timeout(5000),
            headers: { Accept: 'application/json', 'User-Agent': 'OpenBridge' },
          })
          if (ghRes.ok) {
            const ghData = (await ghRes.json()) as any
            githubStars = ghData.stargazers_count
          }
        } catch {
          /* GitHub API not available */
        }

        // Fallback: scrape stars from repo page when API is unavailable/rate-limited.
        if (githubStars == null) {
          try {
            const htmlRes = await fetch(`https://github.com/${githubRepo}`, {
              signal: AbortSignal.timeout(5000),
              headers: { 'User-Agent': 'OpenBridge' },
            })
            if (htmlRes.ok) {
              const html = await htmlRes.text()
              const starBlock =
                html.match(new RegExp(`href="/${githubRepo}/stargazers"[^>]*>\\s*([\\s\\S]*?)<\\/a>`, 'i'))?.[1] ?? ''
              const starText = starBlock
                .replace(/<[^>]*>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
              githubStars = parseCompactGithubCount(starText)
            }
          } catch {
            /* HTML fallback unavailable */
          }
        }
      }

      // Try to fetch README
      let readme: string | undefined
      let badges: string[] | undefined
      if (githubRepo) {
        try {
          const readmeRes = await fetch(`https://raw.githubusercontent.com/${githubRepo}/HEAD/README.md`, {
            signal: AbortSignal.timeout(3000),
          })
          if (readmeRes.ok) {
            const content = await readmeRes.text()
            readme = content
            // Extract badge markdown links: ![...](...)
            const badgeMatches = content.match(/!\[.*?\]\(.*?\)/g) ?? []
            badges = badgeMatches.slice(0, 5) // Limit to first 5 badges
          }
        } catch {
          /* README not available */
        }
      }

      // Extract documentation URL from package.json
      let documentationUrl: string | undefined
      if (packData.homepage) documentationUrl = packData.homepage
      else if (packData.repository?.url) {
        const match = packData.repository.url.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/)
        if (match) documentationUrl = `https://github.com/${match[1]}/${match[2]}`
      }

      const enrichedPayload = {
        name,
        version: latestVersion,
        description: packData.description ?? npmData.description,
        author: packData.author,
        links: packData.links ?? {
          npm: `https://www.npmjs.com/package/${name}`,
          repository: githubRepo ? `https://github.com/${githubRepo}` : undefined,
          homepage: packData.homepage,
        },
        date: npmData.time?.[latestVersion] ?? new Date().toISOString(),
        weeklyDownloads,
        githubStars,
        githubSponsorsUrl,
        documentationUrl,
        badges,
        readme,
      }

      // Persist metadata so plugins page can reuse it across route changes/reloads.
      try {
        const cache = loadMetadataCache()
        cache[name] = enrichedPayload
        saveMetadataCache(cache)
      } catch {
        /* ignore cache save errors */
      }

      return enrichedPayload
    } catch (err) {
      log.debug(`Failed to enrich metadata for ${name}: ${err}`)
      return { name }
    }
  }

  // Enriched marketplace metadata endpoint
  app.get('/api/marketplace/enriched/:name', async (req) =>
    enrichPackageMetadata((req.params as { name: string }).name),
  )

  // ─── Interactive shell WebSocket (PTY) ───────────────────────────────────
  // node-pty is an optional dependency: it only powers the interactive shell pane.
  // Everything else (HAP bridge, plugins, API, logs) works without it.
  try {
    const nodePtyDir = resolve(dirname(_req.resolve('node-pty')), '..')
    // Ensure node-pty's spawn-helper has execute permission (pnpm doesn't preserve +x on prebuilds)
    const arch = `${process.platform}-${process.arch}`
    const spawnHelper = join(nodePtyDir, 'prebuilds', arch, 'spawn-helper')
    if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755)
    shellAvailable = true
  } catch {
    log.info('node-pty is not installed: the interactive shell pane is disabled. Everything else runs normally.')
  }

  app.get('/ws/shell', { websocket: true }, (ws: WebSocket) => {
    let pty: any = null
    if (!shellAvailable) {
      ws.send(
        `\r\n\x1b[33mInteractive shell unavailable: the optional 'node-pty' dependency is not installed.\x1b[0m\r\n` +
          `\x1b[2mInstall it to enable this pane, e.g. 'npm i -g node-pty'. All other OpenBridge features are unaffected.\x1b[0m\r\n`,
      )
      ws.close()
      return
    }
    try {
      const nodePty = _req('node-pty')
      const shell = resolveShell()
      pty = nodePty.spawn(shell, [], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: process.env.HOME ?? process.cwd(),
        // The shell reads $SHELL too (subshells, editors), so it gets the one
        // that was resolved, even when the daemon itself had none.
        env: { ...process.env, SHELL: shell },
      })

      pty.onData((data: string) => {
        if (ws.readyState === ws.OPEN) ws.send(data)
      })

      pty.onExit(() => {
        if (ws.readyState === ws.OPEN) ws.close()
      })
    } catch (err) {
      ws.send(`\r\n\x1b[31mFailed to start shell: ${err}\x1b[0m\r\n`)
      ws.close()
      return
    }

    ws.on('message', (raw: Buffer) => {
      try {
        const msg = JSON.parse(raw.toString())
        if (msg.type === 'input') pty?.write(msg.data)
        if (msg.type === 'resize') pty?.resize(Number(msg.cols), Number(msg.rows))
      } catch {
        // plain string input fallback
        pty?.write(raw.toString())
      }
    })

    ws.on('close', () => {
      try {
        pty?.kill()
      } catch {
        /* ignore */
      }
    })
  })

  // Terminal WebSocket: streams ANSI-formatted log lines for xterm.js
  app.get('/ws/terminal', { websocket: true }, (ws: WebSocket) => {
    function ansiLine(entry: LogEntry): string {
      const ANSI: Record<string, string> = {
        debug: '\x1b[90m',
        info: '\x1b[36m',
        warn: '\x1b[33m',
        error: '\x1b[31m',
      }
      const reset = '\x1b[0m'
      const dim = '\x1b[2m'
      const time = new Date(entry.timestamp).toLocaleTimeString()
      const level = entry.level.toUpperCase().padEnd(5)
      const plugin = entry.plugin !== 'system' ? `\x1b[35m[${entry.plugin}]${reset} ` : ''
      return `${dim}${time}${reset} ${ANSI[entry.level] ?? ''}${level}${reset} ${plugin}${entry.message}\r\n`
    }

    // Replay recent history
    const history = Logger.getEntries(undefined, 500)
    for (const entry of history) {
      if (ws.readyState === ws.OPEN) ws.send(ansiLine(entry))
    }

    const unsubscribe = Logger.subscribe((entry: LogEntry) => {
      if (ws.readyState === ws.OPEN) ws.send(ansiLine(entry))
    })

    ws.on('close', unsubscribe)
  })

  // ─── Serve built UI ───────────────────────────────────────────────────────
  if (uiAvailable) {
    await app.register(fastifyStatic, { root: uiDist, wildcard: false })
    app.setNotFoundHandler(async (_req, reply) => reply.sendFile('index.html'))
    log.info(`Serving UI from ${uiDist}`)
  } else {
    app.get('/', async () => ({
      name: 'OpenBridge Daemon',
      version: OPENBRIDGE_VERSION,
      ui: 'not built: run: cd apps/ui && pnpm build',
    }))
  }

  return app
}
