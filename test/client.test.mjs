import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const clientUrl = new URL('../client.js', import.meta.url).href
let definition
const savedWindow = globalThis.window
try {
  globalThis.window = {
    __ModuleLoader__: {
      load(value) { definition = value },
    },
  }
  await import(`${clientUrl}?test=${Date.now()}`)
} finally {
  if (savedWindow === undefined) delete globalThis.window
  else globalThis.window = savedWindow
}

function fakeReact() {
  const cleanups = []
  return {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children } }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    useLayoutEffect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    useRef(initial) {
      return { current: initial }
    },
    cleanups,
  }
}

function stringsIn(value) {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  return Object.values(value).flatMap(stringsIn)
}

function fakeReactDom() {
  const portals = []
  return {
    portals,
    createPortal(node, container) {
      portals.push({ node, container })
      return node
    },
  }
}

function clientHarness(locale, replyText = 'ok') {
  const React = fakeReact()
  const ReactDOM = fakeReactDom()
  const registrations = []
  const calls = []
  const ctx = {
    get(name) {
      if (name === 'locale') return { getLocale: () => locale }
      return undefined
    },
    remote: {
      commands: {
        async execute(...args) {
          calls.push(args)
          return { ok: true, value: { commandId: 'probe', result: { kind: 'success', text: replyText } } }
        },
      },
    },
    slots: {
      inject(_key, callback) { callback() },
      register(meta, component) {
        registrations.push({ meta, component })
        return () => {}
      },
    },
  }
  const plugin = definition.factory(name => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error(`unexpected client module: ${name}`)
  })
  plugin.apply(ctx)
  return { plugin, React, ReactDOM, registrations, calls }
}

test('client registers the menu row and overlay with the current hooks', () => {
  const harness = clientHarness({ active: 'zh', locales: [], revision: 1 })
  assert.deepEqual(harness.plugin.inject, ['slots', 'remote', 'remote.commands'])
  assert.deepEqual(
    harness.registrations.map(({ meta }) => [meta.name, meta.id]),
    [
      ['sidebar.workspaces.session.menu.item', 'delete-session'],
      ['shell.overlay', 'session-deleter.confirm'],
    ],
  )
  const menuProps = {
    sessionId: 'session-test-menu',
    displayTitle: '测试会话',
    useMenuOpenState: () => [true, () => {}],
  }
  const zh = stringsIn(harness.registrations[0].component(menuProps))
  assert.ok(zh.includes('删除会话'))
  harness.registrations[0].component(menuProps)
  harness.React.cleanups.splice(0).forEach(cleanup => cleanup())
})

test('menu and confirmation copy follow locale.active in both languages', () => {
  const locale = { active: 'en', locales: [], revision: 1 }
  const harness = clientHarness(locale)
  const menu = harness.registrations[0].component
  const menuProps = {
    sessionId: 'session-test-locale',
    displayTitle: 'Test chat',
    useMenuOpenState: () => [true, () => {}],
  }
  const en = stringsIn(menu(menuProps))
  assert.ok(en.includes('Delete chat'))
  assert.ok(!en.includes('删除会话'))

  locale.active = 'zh'
  const zh = stringsIn(menu(menuProps))
  assert.ok(zh.includes('删除会话'))

  locale.active = 'ja'
  const ja = stringsIn(menu(menuProps))
  assert.ok(ja.includes('Delete chat'))
  harness.React.cleanups.splice(0).forEach(cleanup => cleanup())
})

test('Enter is not a global destructive shortcut while the dialog is open', async () => {
  const locale = { active: 'en', locales: [], revision: 1 }
  const harness = clientHarness(locale)
  const [menuRegistration, dialogRegistration] = harness.registrations
  const listeners = new Map()
  const oldDocument = globalThis.document
  globalThis.document = {
    body: {},
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type)
    },
  }
  try {
    const menuTree = menuRegistration.component({
      sessionId: 'session-test-enter',
      displayTitle: 'Test chat',
      useMenuOpenState: () => [true, () => {}],
    })
    const menuButton = stringsIn(menuTree)
    assert.ok(menuButton.includes('Delete chat'))
    const findOpenButton = node => {
      if (!node || typeof node !== 'object') return undefined
      if (node.type === 'button' && node.props?.role === 'menuitem') return node
      for (const child of Object.values(node)) {
        const found = Array.isArray(child)
          ? child.map(findOpenButton).find(Boolean)
          : findOpenButton(child)
        if (found) return found
      }
      return undefined
    }
    findOpenButton(menuTree).props.onClick()

    const dialogTree = dialogRegistration.component()
    assert.ok(stringsIn(dialogTree).some(text => text.includes('Separately stored attachments and derived caches are not removed')))
    const onKeyDown = listeners.get('keydown')
    assert.equal(typeof onKeyDown, 'function')
    let prevented = false
    onKeyDown({ key: 'Enter', preventDefault() { prevented = true } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(prevented, false)
    assert.deepEqual(harness.calls, [])
  } finally {
    for (const cleanup of harness.React.cleanups.splice(0).reverse()) cleanup()
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
  }
})

test('a queued Host result is shown verbatim and the dialog remains open', async () => {
  const queuedText = '会话 session-test-queued 的删除已持久排队：若 Agent 未释放，将在下次启动 DSH 后清理会话日志'
  const locale = { active: 'en', locales: [], revision: 1 }
  const harness = clientHarness(locale, queuedText)
  const [menuRegistration, dialogRegistration] = harness.registrations
  const listeners = new Map()
  const oldDocument = globalThis.document
  globalThis.document = {
    body: {},
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type)
    },
  }
  try {
    const menuTree = menuRegistration.component({
      sessionId: 'session-test-queued',
      displayTitle: 'Queued chat',
      useMenuOpenState: () => [true, () => {}],
    })
    const findButtons = node => {
      if (!node || typeof node !== 'object') return []
      const own = node.type === 'button' ? [node] : []
      return own.concat(Object.values(node).flatMap(child =>
        Array.isArray(child) ? child.flatMap(findButtons) : findButtons(child)))
    }
    const open = findButtons(menuTree).find(button => button.props?.role === 'menuitem')
    open.props.onClick()

    const before = findButtons(dialogRegistration.component())
    const confirm = before.find(button => button.props
      && typeof button.props.className === 'string'
      && button.props.className.includes('dsh-sd-danger'))
    assert.ok(confirm)
    const classNames = before.map(button => button.props && button.props.className).filter(Boolean)
    assert.ok(classNames.some(name => name.includes('dsh-sd-button-outline')))
    assert.ok(before.some(button => button.props && button.props['data-modal-autofocus'] === ''))
    assert.equal(harness.ReactDOM.portals.at(-1).container, globalThis.document.body)
    confirm.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 5))

    const texts = stringsIn(dialogRegistration.component())
    assert.ok(texts.includes(queuedText))
    assert.ok(texts.includes('Done'))
    assert.ok(texts.includes('Close'))
    assert.ok(!texts.includes('Deleted'))
    assert.equal(harness.calls.length, 1)
    assert.deepEqual(harness.calls[0], ['session-test-queued', '/delete-session session-test-queued', []])
  } finally {
    for (const cleanup of harness.React.cleanups.splice(0).reverse()) cleanup()
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
  }
})

test('the sidebar command runs from the already-viewed Session instead of waking the target', async () => {
  const locale = { active: 'en', locales: [], revision: 1 }
  const harness = clientHarness(locale, 'ok')
  const [menuRegistration, dialogRegistration] = harness.registrations
  const oldDocument = globalThis.document
  globalThis.document = {
    body: {},
    addEventListener() {},
    removeEventListener() {},
  }
  try {
    const menuTree = menuRegistration.component({
      sessionId: 'session-test-target',
      displayTitle: 'Other chat',
      useMenuOpenState: () => [true, () => {}],
      useSessions: selector => selector({
        ids: ['session-test-viewed'],
        byId: {
          'session-test-viewed': {
            id: 'session-test-viewed',
            origin: undefined,
            retainedBy: { mainView: 1 },
          },
        },
      }),
    })
    const collect = node => {
      if (!node || typeof node !== 'object') return []
      return [node, ...Object.values(node).flatMap(value =>
        Array.isArray(value)
          ? value.flatMap(collect)
          : value && typeof value === 'object' ? collect(value) : [])]
    }
    const open = collect(menuTree).find(node => node.type === 'button' && node.props?.role === 'menuitem')
    open.props.onClick()

    const dialogTree = dialogRegistration.component()
    const buttons = collect(dialogTree).filter(node => node.type === 'button')
    const confirm = buttons.find(button => button.props
      && typeof button.props.className === 'string'
      && button.props.className.includes('dsh-sd-danger'))
    assert.ok(confirm)
    confirm.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(harness.calls, [
      ['session-test-viewed', '/delete-session session-test-target', []],
    ])
  } finally {
    for (const cleanup of harness.React.cleanups.splice(0).reverse()) cleanup()
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
  }
})

test('modal follows the installed DSH Modal geometry, mask, elevation and action tokens', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  for (const rule of [
    'width: min(380px, 100%)',
    'background: var(--dsw-alias-bg-layer-2)',
    'box-shadow: var(--dsw-elevation-prominent)',
    'border-radius: var(--dsw-radius-panel)',
    'backdrop-filter: var(--dsw-mask-blur)',
    'background: var(--dsw-alias-bg-mask-1)',
    'height: 36px',
    'var(--dsh-button-outline-color, var(--dsw-alias-border-l3))',
    'color: var(--dsw-alias-state-error-primary)',
    '@media (prefers-reduced-motion: reduce)',
  ]) assert.ok(source.includes(rule), `missing official-style rule: ${rule}`)
})
