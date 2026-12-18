/**
 * dsh-plugin-session-deleter — browser half.
 *
 * Adds one row to a Session's "..." menu in the sidebar and one frame-wide
 * confirmation dialog. Confirming runs the Host operation through the command
 * remote the composer itself uses — `ctx.remote.commands.execute(sessionId,
 * line, attachments)` on the root client context — so the UI and the agent
 * tool call the same Host code path.
 *
 * The dialog is a `shell.overlay` entry rather than markup inside the menu: a
 * dangling menu popover must not clip or outlive the confirmation, and the
 * overlay layer is the host's own seat for confirmations (`workspace.session-archive`).
 * A module-level store carries the open request between the two slots.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-session-deleter',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

    /** Client Context handed to `apply`, read lazily by the components. */
    let runtime = null

    /** Visible copy, keyed by the page locale. */
    const TEXT = {
      zh: {
        menu: '删除会话',
        title: '删除此会话？',
        body: title => `「${title}」的会话日志及工作区记录会被永久删除，无法恢复。单独保存的附件和派生缓存不会删除。`,
        hint: '正在使用中的会话会先停止并归档；若 Agent 未释放，删除将在下次启动 DSH 后完成。',
        cancel: '取消',
        confirm: '删除',
        busy: '正在删除…',
        done: '已完成',
        close: '关闭',
        fallbackTitle: '（未命名会话）',
      },
      en: {
        menu: 'Delete chat',
        title: 'Delete this chat?',
        body: title => `The session log and workspace entries for “${title}” will be permanently deleted. This cannot be undone. Separately stored attachments and derived caches are not removed.`,
        hint: 'A chat in use is stopped and archived first. If its Agent stays attached, deletion finishes after the next DSH start.',
        cancel: 'Cancel',
        confirm: 'Delete',
        busy: 'Deleting…',
        done: 'Done',
        close: 'Close',
        fallbackTitle: '(untitled chat)',
      },
    }

    /** Read the page locale through the Client locale service. */
    function localeId() {
      try {
        const locale = runtime && runtime.get ? runtime.get('locale') : undefined
        const snapshot = locale && typeof locale.getLocale === 'function' ? locale.getLocale() : undefined
        if (typeof snapshot === 'string') return snapshot
        if (snapshot && typeof snapshot === 'object') {
          return String(snapshot.active || snapshot.id || snapshot.locale || snapshot.language || snapshot.tag || '')
        }
      } catch {
        // A locale that cannot be read only costs the dictionary choice.
      }
      return ''
    }

    /** Copy for the current locale; unsupported languages use DSH's English fallback. */
    function texts() {
      return /^zh/i.test(localeId()) ? TEXT.zh : TEXT.en
    }

    // -------------------------------------------------------------------------
    // Confirmation store shared by the menu row and the overlay dialog.
    // -------------------------------------------------------------------------
    /** Current confirmation request, or null while nothing is open. */
    let dialog = null
    /** Subscribers re-render on every change. */
    const listeners = new Set()

    /** Publish the next confirmation request. */
    function setDialog(next) {
      dialog = next
      for (const listener of Array.from(listeners)) {
        try {
          listener()
        } catch {
          // One broken subscriber must not block the others.
        }
      }
    }

    /** Subscribe the calling component to the store. */
    function useDialog() {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const listener = () => bump(count => count + 1)
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }, [])
      return dialog
    }

    /** Open the dialog for one Session row. */
    function openDialog(request) {
      setDialog({ ...request, busy: false, done: false, error: '', result: '' })
    }

    /**
     * Read the menu's open-state pair the sidebar hands to its entries. The
     * shape is not published, so every known pair spelling is accepted and an
     * unknown one only leaves the menu open behind the dialog.
     */
    function menuStateOf(props) {
      try {
        const read = props && props.useMenuOpenState
        if (typeof read !== 'function') return null
        return read() || null
      } catch {
        return null
      }
    }

    /**
     * The Session shown by the main view, or empty when the page exposes no
     * selector. Running a sidebar deletion from this already-live Session
     * avoids waking a cold target merely to run the delete command on it.
     */
    function useViewedSessionId(props) {
      try {
        const useSessions = props && props.useSessions
        if (typeof useSessions !== 'function') return ''
        const list = useSessions(state => state)
        const rows = list && list.byId ? Object.values(list.byId) : []
        let row = rows.find(entry => entry && entry.retainedBy && (entry.retainedBy.mainView ?? 0) > 0)
        const seen = new Set()
        while (row && (row.origin === 'subagent' || row.origin === 'side')
          && row.parentId !== undefined && !seen.has(row.id)) {
          seen.add(row.id)
          row = list.byId[row.parentId]
        }
        return row && typeof row.id === 'string' ? row.id : ''
      } catch {
        return ''
      }
    }

    /** Dismiss the "..." popover that owns this row. */
    function dismissMenu(menuState) {
      if (!menuState) return
      try {
        if (typeof menuState.close === 'function') menuState.close()
        else if (typeof menuState.setOpen === 'function') menuState.setOpen(false)
        else if (typeof menuState.dismiss === 'function') menuState.dismiss()
        else if (Array.isArray(menuState) && typeof menuState[1] === 'function') menuState[1](false)
      } catch {
        // A menu that cannot be closed is cosmetic; the dialog still works.
      }
    }

    /** Close the dialog when no deletion is in flight, then forget the request. */
    function closeDialog() {
      if (dialog && dialog.busy) return
      setDialog(null)
    }

    /** Human-readable message for any thrown value. */
    function messageOf(error) {
      if (error instanceof Error && error.message) return error.message
      if (typeof error === 'string') return error
      try {
        return JSON.stringify(error)
      } catch {
        return 'unknown error'
      }
    }

    /**
     * Read one command execution's outcome.
     *
     * `ctx.remote.commands.execute` resolves to a remote result: `ok: false`
     * for a refused call, `value: undefined` when the line matched no command,
     * and otherwise a settled `CommandExecution` whose `result.kind` carries
     * the handler's own success/error verdict.
     * @param {{ ok?: boolean, error?: { code?: string, message?: string }, value?: { result?: { kind?: string, text?: string } } }} result
     * @returns the handler's command result.
     */
    function interpretCommand(result) {
      if (result && result.ok === false) {
        const failure = result.error
        throw new Error((failure && (failure.message || failure.code)) || 'the command call was rejected')
      }
      if (!result || result.value === undefined || result.value === null) {
        throw new Error('the delete command is not registered for this session')
      }
      const outcome = result.value.result
      if (outcome && outcome.kind === 'error') {
        throw new Error(outcome.text || 'the delete command failed')
      }
      return outcome || {}
    }

    /**
     * The command remote of one client context, read the optional way.
     *
     * `ctx.remote` is a fiber-guarded service property: reading it from a fiber
     * that did not declare it in `inject` throws `cannot get property "remote"
     * without inject`, while `ctx.get('remote')` is the sanctioned optional
     * accessor. A session-scoped AgentContext exposes it as a plain property
     * instead, so both spellings are tried and a page with neither costs the
     * feature rather than the plugin.
     * @param {object | undefined} context client or agent-scoped context.
     * @returns the remote namespace, or undefined when this page has none.
     */
    function optionalRemote(context) {
      if (!context) return undefined
      try {
        const direct = context.remote
        if (direct && direct.commands) return direct
      } catch {
        // Fiber-guarded property: fall through to the optional accessor.
      }
      try {
        const viaGet = typeof context.get === 'function' ? context.get('remote') : undefined
        if (viaGet && viaGet.commands) return viaGet
      } catch {
        // No optional accessor on this context either.
      }
      return undefined
    }

    /**
     * Run the Host deletion through the same command channel the composer uses.
     *
     * The root client context carries the command remote (`remote.commands`),
     * whose `execute` takes a Session id — this is how the shipped slash-command
     * UI reaches the Host, and it needs no retained Session on this side. The
     * retained-binding form is only a fallback for a page that does not expose
     * the root remote.
     */
    async function runDelete(sessionId, commandSessionId) {
      const line = `/delete-session ${sessionId}`
      const root = optionalRemote(runtime)
      if (root && root.commands && typeof root.commands.execute === 'function') {
        const executor = typeof commandSessionId === 'string' && commandSessionId
          ? commandSessionId
          : sessionId
        return interpretCommand(await root.commands.execute(executor, line, []))
      }
      const sessions = runtime && typeof runtime.get === 'function' ? runtime.get('sessions') : undefined
      if (!sessions || typeof sessions.using !== 'function') {
        throw new Error('this page exposes neither the command remote nor the sessions service')
      }
      let outcome = null
      await sessions.using(sessionId, { source: 'controllerOperation' }, async reference => {
        const remote = optionalRemote(reference && reference.binding && reference.binding.ctx)
        if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') {
          throw new Error('this page exposes no command remote for the session')
        }
        outcome = interpretCommand(await remote.commands.execute(sessionId, line, []))
        return outcome
      })
      return outcome
    }

    /** Apply the confirmation the user clicked. */
    async function confirmDelete() {
      const current = dialog
      if (!current || current.busy || current.done) return
      setDialog({ ...current, busy: true, error: '' })
      try {
        const outcome = await runDelete(current.sessionId, current.commandSessionId)
        const result = outcome && typeof outcome.text === 'string' ? outcome.text : ''
        setDialog({ ...current, busy: false, done: true, error: '', result })
      } catch (error) {
        setDialog({ ...current, busy: false, done: false, error: messageOf(error), result: '' })
      }
    }

    // -------------------------------------------------------------------------
    // Styles: theme tokens only. The menu row copies the host's own menu-item
    // metrics. The confirmation copies the installed Modal and Button atoms
    // (root, blurred mask, 380px panel, outline footer actions) under our own
    // prefix: a Client plugin cannot import another Harness Client package.
    // -------------------------------------------------------------------------
    const CSS = `
.dsh-sd-styles { display: none; }
.dsh-sd-menu-item {
  display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px;
  margin: 0; padding: 6px 8px; border: none; border-radius: var(--dsw-radius-md, 8px);
  background: transparent; color: var(--dsw-alias-state-error-primary);
  font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
}
.dsh-sd-menu-item:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent));
}
.dsh-sd-menu-item:focus-visible:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)));
  outline: none;
}
.dsh-sd-menu-icon {
  display: inline-flex; flex: none; width: 14px; height: 14px;
  align-items: center; justify-content: center; color: inherit;
}
.dsh-sd-menu-icon svg { width: 14px; height: 14px; display: block; }
.dsh-sd-menu-label {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* Modal geometry and motion follow dsh-client-ui-primitives Modal.module.css. */
.dsh-sd-modal-root {
  pointer-events: auto; position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}
.dsh-sd-modal-mask {
  position: absolute; inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  backdrop-filter: var(--dsw-mask-blur);
}
.dsh-sd-modal-mask::after {
  content: ''; position: absolute; inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  animation: dsh-sd-modal-enter var(--ds-transition-duration) var(--ds-ease-in-out);
}
.dsh-sd-dialog {
  box-sizing: border-box; position: relative; z-index: 1;
  display: flex; flex-direction: column; gap: 20px;
  width: min(380px, 100%); padding: 0 0 24px; overflow: hidden;
  border: 0; border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent);
  animation: dsh-sd-modal-enter var(--ds-transition-duration) var(--ds-ease-in-out);
}
@keyframes dsh-sd-modal-enter { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .dsh-sd-modal-mask::after, .dsh-sd-dialog { animation: none; }
}
.dsh-sd-dialog:focus { outline: none; }
.dsh-sd-content { display: flex; flex-direction: column; width: 100%; }
.dsh-sd-header {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; padding: 22px 24px 12px;
}
.dsh-sd-title {
  margin: 0; font-size: 16px; line-height: 24px; font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-sd-close-btn {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; padding: 0; border: none;
  border-radius: var(--dsw-radius-sm); background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
.dsh-sd-close-btn svg { display: block; }
@media (hover: hover) {
  .dsh-sd-close-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-sd-close-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px;
}
.dsh-sd-description {
  margin: 0; padding: 0 24px; font-size: 14px; line-height: 22px;
  font-weight: 400; color: var(--dsw-alias-label-primary); word-break: break-word;
}
.dsh-sd-body {
  display: flex; flex-direction: column; min-width: 0;
  margin-top: 8px; padding: 0 24px;
}
.dsh-sd-hint {
  margin: 0; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-sd-status {
  margin-top: 8px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary); word-break: break-word;
}
.dsh-sd-error {
  margin-top: 8px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-state-error-primary); word-break: break-word;
}
.dsh-sd-footer {
  display: flex; align-items: center; justify-content: flex-end;
  gap: 8px; padding: 0 24px;
}

/* Button md + outline + the workspace delete-action accent. */
.dsh-sd-button {
  box-sizing: border-box; display: inline-flex; align-items: center;
  justify-content: center; gap: 4px; height: 36px; padding: 0 14px;
  border: none; border-radius: var(--dsw-radius-md); cursor: pointer;
  background: transparent; color: var(--dsw-alias-label-primary);
  font-family: inherit; font-size: 14px; line-height: 22px;
}
.dsh-sd-button-outline {
  border: 0.5px solid transparent; background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3));
}
@media (hover: hover) {
  .dsh-sd-button-outline:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dsh-sd-button:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px;
}
.dsh-sd-button:disabled { cursor: not-allowed; opacity: 0.4; }
.dsh-sd-danger:not(:disabled) {
  color: var(--dsw-alias-state-error-primary);
}
`

    // -------------------------------------------------------------------------
    // Slot entries.
    // -------------------------------------------------------------------------
    /**
     * The row's trash glyph.
     *
     * The shipped menu icons are 16×16 line drawings on `currentColor` with
     * stroke width 1, rendered at 14×14. Their ink fills roughly the whole box
     * (about 1.5–14.5), so this drawing does the same — a smaller glyph inside
     * the same box reads as a smaller icon next to them.
     */
    function TrashIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          fill: 'none',
          'aria-hidden': 'true',
          strokeWidth: 1,
          xmlns: 'http://www.w3.org/2000/svg',
        },
        h('path', { d: 'M1.9 4.1H14.1', stroke: 'currentColor' }),
        h('path', { d: 'M6.1 4.1V3.05c0-.58.47-1.05 1.05-1.05h1.7c.58 0 1.05.47 1.05 1.05V4.1', stroke: 'currentColor' }),
        h('path', { d: 'M3.35 4.1l.62 9.05c.04.6.54 1.07 1.15 1.07h5.76c.61 0 1.11-.47 1.15-1.07l.62-9.05', stroke: 'currentColor' }),
        h('path', { d: 'M6.35 6.35v5.7M9.65 6.35v5.7', stroke: 'currentColor' }),
      )
    }

    /** The 14px outline close glyph used by Modal's corner button. */
    function CloseIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          fill: 'none',
          'aria-hidden': 'true',
          strokeWidth: 1,
          xmlns: 'http://www.w3.org/2000/svg',
        },
        h('path', { d: 'M3.2 3.2L12.8 12.8M12.8 3.2L3.2 12.8', stroke: 'currentColor' }),
      )
    }

    /** One row in the Session "..." menu. */
    function SessionDeleteMenuItem(props) {
      const t = texts()
      const menuState = menuStateOf(props)
      const commandSessionId = useViewedSessionId(props)
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      const displayTitle = props && typeof props.displayTitle === 'string' ? props.displayTitle : ''
      const activate = event => {
        if (event) {
          event.preventDefault()
          event.stopPropagation()
        }
        if (!sessionId) return
        dismissMenu(menuState)
        openDialog({ sessionId, displayTitle, commandSessionId: commandSessionId || sessionId })
      }
      return h(
        React.Fragment,
        null,
        h('style', { className: 'dsh-sd-styles' }, CSS),
        h(
          'button',
          {
            type: 'button',
            role: 'menuitem',
            className: 'dsh-sd-menu-item',
            onClick: activate,
          },
          h('span', { className: 'dsh-sd-menu-icon' }, TrashIcon()),
          h('span', { className: 'dsh-sd-menu-label' }, t.menu),
        ),
      )
    }

    /** Frame-wide confirmation using the same geometry and keyboard contract as the shipped Modal. */
    function SessionDeleteDialog() {
      const state = useDialog()
      const panelRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const restoreRef = React.useRef(null)
      const open = Boolean(state)

      useLayoutEffect(() => {
        if (!open) return undefined
        const panel = panelRef.current
        const doc = panel && panel.ownerDocument ? panel.ownerDocument : document
        restoreRef.current = doc.activeElement
        const focusableSelector = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'
        const initial = (panel && typeof panel.querySelector === 'function'
          ? panel.querySelector('[data-modal-autofocus]')
          : null)
          || cancelRef.current
          || (panel && typeof panel.querySelector === 'function' ? panel.querySelector(focusableSelector) : null)
          || panel
        try {
          if (initial && typeof initial.focus === 'function') initial.focus()
        } catch {
          // Focus is a convenience; a DOM that rejects it still renders.
        }
        const onKeyDown = event => {
          if (event.defaultPrevented || event.isComposing
            || event.ctrlKey || event.altKey || event.metaKey) return
          if (event.key === 'Escape' && !event.shiftKey) {
            event.preventDefault()
            if (!event.repeat) closeDialog()
            return
          }
          if (event.key !== 'Tab') return
          const currentPanel = panelRef.current || panel
          if (!currentPanel || typeof currentPanel.querySelectorAll !== 'function') return
          const items = Array.from(currentPanel.querySelectorAll(focusableSelector))
          const first = items[0] || currentPanel
          const last = items[items.length - 1] || currentPanel
          const active = doc.activeElement
          const atEdge = event.shiftKey ? active === first : active === last
          if (active === currentPanel || !currentPanel.contains(active) || atEdge) {
            event.preventDefault()
            try {
              ;(event.shiftKey ? last : first).focus()
            } catch {
              // Focus is a convenience; the keyboard event is still contained.
            }
          }
        }
        doc.addEventListener('keydown', onKeyDown)
        return () => {
          doc.removeEventListener('keydown', onKeyDown)
          const restore = restoreRef.current
          restoreRef.current = null
          try {
            if (restore && typeof restore.focus === 'function') restore.focus()
          } catch {
            // The trigger may have unmounted while the dialog was open.
          }
        }
      }, [open])

      if (!state) return null
      const t = texts()
      const title = state.displayTitle || state.sessionId || t.fallbackTitle

      const overlay = h(
        React.Fragment,
        null,
        h('style', { className: 'dsh-sd-styles' }, CSS),
        h(
          'div',
          {
            className: 'dsh-sd-modal-root',
            role: 'presentation',
          },
          h('div', {
            className: 'dsh-sd-modal-mask',
            'aria-hidden': 'true',
            onClick: () => closeDialog(),
          }),
          h(
            'div',
            {
              className: 'dsh-sd-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t.title,
              tabIndex: -1,
              ref: panelRef,
            },
            h(
              'div',
              { className: 'dsh-sd-content' },
              h(
                'div',
                { className: 'dsh-sd-header' },
                h('h2', { className: 'dsh-sd-title' }, t.title),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-sd-close-btn',
                    'aria-label': t.close,
                    onClick: () => closeDialog(),
                  },
                  h(CloseIcon),
                ),
              ),
              h('p', { className: 'dsh-sd-description' }, t.body(title)),
              h(
                'div',
                { className: 'dsh-sd-body' },
                h('p', { className: 'dsh-sd-hint' }, t.hint),
                state.busy ? h('div', { className: 'dsh-sd-status', role: 'status' }, t.busy) : null,
                state.result ? h('div', { className: 'dsh-sd-status', role: 'status' }, state.result) : null,
                state.error ? h('div', { className: 'dsh-sd-error', role: 'alert' }, state.error) : null,
              ),
            ),
            h(
              'div',
              { className: 'dsh-sd-footer' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sd-button dsh-sd-button-outline',
                  disabled: state.busy,
                  onClick: () => closeDialog(),
                  'data-modal-autofocus': '',
                  ref: cancelRef,
                },
                state.done ? t.close : t.cancel,
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sd-button dsh-sd-button-outline dsh-sd-danger',
                  disabled: state.busy || state.done,
                  onClick: () => void confirmDelete(),
                },
                state.done ? t.done : t.confirm,
              ),
            ),
          ),
        ),
      )
      return typeof ReactDOM.createPortal === 'function'
        ? ReactDOM.createPortal(overlay, document.body)
        : overlay
    }

    /**
     * The Host command channel this plugin calls, declared exactly as the
     * shipped slash-command UI declares it: `remote` and its `commands`
     * namespace are fiber-guarded services, so `apply` may read them only after
     * listing them here. `slots` is the seat this plugin renders into.
     */
    const inject = ['slots', 'remote', 'remote.commands']

    /** Register both seats once the owning sidebar declaration is live. */
    function apply(ctx) {
      runtime = ctx
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
        ctx.slots.register(
          {
            name: 'sidebar.workspaces.session.menu.item',
            // After the shipped archive row (400), before the session-id row (450).
            id: 'delete-session',
            order: 440,
            label: () => texts().menu,
          },
          SessionDeleteMenuItem,
        ),
      )
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'session-deleter.confirm',
            order: 600,
          },
          SessionDeleteDialog,
        ),
      )
    }

    return { inject, apply }
  },
})
