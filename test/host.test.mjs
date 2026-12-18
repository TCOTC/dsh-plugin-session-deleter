import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, inject } from '../index.js'

const exists = path => access(path).then(() => true, () => false)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, message, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(message)
    await sleep(100)
  }
}

async function createHost(t, options = {}) {
  const oldHome = process.env.DSH_HOME
  const oldRoot = process.env.DSH_SESSIONS_ROOT
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-deleter-test-'))
  const sessions = join(home, 'sessions')
  const project = join(sessions, '--proj--')
  await mkdir(project, { recursive: true })
  process.env.DSH_HOME = home
  delete process.env.DSH_SESSIONS_ROOT

  const agents = options.agents ?? new Map()
  const snapshots = new Map()
  const state = {
    sessions: new Set(options.initialSessions ?? []),
    archived: new Set(),
    pinned: new Set(),
  }
  const calls = { archive: [], unpin: [], unarchive: [], detach: [] }
  const workspace = {
    get sessionIds() { return [...state.sessions] },
    async detachSession(id) {
      calls.detach.push(id)
      state.sessions.delete(id)
    },
  }
  const workspaceRegistry = {
    list() { return [workspace] },
    async archiveSession(id, archiveOptions) {
      calls.archive.push({ id, options: archiveOptions })
      if (host.archiveHold) await host.archiveHold
      state.archived.add(id)
      state.pinned.delete(id)
    },
    async unarchiveSession(id) {
      calls.unarchive.push(id)
      state.archived.delete(id)
    },
    async unpinSession(id) {
      if (host.failUnpin) throw new Error('unpin failed')
      calls.unpin.push(id)
      state.pinned.delete(id)
    },
  }
  const sessionPersistence = {
    async stat(id) {
      if (options.statError) throw options.statError
      const snapshot = snapshots.get(id)
      if (snapshot instanceof Error) throw snapshot
      return snapshot
    },
  }

  let tool
  let command
  const disposers = []
  const ctx = {
    tools: {
      register(definition) {
        tool = definition
        return () => {}
      },
    },
    commands: {
      register(definition) {
        command = definition
        return () => {}
      },
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    get(name) {
      if (name === 'agents') return { get: id => agents.get(id) }
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'sessionPersistence') return sessionPersistence
      return undefined
    },
  }
  apply(ctx)

  const host = {
    home, sessions, project, agents, snapshots, state, calls, tool, command, failUnpin: false, archiveHold: null,
    dir: id => join(project, id),
    async addSession(id, { dir = join(project, id), snapshot = true } = {}) {
      await mkdir(dir, { recursive: true })
      const log = join(dir, 'session.v4.jsonl.zstd')
      await writeFile(log, `probe:${id}`)
      if (snapshot) {
        snapshots.set(id, { header: { id }, location: { kind: 'jsonl', path: log } })
      }
      state.sessions.add(id)
      return dir
    },
    dispose() {
      for (const dispose of disposers) dispose()
    },
  }
  t.after(async () => {
    host.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldRoot === undefined) delete process.env.DSH_SESSIONS_ROOT
    else process.env.DSH_SESSIONS_ROOT = oldRoot
    await rm(home, { recursive: true, force: true })
  })
  return host
}

test('manifest targets the running DSH release', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.4')
  assert.equal(manifest.scripts.test, 'node --test --test-concurrency=1')
})

test('host exposes the expected command descriptor and tool', async t => {
  const host = await createHost(t)
  assert.deepEqual(inject, ['tools', 'commands'])
  assert.equal(typeof host.command.input?.hint, 'string')
  assert.ok(host.command.input.hint.length > 0)
  assert.equal(host.tool.name, 'session_delete')
  assert.equal(host.tool.output.schema.properties.stored.type, 'boolean')
  assert.match(host.tool.description, /attachments and derived caches are not removed/i)
})

test('the slash command requires an explicit id and cannot delete the current chat bare', async t => {
  const host = await createHost(t)
  const current = 'session-probe-current'
  const target = 'session-probe-target'
  await host.addSession(current)
  await host.addSession(target)

  const bare = await host.command.handler({ rawInput: '', agent: { id: current } })
  assert.equal(bare.kind, 'error')
  assert.match(bare.text, /会话 ID/)
  assert.equal(await exists(host.dir(current)), true)
  assert.deepEqual(host.calls.archive, [])

  const argued = await host.command.handler({ rawInput: ` ${target}`, agent: { id: current } })
  assert.equal(argued.kind, 'success')
  assert.equal(await exists(host.dir(target)), false)
  assert.equal(await exists(host.dir(current)), true)
})

test('an unattached materialized session is reported first and then deleted exactly', async t => {
  const host = await createHost(t)
  const id = 'session-probe-unattached'
  const dir = await host.addSession(id)

  const dry = await host.tool.execute({ sessionId: id, dryRun: true })
  assert.equal(dry.status, 'dry-run')
  assert.equal(dry.attached, false)
  assert.equal(dry.stored, true)
  assert.deepEqual(dry.dirs, [dir])
  assert.equal(await exists(dir), true)

  const result = await host.tool.execute({ sessionId: id })
  assert.equal(result.status, 'deleted')
  assert.deepEqual(result.dirs, [dir])
  assert.equal(await exists(dir), false)
  assert.equal(host.state.sessions.has(id), false)
  assert.deepEqual(host.calls.archive, [])
  assert.deepEqual(host.calls.detach, [id])
})

test('an attached session is queued, archived, and purged after release', async t => {
  const host = await createHost(t)
  const id = 'session-probe-attached'
  const dir = await host.addSession(id)
  const agent = { id }
  host.agents.set(id, agent)

  const first = await host.tool.execute({ sessionId: id })
  assert.equal(first.status, 'queued')
  assert.equal(await exists(dir), true)

  await waitFor(() => host.calls.archive.length === 1, 'attached session was never archived')
  assert.deepEqual(host.calls.archive[0], { id, options: { stopActivity: true } })
  const queued = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  const entry = queued.find(item => item.sessionId === id)
  assert.ok(entry)
  assert.equal(entry.archived, true)
  assert.ok(entry.attempts >= 1)
  assert.equal(await exists(dir), true)

  host.agents.delete(id)
  await waitFor(async () => !(await exists(dir)), 'queued session was not purged after Agent release')
  assert.equal(host.state.sessions.has(id), false)
  assert.equal(host.state.archived.has(id), false)
  const remaining = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  assert.equal(remaining.some(item => item.sessionId === id), false)
})

test('an attached unmaterialized session stays queued until a later start can finalize it', async t => {
  const host = await createHost(t)
  const id = 'session-probe-lazy'
  host.agents.set(id, { id })
  host.snapshots.set(id, { header: { id } })
  host.state.sessions.add(id)

  const result = await host.tool.execute({ sessionId: id })
  assert.equal(result.status, 'queued')
  assert.deepEqual(result.dirs, [])
  assert.deepEqual(host.calls.archive, [])
  await waitFor(() => host.calls.archive.length === 1, 'lazy attached session was never archived')
  assert.deepEqual(host.calls.archive[0], { id, options: { stopActivity: true } })
  const queued = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  assert.equal(queued.some(item => item.sessionId === id), true)

  host.agents.delete(id)
  await sleep(350)
  const stillQueued = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  assert.equal(stillQueued.some(item => item.sessionId === id), true)
  // A later Host process no longer has the in-memory pending persistence entry.
  host.snapshots.delete(id)
  await waitFor(async () => {
    const text = await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8')
    return !JSON.parse(text).some(item => item.sessionId === id)
  }, 'unmaterialized queued deletion was not finalized after the pending entry disappeared')
  assert.equal(host.state.sessions.has(id), false)
})

test('two attached deletions enqueued together are both preserved', async t => {
  const host = await createHost(t)
  const a = 'session-probe-queue-a'
  const b = 'session-probe-queue-b'
  const dirA = await host.addSession(a)
  const dirB = await host.addSession(b)
  host.agents.set(a, { id: a })
  host.agents.set(b, { id: b })

  const results = await Promise.all([
    host.tool.execute({ sessionId: a }),
    host.tool.execute({ sessionId: b }),
  ])
  assert.deepEqual(results.map(result => result.status), ['queued', 'queued'])
  const queue = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  assert.deepEqual(new Set(queue.map(item => item.sessionId)), new Set([a, b]))

  host.agents.delete(a)
  host.agents.delete(b)
  await waitFor(async () => !(await exists(dirA)) && !(await exists(dirB)), 'queued concurrent deletions were lost')
  const remaining = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  assert.deepEqual(remaining, [])
})

test('a deletion enqueued while the sweep is awaiting an archive is not lost', async t => {
  const host = await createHost(t)
  const a = 'session-probe-drain-a'
  const b = 'session-probe-drain-b'
  const dirA = await host.addSession(a)
  const dirB = await host.addSession(b)
  host.agents.set(a, { id: a })
  host.agents.set(b, { id: b })
  let releaseArchive
  host.archiveHold = new Promise(resolve => { releaseArchive = resolve })

  assert.equal((await host.tool.execute({ sessionId: a })).status, 'queued')
  await waitFor(() => host.calls.archive.length === 1, 'first sweep did not start')
  assert.equal((await host.tool.execute({ sessionId: b })).status, 'queued')
  releaseArchive()

  await waitFor(async () => {
    const queue = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
    return queue.some(item => item.sessionId === a) && queue.some(item => item.sessionId === b)
  }, 'entry added during the sweep was overwritten')
  host.agents.delete(a)
  host.agents.delete(b)
  await waitFor(async () => !(await exists(dirA)) && !(await exists(dirB)), 'sweep did not later purge both entries')
  assert.deepEqual(JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8')), [])
})

test('suffix-related directory names are not removed by a partial id', async t => {
  const host = await createHost(t)
  const id = 'abcd-1234'
  const intended = await host.addSession(id, { snapshot: false })
  const siblingA = await host.addSession('session-abcd-1234', { snapshot: false })
  const siblingB = await host.addSession('session-other-abcd-1234', { snapshot: false })

  const result = await host.tool.execute({ sessionId: id })
  assert.equal(result.status, 'deleted')
  assert.deepEqual(result.dirs, [intended])
  assert.equal(await exists(intended), false)
  assert.equal(await exists(siblingA), true)
  assert.equal(await exists(siblingB), true)
})

test('the persistence snapshot location takes precedence over the legacy environment root', async t => {
  const host = await createHost(t)
  const id = 'session-probe-relocated'
  const externalRoot = join(host.home, 'custom-store')
  const dir = await host.addSession(id, { dir: join(externalRoot, '--custom--', id), snapshot: false })
  host.snapshots.set(id, { header: { id }, location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zstd') } })
  assert.equal(await exists(join(host.sessions, '--proj--', id)), false)

  const result = await host.tool.execute({ sessionId: id })
  assert.equal(result.status, 'deleted')
  assert.deepEqual(result.dirs, [dir])
  assert.equal(await exists(dir), false)
})

test('persistence errors are surfaced instead of being mistaken for not-found', async t => {
  const host = await createHost(t, { statError: new Error('storage unavailable') })
  const result = await host.tool.execute({ sessionId: 'session-probe-storage-error' })
  assert.equal(result.status, 'error')
  assert.match(result.reason, /storage unavailable/)
})

test('a non-JSONL persistence snapshot is refused instead of reported as deleted', async t => {
  const host = await createHost(t)
  const id = 'session-probe-sqlite-like'
  host.snapshots.set(id, {
    header: { id },
    formatStatus: 'current',
    eventCount: 12,
    revision: 'probe',
  })
  host.state.sessions.add(id)
  const result = await host.tool.execute({ sessionId: id })
  assert.equal(result.status, 'unsupported')
  assert.match(result.reason, /non-JSONL/)
  assert.equal(host.state.sessions.has(id), true)
  assert.deepEqual(host.calls.archive, [])
  assert.deepEqual(host.calls.detach, [])
})

test('workspace cleanup failures are surfaced and retried from the durable queue', async t => {
  const host = await createHost(t)
  const id = 'session-probe-cleanup-error'
  const dir = await host.addSession(id)
  host.failUnpin = true
  const first = await host.tool.execute({ sessionId: id })
  assert.equal(first.status, 'queued')
  assert.match(first.reason, /unpin failed/)
  assert.equal(await exists(dir), false)
  const queued = JSON.parse(await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8'))
  assert.equal(queued.some(item => item.sessionId === id), true)

  host.failUnpin = false
  await waitFor(async () => {
    const text = await readFile(join(host.home, 'session-deleter-queue.json'), 'utf8')
    return !JSON.parse(text).some(item => item.sessionId === id)
  }, 'cleanup retry did not finish')
  assert.deepEqual(host.calls.unpin, [id])
})

test('queue write failures return an error rather than a false queued status', async t => {
  const host = await createHost(t)
  const id = 'session-probe-queue-error'
  const dir = await host.addSession(id)
  host.agents.set(id, { id })
  await mkdir(join(host.home, 'session-deleter-queue.json'))
  const result = await host.tool.execute({ sessionId: id })
  assert.equal(result.status, 'error')
  assert.match(result.reason, /EISDIR|EPERM|EACCES|directory/i)
  assert.equal(await exists(dir), true)
  assert.equal(host.state.sessions.has(id), true)
})

test('missing and malformed ids do not touch files', async t => {
  const host = await createHost(t)
  const invalid = await host.tool.execute({ sessionId: '../outside' })
  assert.equal(invalid.status, 'invalid')
  const missing = await host.tool.execute({ sessionId: 'session-probe-missing' })
  assert.equal(missing.status, 'not-found')
})
