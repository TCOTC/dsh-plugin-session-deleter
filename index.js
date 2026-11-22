/**
 * dsh-plugin-session-deleter — Host half.
 *
 * One operation, three callers:
 *
 *   - the sidebar "..." row of a Session (browser half → `/delete-session`)
 *   - the human command `/delete-session [session-id]`
 *   - the agent tool `session_delete`
 *
 * All three run {@link deleter.delete} so the UI and the model can never drift.
 *
 * Why the operation has two stages
 * --------------------------------
 * The Session log is append-only and the persistence seam has no deletion API
 * (`dsh-session-persistence-jsonl`: "Nothing deletes session files — logs
 * accumulate under `root` until removed externally; the seam has no deletion
 * API"). A live Session holds an open write handle, so its files cannot be
 * removed while its Agent is attached. The operation therefore:
 *
 *   1. resolves the Session's own directories under the persistence root,
 *   2. purges them immediately when nothing holds the Session,
 *   3. otherwise archives the Session (which stops its work and hides the row)
 *      and queues the id, then purges it on a bounded retry loop once the Agent
 *      is gone.
 *
 * The durable queue file lives beside the session store, so a deletion that
 * could not finish before shutdown is completed on the next start.
 *
 * On-disk layout the purge relies on (`dsh-session-persistence-jsonl`):
 *
 *   <root>/--<normalized-cwd>--/<encoded-session-id>/session[.vN].jsonl[.zstd]
 *
 * Only directories whose own name is the session id (or ends with it) are
 * removed, and ids are validated before any path is built.
 */
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Hard dependencies: without them this plugin offers nothing. */
export const inject = ['tools', 'commands']

/** A Session id, restricted to one path segment. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,200}$/
/** No single retry beyond this delay. */
const MAX_DELAY_MS = 30_000

/**
 * One more attempt, bounded so a long-stuck entry cannot grow the counter
 * forever. The value only feeds the retry backoff; it never stops the retries.
 * @param {number | undefined} attempts previous counter.
 * @returns {number} the next counter.
 */
function nextAttempts(attempts) {
  return Math.min((Number(attempts) || 0) + 1, 999)
}

/** DSH home, matching the Host's own convention. */
function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Session-persistence root; `DSH_SESSIONS_ROOT` overrides a relocated store. */
function sessionsRoot() {
  return process.env.DSH_SESSIONS_ROOT || join(dshHome(), 'sessions')
}

/** Durable deletion queue (ids whose files could not be removed yet). */
function queuePath() {
  return join(dshHome(), 'session-deleter-queue.json')
}

/**
 * Install the deletion service, its command, and its tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx owning plugin context.
 */
export function apply(ctx) {
  const timers = new Set()
  let draining = null
  let disposed = false

  /** Plugin log line; the Host owns the sink. */
  const log = (...args) => console.log('[session-deleter]', ...args)

  /** Read the durable queue, tolerating a missing or damaged file. */
  async function readQueue() {
    try {
      const raw = await readFile(queuePath(), 'utf8')
      const value = JSON.parse(raw)
      if (!Array.isArray(value)) return []
      return value.filter(entry => entry && typeof entry.sessionId === 'string')
    } catch {
      return []
    }
  }

  /** Replace the durable queue; a failure only costs the restart recovery. */
  async function writeQueue(entries) {
    try {
      await writeFile(queuePath(), JSON.stringify(entries, null, 0), 'utf8')
    } catch (error) {
      log('cannot persist the deletion queue', error)
    }
  }

  /** True while an Agent for this Session is attached in this process. */
  function isAttached(sessionId) {
    const agents = ctx.get('agents')
    return Boolean(agents?.get?.(sessionId))
  }

  /**
   * Resolve the directories this Session owns under the persistence root.
   * @param {string} sessionId validated Session id.
   * @returns {Promise<string[]>} absolute session-owned directories.
   */
  async function findSessionDirs(sessionId) {
    const root = sessionsRoot()
    const found = []
    let projects
    try {
      projects = await readdir(root, { withFileTypes: true })
    } catch {
      return found
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const projectDir = join(root, project.name)
      let entries
      try {
        entries = await readdir(projectDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        // Session ids are escaped into one safe path segment; for ordinary ids
        // the segment is the id itself. `endsWith` also covers a future escape
        // that only wraps the id in a wrapper.
        if (entry.name === sessionId || entry.name.endsWith(sessionId)) {
          found.push(join(projectDir, entry.name))
        }
      }
    }
    return found
  }

  /**
   * Remove the Session's own directories.
   * @param {string} sessionId validated Session id.
   * @returns {Promise<string[]>} the directories that were requested for removal.
   */
  async function purgeFiles(sessionId) {
    const dirs = await findSessionDirs(sessionId)
    for (const dir of dirs) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
    return dirs
  }

  /**
   * Drop the remaining registry bookkeeping for a Session that no longer has a
   * log: its pin, its archive entry, and any Workspace accounting.
   * @param {string} sessionId validated Session id.
   */
  async function cleanupRegistry(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) return
    // Both calls are existence-free and idempotent by contract.
    await Promise.allSettled([
      registry.unpinSession(sessionId),
      registry.unarchiveSession(sessionId),
    ])
    for (const workspace of registry.list()) {
      if (!workspace.sessionIds.includes(sessionId)) continue
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        log('cannot detach the Session from its Workspace', sessionId, error)
      }
    }
  }

  /**
   * Archive a Session durably, stopping its work: the archive gate is what
   * releases an attached Agent so the next purge attempt can remove the files.
   * @param {string} sessionId validated Session id.
   */
  async function archiveSession(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) return false
    await registry.archiveSession(sessionId, { stopActivity: true })
    return true
  }

  /** Run one purge pass over the durable queue. */
  function drain() {
    if (draining) return draining
    draining = (async () => {
      try {
        const queue = await readQueue()
        if (queue.length === 0) return
        const remaining = []
        for (const entry of queue) {
          const sessionId = entry.sessionId
          const attempts = Number(entry.attempts) || 0
          if (isAttached(sessionId)) {
            if (!entry.archived) {
              try {
                entry.archived = await archiveSession(sessionId)
              } catch (error) {
                log('cannot archive before deleting', sessionId, error)
              }
            }
            remaining.push({ ...entry, attempts: nextAttempts(attempts) })
            continue
          }
          try {
            const dirs = await purgeFiles(sessionId)
            await cleanupRegistry(sessionId)
            log('purged', sessionId, dirs.length)
          } catch (error) {
            log('purge still blocked', sessionId, error)
            remaining.push({ ...entry, attempts: nextAttempts(attempts) })
          }
        }
        await writeQueue(remaining)
        if (remaining.length > 0) {
          // Never park a promised deletion: an attached Session can stay open
          // for hours, and its handle is the only thing blocking the purge.
          // Retry at the capped interval for as long as this process lives; the
          // next start picks the queue up again.
          const highest = Math.max(...remaining.map(entry => Number(entry.attempts) || 1))
          scheduleDrain(Math.min(MAX_DELAY_MS, 1000 * 2 ** Math.min(highest, 5)))
        }
      } catch (error) {
        log('deletion sweep failed', error)
      } finally {
        draining = null
      }
    })()
    return draining
  }

  /**
   * Run the queue after a delay on a timer this plugin owns.
   * @param {number} delay milliseconds before the pass.
   */
  function scheduleDrain(delay) {
    if (disposed) return
    const handle = setTimeout(() => {
      timers.delete(handle)
      void drain()
    }, Math.max(0, delay))
    timers.add(handle)
  }

  /** Add one id to the durable queue (prepending it, de-duplicated). */
  async function enqueue(sessionId) {
    const queue = await readQueue()
    const rest = queue.filter(entry => entry.sessionId !== sessionId)
    rest.unshift({ sessionId, attempts: 0, archived: false, requestedAt: Date.now() })
    await writeQueue(rest)
  }

  /** Drop one id from the durable queue. */
  async function dequeue(sessionId) {
    const queue = await readQueue()
    const rest = queue.filter(entry => entry.sessionId !== sessionId)
    if (rest.length !== queue.length) await writeQueue(rest)
  }

  /**
   * The one deletion operation behind the row action, the command, and the tool.
   * @param {string} rawSessionId Session id from any caller.
   * @param {{ dryRun?: boolean }} [options] `dryRun` reports without touching disk.
   * @returns {Promise<{status: string, sessionId: string, dirs?: string[], reason?: string}>}
   *   `deleted`, `queued` (archived, purged later), `not-found`, `invalid`,
   *   `dry-run`, or `error`.
   */
  async function deleteSession(rawSessionId, options = {}) {
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
    if (!SESSION_ID.test(sessionId)) {
      return { status: 'invalid', sessionId, reason: 'not a session id' }
    }
    try {
      const dirs = await findSessionDirs(sessionId)
      if (options.dryRun) {
        const persistence = ctx.get('sessionPersistence')
        let stored
        if (dirs.length === 0 && persistence) {
          try {
            stored = await persistence.stat(sessionId)
          } catch {
            stored = undefined
          }
        }
        return {
          status: 'dry-run',
          sessionId,
          dirs,
          attached: isAttached(sessionId),
          stored: stored !== undefined,
        }
      }
      if (dirs.length === 0) {
        const persistence = ctx.get('sessionPersistence')
        let stored
        if (persistence) {
          try {
            stored = await persistence.stat(sessionId)
          } catch {
            stored = undefined
          }
        }
        if (stored === undefined) return { status: 'not-found', sessionId }
        // Known to persistence but nothing materialized on disk: only the
        // registry bookkeeping can remain.
        await cleanupRegistry(sessionId)
        await dequeue(sessionId)
        return { status: 'deleted', sessionId, dirs: [] }
      }
      if (isAttached(sessionId)) {
        await enqueue(sessionId)
        scheduleDrain(150)
        return { status: 'queued', sessionId, dirs }
      }
      try {
        await purgeFiles(sessionId)
        await cleanupRegistry(sessionId)
        await dequeue(sessionId)
        return { status: 'deleted', sessionId, dirs }
      } catch (error) {
        await enqueue(sessionId)
        scheduleDrain(1000)
        return {
          status: 'queued',
          sessionId,
          dirs,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    } catch (error) {
      return {
        status: 'error',
        sessionId,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Startup recovery: finish deletions queued by an earlier process.
  // ---------------------------------------------------------------------------
  ctx.effect(() => {
    scheduleDrain(1500)
    return () => {
      disposed = true
      for (const handle of timers) clearTimeout(handle)
      timers.clear()
    }
  })

  // ---------------------------------------------------------------------------
  // Human command: /delete-session [session-id]
  // ---------------------------------------------------------------------------
  ctx.effect(() =>
    ctx.commands.register({
      name: 'delete-session',
      description: '永久删除一个会话记录；省略 ID 时删除当前会话',
      handler: async invocation => {
        // `rawInput` is the argument text after the command name.
        const raw = String(invocation.rawInput ?? '').trim()
        const argument = raw.replace(/^\/?delete-session\b/i, '').trim().split(/\s+/)[0] ?? ''
        const sessionId = argument || invocation.agent?.id || ''
        const result = await deleteSession(sessionId)
        const text = describe(result)
        return { kind: result.status === 'error' || result.status === 'invalid' ? 'error' : 'success', text }
      },
    }),
  )

  // ---------------------------------------------------------------------------
  // Agent tool: session_delete
  // ---------------------------------------------------------------------------
  ctx.effect(() =>
    ctx.tools.register({
      name: 'session_delete',
    description:
      'Permanently delete one stored conversation: removes its session log from disk and its pin/archive/Workspace bookkeeping. This cannot be undone, so use it only when the user explicitly asks to delete that exact session. A session currently attached in this process is archived first and its files are removed as soon as its process handle is released (this run may only report "queued").',
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Exact session id to delete, e.g. session-1f2e3d4c-....',
        },
        dryRun: {
          type: 'boolean',
          description: 'Report the directories and attachment state without deleting anything.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          sessionId: { type: 'string' },
          dirs: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
          attached: { type: 'boolean' },
        },
        required: ['status', 'sessionId'],
      },
      render(_args, value) {
        return [{ type: 'text', text: `session_delete → ${JSON.stringify(value)}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      return deleteSession(input.sessionId, { dryRun: input.dryRun === true })
    },
    }),
  )

  /** User-facing one-line outcome for the command. */
  function describe(result) {
    switch (result.status) {
      case 'deleted':
        return `已删除会话 ${result.sessionId}（清理 ${result.dirs?.length ?? 0} 个目录）`
      case 'queued':
        return `会话 ${result.sessionId} 正在使用中：已停止并归档，磁盘记录会在其释放后删除`
      case 'not-found':
        return `没有找到会话 ${result.sessionId}`
      case 'invalid':
        return `无效的会话 ID：${result.sessionId || '(empty)'}`
      default:
        return `删除会话失败：${result.reason ?? 'unknown error'}`
    }
  }
}
