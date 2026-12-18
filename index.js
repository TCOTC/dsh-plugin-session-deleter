/**
 * dsh-plugin-session-deleter — Host half.
 *
 * One operation, three callers:
 *
 *   - the sidebar "..." row of a Session (browser half → `/delete-session`)
 *   - the human command `/delete-session <session-id>`
 *   - the agent tool `session_delete`
 *
 * All three run {@link deleter.delete} so the UI and the model can never drift.
 * The operation removes the Session's log directory and its Workspace
 * bookkeeping. Attachments and derived caches live in separate stores and are
 * deliberately left alone: attachment objects may be shared, and the app has
 * no public cache-deletion API for this plugin to call.
 *
 * Why the operation has two stages
 * --------------------------------
 * The Session log is append-only and the persistence seam has no deletion API
 * (`dsh-session-persistence-jsonl`: "Nothing deletes session files — logs
 * accumulate under `root` until removed externally; the seam has no deletion
 * API"). A live Agent can append through its Session at any time, so its files
 * are not unlinked while that Agent remains attached. The operation therefore:
 *
 *   1. resolves the Session's own directories under the persistence root,
 *   2. purges them immediately when nothing holds the Session,
 *   3. otherwise archives the Session (which stops its work and hides the row)
 *      and queues the id, then purges it on a bounded retry loop once the Agent
 *      is gone. DSH currently keeps attached Agents owned for the Host process
 *      lifetime, so this usually completes on the next DSH start.
 *
 * The durable queue file lives beside the session store, so a deletion that
 * could not finish before shutdown is completed on the next start.
 *
 * The persistence snapshot's `location.path` is the authoritative source when
 * it is available. The on-disk fallback below is only for a backend snapshot
 * without a location (for example a still-unmaterialized Session):
 *
 *   <root>/--<normalized-cwd>--/<encoded-session-id>/session[.vN].jsonl[.zstd]
 *
 * Only directories whose own name is exactly the validated session id are
 * removed. Valid ids contain only unreserved path characters, so the current
 * persistence encoder leaves them unchanged.
 */
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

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

/** Flatten nested aggregate failures into one actionable status reason. */
function errorMessage(error) {
  if (error instanceof AggregateError) {
    const causes = error.errors.map(errorMessage).filter(Boolean)
    return causes.length > 0 ? `${error.message}: ${causes.join('; ')}` : error.message
  }
  return error instanceof Error ? error.message : String(error)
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
  let drainRequested = false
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

  /** Replace the durable queue. Failures propagate so a caller cannot claim a deletion was queued. */
  async function writeQueue(entries) {
    await writeFile(queuePath(), JSON.stringify(entries, null, 0), 'utf8')
  }

  /**
   * Serialize every queue read-modify-write. The sweep can run for seconds;
   * a deletion enqueued while it is working must never be overwritten by the
   * sweep's older snapshot.
   */
  let queueTail = Promise.resolve()
  function withQueueLock(operation) {
    const result = queueTail.then(operation, operation)
    queueTail = result.then(() => undefined, () => undefined)
    return result
  }

  /** Read one consistent snapshot for a caller outside a queue transaction. */
  function readQueueSnapshot() {
    return withQueueLock(readQueue)
  }

  /** True while an Agent for this Session is attached in this process. */
  function isAttached(sessionId) {
    const agents = ctx.get('agents')
    return Boolean(agents?.get?.(sessionId))
  }

  /**
   * Resolve the directories owned by this exact Session and whether persistence
   * still knows the Session. A persistence error is returned instead of being
   * mistaken for a missing Session.
   *
   * The snapshot location is the strongest source: it follows a configured
   * persistence root and any future change to the directory naming scheme.
   * The fallback scan uses exact names only, never a suffix match.
   * @param {string} sessionId validated Session id.
   * @returns {Promise<{dirs: string[], stored: boolean, lookupError: unknown}>}
   */
  async function findSessionDirs(sessionId) {
    const found = new Set()
    let snapshot
    let lookupError
    const persistence = ctx.get('sessionPersistence')
    if (persistence && typeof persistence.stat === 'function') {
      try {
        snapshot = await persistence.stat(sessionId)
      } catch (error) {
        lookupError = error
      }
    }

    const locationPath = snapshot && snapshot.location && snapshot.location.path
    if (typeof locationPath === 'string' && isAbsolute(locationPath)) {
      const dir = dirname(locationPath)
      // The file itself is owned by the id-named session directory. Never trust
      // a location that would make us remove a parent or an unrelated directory.
      if (basename(dir) === sessionId) found.add(resolve(dir))
    }

    // Keep the filesystem fallback for backends that report no location and
    // for orphaned session directories. Equality is deliberate: a valid partial
    // id must never select another Session whose directory merely ends with it.
    const root = sessionsRoot()
    try {
      for (const project of await readdir(root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue
        const projectDir = join(root, project.name)
        let entries
        try {
          entries = await readdir(projectDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name === sessionId) {
            found.add(resolve(projectDir, entry.name))
          }
        }
      }
    } catch {
      // A missing/unreadable fallback root is fine when the snapshot supplied
      // the authoritative location; the existence decision is handled above.
    }

    return { dirs: [...found], stored: snapshot !== undefined, lookupError, snapshot }
  }

  /**
   * A snapshot with no file location but a materialized record shape belongs
   * to a non-JSONL backend (for example SQLite). This plugin only owns JSONL
   * directories, so it must refuse rather than report a false deletion.
   * @param unknown snapshot value from the optional persistence service.
   * @returns whether the durable record is outside the JSONL directory model.
   */
  function isOpaqueStoredSnapshot(snapshot) {
    return Boolean(snapshot
      && snapshot.location === undefined
      && (snapshot.eventCount !== undefined || snapshot.sizeBytes !== undefined))
  }

  /**
   * Remove the Session's own directories.
   * @param {string} sessionId validated Session id.
   * @param {string[]} [knownDirs] dirs already resolved by findSessionDirs.
   * @returns {Promise<string[]>} the directories that were requested for removal.
   */
  async function purgeFiles(sessionId, knownDirs) {
    const dirs = knownDirs ?? (await findSessionDirs(sessionId)).dirs
    for (const dir of dirs) {
      if (basename(dir) !== sessionId) {
        throw new Error(`refusing to delete a directory not owned by ${sessionId}: ${dir}`)
      }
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
    const failures = []
    // Both calls are existence-free and idempotent by contract.
    const outcomes = await Promise.allSettled([
      registry.unpinSession(sessionId),
      registry.unarchiveSession(sessionId),
    ])
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') failures.push(outcome.reason)
    }
    for (const workspace of registry.list()) {
      if (!workspace.sessionIds.includes(sessionId)) continue
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `cannot remove all Workspace bookkeeping for ${sessionId}`)
    }
  }

  /**
   * Archive a Session durably and stop its active turn. Archiving is not an
   * Agent release: DSH keeps an attached Agent owned by its creating plugin
   * (usually for the lifetime of the Host process). A queued purge therefore
   * retries while attached and is completed on the next start.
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
    if (draining) {
      drainRequested = true
      return draining
    }
    draining = (async () => {
      let failed = false
      try {
        do {
          drainRequested = false
          const queue = await readQueueSnapshot()
          for (const entry of queue) {
            if (disposed) return
            const sessionId = entry.sessionId
            if (isAttached(sessionId)) {
              let archived = entry.archived === true
              if (!archived) {
                try {
                  archived = await archiveSession(sessionId)
                } catch (error) {
                  archived = false
                  log('cannot archive before deleting', sessionId, error)
                }
              }
              await updateQueueEntry(sessionId, current => ({
                ...current,
                archived,
                attempts: nextAttempts(current.attempts),
              }))
              continue
            }
            try {
              const found = await findSessionDirs(sessionId)
              if (found.dirs.length === 0 && found.lookupError) throw found.lookupError
              if (found.dirs.length === 0 && found.stored) {
                if (isOpaqueStoredSnapshot(found.snapshot)) {
                  throw new Error('the session is stored by a non-JSONL backend and cannot be purged as a JSONL directory')
                }
                // A JSONL Session created but never materialized has nothing to
                // unlink yet. Keep the promise durable until its handle closes
                // or the next process no longer knows the pending Session.
                await updateQueueEntry(sessionId, current => ({
                  ...current,
                  attempts: nextAttempts(current.attempts),
                }))
                continue
              }
              const dirs = await purgeFiles(sessionId, found.dirs)
              await cleanupRegistry(sessionId)
              await removeQueueEntry(sessionId)
              log('purged', sessionId, dirs.length)
            } catch (error) {
              log('purge still blocked', sessionId, error)
              await updateQueueEntry(sessionId, current => ({
                ...current,
                attempts: nextAttempts(current.attempts),
              }))
            }
          }
          const remaining = await readQueueSnapshot()
          if (remaining.length > 0) {
            // Never park a promised deletion: an attached Session's Agent can
            // stay registered for the whole Host lifetime. Retry at the capped
            // interval while this process lives; the next start picks it up.
            const highest = Math.max(...remaining.map(item => Number(item.attempts) || 1))
            scheduleDrain(Math.min(MAX_DELAY_MS, 1000 * 2 ** Math.min(highest, 5)))
          }
        } while (drainRequested && !disposed)
      } catch (error) {
        failed = true
        log('deletion sweep failed', error)
      } finally {
        draining = null
        if (drainRequested && !disposed) {
          drainRequested = false
          void drain()
        } else if (failed && !disposed) {
          scheduleDrain(1000)
        }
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

  /** Update one queue entry against the latest durable snapshot. */
  async function updateQueueEntry(sessionId, update) {
    await withQueueLock(async () => {
      const queue = await readQueue()
      let changed = false
      const next = queue.map(entry => {
        if (entry.sessionId !== sessionId) return entry
        changed = true
        return update(entry)
      })
      if (changed) await writeQueue(next)
    })
  }

  /** Remove one id from the latest durable queue snapshot. */
  async function removeQueueEntry(sessionId) {
    await withQueueLock(async () => {
      const queue = await readQueue()
      const rest = queue.filter(entry => entry.sessionId !== sessionId)
      if (rest.length !== queue.length) await writeQueue(rest)
    })
  }

  /** Add one id to the durable queue (prepending it, de-duplicated). */
  async function enqueue(sessionId) {
    await withQueueLock(async () => {
      const queue = await readQueue()
      const rest = queue.filter(entry => entry.sessionId !== sessionId)
      rest.unshift({ sessionId, attempts: 0, archived: false, requestedAt: Date.now() })
      await writeQueue(rest)
    })
  }

  /**
   * The one deletion operation behind the row action, the command, and the tool.
   * @param {string} rawSessionId Session id from any caller.
   * @param {{ dryRun?: boolean }} [options] `dryRun` reports without touching disk.
   * @returns {Promise<{status: string, sessionId: string, dirs?: string[], reason?: string}>}
   *   `deleted`, `queued` (durably scheduled, purged later), `unsupported`,
   *   `not-found`, `invalid`, `dry-run`, or `error`.
   */
  async function deleteSession(rawSessionId, options = {}) {
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
    if (!SESSION_ID.test(sessionId)) {
      return { status: 'invalid', sessionId, reason: 'not a session id' }
    }
    try {
      const { dirs, stored: persisted, lookupError, snapshot } = await findSessionDirs(sessionId)
      const attached = isAttached(sessionId)
      if (options.dryRun) {
        if (lookupError && dirs.length === 0) {
          return {
            status: 'error',
            sessionId,
            reason: errorMessage(lookupError),
          }
        }
        return {
          status: 'dry-run',
          sessionId,
          dirs,
          attached,
          stored: persisted || dirs.length > 0,
        }
      }
      if (dirs.length === 0 && persisted && isOpaqueStoredSnapshot(snapshot)) {
        return {
          status: 'unsupported',
          sessionId,
          reason: 'this plugin can only delete JSONL session directories; a non-JSONL persistence backend is active',
        }
      }
      if (lookupError && dirs.length === 0) {
        return {
          status: 'error',
          sessionId,
          reason: errorMessage(lookupError),
        }
      }
      // A live Agent can precede its first disk write: persistence materializes
      // Sessions lazily. An attached Agent is also owned for the Host lifetime
      // by DSH, so this is a durable queue entry, not a completed deletion.
      if (attached) {
        await enqueue(sessionId)
        scheduleDrain(150)
        return { status: 'queued', sessionId, dirs }
      }
      if (dirs.length === 0) {
        if (!persisted) return { status: 'not-found', sessionId }
        // Persistence still knows only a pending, unmaterialized JSONL Session.
        // Nothing can be unlinked yet; keep the request durable instead of
        // reporting a deletion that has not happened. The next Host start no
        // longer has this pending entry and can finalize the queue entry.
        await enqueue(sessionId)
        scheduleDrain(150)
        return { status: 'queued', sessionId, dirs: [] }
      }
      try {
        const purged = await purgeFiles(sessionId, dirs)
        await cleanupRegistry(sessionId)
        await removeQueueEntry(sessionId)
        return { status: 'deleted', sessionId, dirs: purged }
      } catch (error) {
        try {
          await enqueue(sessionId)
          scheduleDrain(1000)
          return {
            status: 'queued',
            sessionId,
            dirs,
            reason: errorMessage(error),
          }
        } catch (queueError) {
          return {
            status: 'error',
            sessionId,
            reason: `${errorMessage(error)}; cannot persist the deletion queue: ${errorMessage(queueError)}`,
          }
        }
      }
    } catch (error) {
      return {
        status: 'error',
        sessionId,
        reason: errorMessage(error),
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
  // Human command: /delete-session <session-id>
  // ---------------------------------------------------------------------------
  ctx.effect(() =>
    ctx.commands.register({
      name: 'delete-session',
      description: '永久删除指定 ID 的会话日志及工作区记录',
      input: { hint: '要永久删除的会话 ID（必填）' },
      handler: async invocation => {
        // `rawInput` is the argument text after the command name.
        const raw = String(invocation.rawInput ?? '').trim()
        const argument = raw.replace(/^\/?delete-session\b/i, '').trim().split(/\s+/)[0] ?? ''
        if (!argument) {
          return {
            kind: 'error',
            text: '请提供要删除的会话 ID；当前会话请在侧边栏菜单中确认删除。',
          }
        }
        const result = await deleteSession(argument)
        const text = describe(result)
        const failed = result.status === 'error' || result.status === 'invalid' || result.status === 'unsupported'
        return { kind: failed ? 'error' : 'success', text }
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
        'Permanently delete one stored JSONL conversation: removes its session log directory and its pin/archive/Workspace bookkeeping. Separately stored attachments and derived caches are not removed. This cannot be undone, so use it only when the user explicitly asks to delete that exact session. A Session whose Agent is still attached is archived to stop its work and the deletion is durably queued. DSH normally keeps an attached Agent alive for the Host process lifetime, so queued work may only finish after a DSH restart; inspect the returned status and never describe "queued" as already deleted.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            description: 'Exact session id to delete, e.g. session-1f2e3d4c-....',
          },
          dryRun: {
            type: 'boolean',
            description: 'Report the directories and Session state without deleting anything.',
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
            stored: { type: 'boolean' },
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
        return `会话 ${result.sessionId} 的删除已持久排队：将先停止并归档；若 Agent 未释放，将在下次启动 DSH 后清理会话日志`
      case 'not-found':
        return `没有找到会话 ${result.sessionId}`
      case 'invalid':
        return `无效的会话 ID：${result.sessionId || '(empty)'}`
      case 'unsupported':
        return `无法删除会话 ${result.sessionId}：当前持久化后端不是 JSONL 会话目录，本插件不能安全删除该存储`
      default:
        return `删除会话失败：${result.reason ?? 'unknown error'}`
    }
  }
}
