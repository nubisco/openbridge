import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AccordMembers, accordMemberCredentials, memberCheckIntervalMs } from '../accord-members.js'
import { startMemberWatch } from '../member-watch.js'
import { SessionStore } from '../sessions.js'
import { NotificationStore, openBridgeUpdate } from '../notifications.js'
import { AccessStore } from '../access.js'

const ORIGIN = 'https://auth.test'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

/** A fake Accord: the token route always works, the members route answers as told. */
function fakeAccord(members: (userId: string) => Response | Promise<Response>) {
  const calls: string[] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    if (url === `${ORIGIN}/api/auth/token`) return json(200, { access_token: 'm2m-token', expires_in: 300 })
    const m = url.match(/\/api\/m2m\/members\/(.+)$/)
    if (m) return members(decodeURIComponent(m[1]!))
    return json(404, {})
  }) as unknown as typeof fetch
  return { calls, client: new AccordMembers({ origin: ORIGIN, clientId: 'c', clientSecret: 's', fetch: fetchImpl }) }
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('AccordMembers.check', () => {
  it('reads a member with what Accord shows of them', async () => {
    const { client } = fakeAccord(() =>
      json(200, { user_id: 'u1', email: 'u1@x.test', name: 'Ana', role: 'member', picture: null }),
    )
    expect(await client.check('u1')).toEqual({ status: 'member', email: 'u1@x.test', name: 'Ana' })
  })

  it("is gone only on Accord's own not_a_member answer", async () => {
    expect(await fakeAccord(() => json(404, { error: 'not_a_member' })).client.check('u1')).toEqual({ status: 'gone' })
    // A 404 from something in between is not news about the person.
    expect((await fakeAccord(() => new Response('Not Found', { status: 404 })).client.check('u1')).status).toBe(
      'unknown',
    )
  })

  it('is unknown, never gone, when Accord cannot be reached or refuses the machine token', async () => {
    const down = fakeAccord(() => {
      throw new TypeError('fetch failed')
    })
    expect((await down.client.check('u1')).status).toBe('unknown')
    expect((await fakeAccord(() => json(502, {})).client.check('u1')).status).toBe('unknown')
    expect((await fakeAccord(() => json(401, { error: 'invalid_token' })).client.check('u1')).status).toBe('unknown')

    const tokenRefused = new AccordMembers({
      origin: ORIGIN,
      clientId: 'c',
      clientSecret: 'wrong',
      fetch: (async () => json(401, { error: 'invalid_client' })) as unknown as typeof fetch,
    })
    expect((await tokenRefused.check('u1')).status).toBe('unknown')
  })

  it('reuses the machine token between checks', async () => {
    const { client, calls } = fakeAccord(() => json(200, { user_id: 'u1' }))
    await client.check('u1')
    await client.check('u2')
    expect(calls.filter((u) => u.endsWith('/api/auth/token'))).toHaveLength(1)
  })
})

describe('configuration', () => {
  it('needs both client credentials', () => {
    expect(accordMemberCredentials({ ACCORD_CLIENT_ID: 'c' })).toBeNull()
    expect(accordMemberCredentials({ ACCORD_CLIENT_ID: 'c', ACCORD_CLIENT_SECRET: 's' })).toEqual({
      clientId: 'c',
      clientSecret: 's',
    })
  })

  it('checks every five minutes unless told otherwise, and never more often than every 30 seconds', () => {
    expect(memberCheckIntervalMs({})).toBe(300_000)
    expect(memberCheckIntervalMs({ ACCORD_MEMBER_CHECK_SECONDS: '120' })).toBe(120_000)
    expect(memberCheckIntervalMs({ ACCORD_MEMBER_CHECK_SECONDS: '1' })).toBe(300_000)
  })
})

describe('the membership watch', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** The pieces the daemon wires together, over a fake Accord. */
  function setup(members: (userId: string) => Response | Promise<Response>) {
    const dir = tmp('ob-member-watch-')
    const sessions = new SessionStore(join(dir, 'sessions.json'))
    const notifications = new NotificationStore(join(dir, 'notifications.json'))
    const access = new AccessStore(join(dir, 'access.json'))
    const { client } = fakeAccord(members)
    const watch = startMemberWatch({
      activeUserIds: () => sessions.activeUserIds(),
      checkMember: (userId) => client.check(userId),
      onGone: (userId) => {
        sessions.revokeUser(userId)
        access.revokeOwner(userId)
        notifications.forgetUser(userId)
      },
      onMember: (userId, check) => {
        if (check.email)
          sessions.updateProfile(userId, { email: check.email, ...(check.name ? { name: check.name } : {}) })
      },
      intervalMs: 300_000,
    })
    return { dir, sessions, notifications, access, watch }
  }

  it('cuts off a deactivated person within one interval, and leaves everyone else', async () => {
    vi.useFakeTimers()
    let deactivated = false
    const { sessions, watch } = setup((userId) =>
      userId === 'u-ana' && deactivated
        ? json(404, { error: 'not_a_member' })
        : json(200, { user_id: userId, email: `${userId}@x.test` }),
    )
    const ana = sessions.create('u-ana', { email: 'ana@x.test' }, 3600)
    const ben = sessions.create('u-ben', { email: 'ben@x.test' }, 3600)

    deactivated = true // Accord deactivates Ana between two checks.
    await vi.advanceTimersByTimeAsync(300_000)
    await watch.sweep()

    expect(sessions.get(ana.id)).toBeNull()
    expect(sessions.get(ben.id)).not.toBeNull()
    watch.stop()
  })

  it('keeps every session while Accord cannot be reached, and acts once it answers again', async () => {
    let reachable = false
    const { sessions, watch } = setup(() => {
      if (!reachable) throw new TypeError('fetch failed')
      return json(404, { error: 'not_a_member' })
    })
    const ana = sessions.create('u-ana', { email: 'ana@x.test' }, 3600)

    await watch.sweep()
    await watch.sweep()
    expect(sessions.get(ana.id)).not.toBeNull()

    reachable = true
    await watch.sweep()
    expect(sessions.get(ana.id)).toBeNull()
    watch.stop()
  })

  it("deletes an erased person's notification state, their tokens and connections", async () => {
    const { sessions, notifications, access, watch } = setup((userId) =>
      userId === 'u-ana' ? json(404, { error: 'not_a_member' }) : json(200, { user_id: userId, email: 'b@x.test' }),
    )
    sessions.create('u-ana', { email: 'ana@x.test' }, 3600)
    sessions.create('u-ben', { email: 'ben@x.test' }, 3600)
    openBridgeUpdate(notifications, '1.0.0', '1.1.0')
    notifications.markRead('u-ana')
    notifications.markRead('u-ben')
    const anaToken = access.createToken('Ana laptop', 'control', { id: 'u-ana', email: 'ana@x.test' })
    const benToken = access.createToken('Ben laptop', 'read', { id: 'u-ben', email: 'ben@x.test' })
    const hostToken = access.createToken('Host', 'read', { id: 'local', email: null })

    await watch.sweep()

    expect(notifications.unreadCount('u-ana')).toBe(1) // nothing remembered about Ana any more
    expect(notifications.unreadCount('u-ben')).toBe(0)
    expect(access.verify(anaToken.token)).toBeNull()
    expect(access.verify(benToken.token)).not.toBeNull()
    expect(access.verify(hostToken.token)).not.toBeNull()
    expect(JSON.stringify(access.listTokens())).not.toContain('ana@x.test')
    watch.stop()
  })

  it('handles the same answer twice without harm (a repeated check is a no-op)', async () => {
    const { sessions, notifications, watch } = setup(() => json(404, { error: 'not_a_member' }))
    sessions.create('u-ana', { email: 'ana@x.test' }, 3600)
    notifications.markRead('u-ana')
    await watch.sweep()
    expect(notifications.forgetUser('u-ana')).toBe(false)
    await watch.sweep()
    expect(sessions.activeUserIds()).toEqual([])
    watch.stop()
  })

  it("refreshes a member's name and address from Accord", async () => {
    const { sessions, watch } = setup(() => json(200, { user_id: 'u-ana', email: 'ana@new.test', name: 'Ana Maria' }))
    const ana = sessions.create('u-ana', { email: 'ana@old.test', name: 'Ana' }, 3600)
    await watch.sweep()
    expect(sessions.get(ana.id)).toMatchObject({ email: 'ana@new.test', name: 'Ana Maria' })
    watch.stop()
  })
})

describe('SessionStore', () => {
  it('survives a restart, and forgets expired sessions', () => {
    let now = 1_000_000_000_000
    const path = join(tmp('ob-sessions-'), 'sessions.json')
    const first = new SessionStore(path, () => now)
    const live = first.create('u1', { email: 'u1@x.test' }, 3600)
    const short = first.create('u2', { email: 'u2@x.test' }, 60)
    now += 120_000
    const second = new SessionStore(path, () => now)
    expect(second.get(live.id)?.userId).toBe('u1')
    expect(second.get(short.id)).toBeNull()
    expect(second.activeUserIds()).toEqual(['u1'])
  })
})
