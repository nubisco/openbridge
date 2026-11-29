/**
 * Every few minutes, asks Accord about each person with a live session, and
 * ends access for anyone it no longer counts as a member of OpenBridge.
 *
 * Accord answers removed, deactivated and erased the same way (404
 * `not_a_member`), so all three get the same treatment: their sessions end,
 * their open sockets close, their MCP tokens and connections are revoked, and
 * what they had read or cleared in the bell is deleted. That last part is
 * erasure's: it is the only personal data the bridge keeps about someone.
 *
 * An answer that is not Accord's own (`unknown`) changes nothing, and the
 * person is asked about again at the next sweep. See accord-members.ts.
 */

import type { MemberCheck } from './accord-members.js'

export interface MemberWatchOptions {
  /** Everyone who holds access: live sessions, and MCP tokens, grants and codes. */
  activeUserIds: () => string[]
  checkMember: (userId: string) => Promise<MemberCheck>
  /** Ends access for someone Accord no longer counts as a member. */
  onGone: (userId: string) => void
  /** Applies what Accord now says about a member (name, address, picture). */
  onMember?: (userId: string, check: Extract<MemberCheck, { status: 'member' }>) => void
  intervalMs: number
  log?: (message: string) => void
}

export interface MemberWatch {
  /** One pass over everyone with a live session. Resolves when it is done. */
  sweep(): Promise<void>
  stop(): void
}

export function startMemberWatch(options: MemberWatchOptions): MemberWatch {
  let running: Promise<void> | null = null

  async function pass(): Promise<void> {
    let unknown = 0
    for (const userId of options.activeUserIds()) {
      const check = await options.checkMember(userId)
      if (check.status === 'gone') {
        options.onGone(userId)
        options.log?.(`Accord no longer counts ${userId} as a member: access ended`)
      } else if (check.status === 'member') {
        options.onMember?.(userId, check)
      } else {
        unknown++
        if (unknown === 1)
          options.log?.(`Accord could not be asked (${check.reason}), sessions kept until the next check`)
      }
    }
  }

  function sweep(): Promise<void> {
    // One sweep at a time: a slow Accord must not pile them up.
    if (!running) running = pass().finally(() => (running = null))
    return running
  }

  const timer = setInterval(() => void sweep().catch(() => {}), options.intervalMs)
  timer.unref?.()

  return {
    sweep,
    stop: () => clearInterval(timer),
  }
}

export interface MemberGateOptions {
  checkMember: (userId: string) => Promise<MemberCheck>
  /** Ends access for someone Accord no longer counts as a member. */
  onGone: (userId: string) => void
  /** How long an answer is reused. A minute unless set. */
  cacheMs?: number
  clock?: () => number
}

/**
 * Asks Accord whether a person may still use a token they present, reusing
 * each answer for a short while so a busy MCP client does not ask on every
 * call. `gone` ends their access at once and refuses. `unknown` lets them
 * through, for the same reason sessions are kept when Accord is unreachable.
 */
export function memberGate(options: MemberGateOptions): (userId: string) => Promise<boolean> {
  const cacheMs = options.cacheMs ?? 60_000
  const clock = options.clock ?? Date.now
  const answers = new Map<string, { allowed: boolean; at: number }>()
  return async (userId) => {
    const cached = answers.get(userId)
    if (cached && clock() - cached.at < cacheMs) return cached.allowed
    const check = await options.checkMember(userId)
    const allowed = check.status !== 'gone'
    if (!allowed) options.onGone(userId)
    answers.set(userId, { allowed, at: clock() })
    return allowed
  }
}
