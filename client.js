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
    const h = React.createElement

    /** Client Context handed to `apply`, read lazily by the components. */
    let runtime = null

    /** Visible copy, keyed by the page locale. */
    const TEXT = {
      zh: {
        menu: '删除会话',
        title: '删除会话',
        body: title => `「${title}」的完整记录会从磁盘永久删除，无法恢复。`,
        hint: '正在使用中的会话会先停止并归档，随后清理它的磁盘记录。',
        cancel: '取消',
        confirm: '删除',
        busy: '正在删除…',
        done: '已删除',
        failed: '删除失败：',
        fallbackTitle: '（未命名会话）',
      },
      en: {
        menu: 'Delete chat',
        title: 'Delete chat',
        body: title => `Every record of “${title}” will be removed from disk. This cannot be undone.`,
        hint: 'A chat in use is stopped and archived first; its files are removed right after.',
        cancel: 'Cancel',
        confirm: 'Delete',
        busy: 'Deleting…',
        done: 'Deleted',
        failed: 'Delete failed: ',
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
          return String(snapshot.id || snapshot.locale || snapshot.language || snapshot.tag || '')
        }
      } catch {
        // A locale that cannot be read only costs the dictionary choice.
      }
      return ''
    }

    /** Copy for the current locale. */
    function texts() {
      return /^en/i.test(localeId()) ? TEXT.en : TEXT.zh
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
      setDialog({ ...request, busy: false, done: false, error: '' })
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

    /** Close the dialog and forget the request. */
    function closeDialog() {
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
    async function runDelete(sessionId) {
      const line = `/delete-session ${sessionId}`
      const root = optionalRemote(runtime)
      if (root && root.commands && typeof root.commands.execute === 'function') {
        return interpretCommand(await root.commands.execute(sessionId, line, []))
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
        await runDelete(current.sessionId)
        setDialog({ ...current, busy: false, done: true, error: '' })
        setTimeout(() => {
          if (dialog && dialog.sessionId === current.sessionId && dialog.done) closeDialog()
        }, 900)
      } catch (error) {
        setDialog({ ...current, busy: false, done: false, error: messageOf(error) })
      }
    }

    // -------------------------------------------------------------------------
    // Styles: theme tokens only, so light/dark and theme switches follow the page.
    // The menu row copies the host's own menu-item metrics (14px icon cell, 6px
    // gap, 6px/8px padding, 34px row, 13px/20px label) so it lines up with the
    // shipped rows in the same popover; only the class prefix is ours.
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
/* The shell overlay stacks its entries by z-index; the context-menu portal
   that owns the row (0.2.2) sits at 1100, so the dialog has to clear it even
   when the menu is still painted. */
.dsh-sd-backdrop {
  position: fixed; inset: 0; z-index: 1200; display: flex;
  align-items: center; justify-content: center; padding: 24px;
  pointer-events: auto;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent);
}
.dsh-sd-panel {
  width: min(440px, calc(100vw - 48px));
  background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px;
  padding: 20px; box-shadow: 0 18px 48px color-mix(in srgb, var(--dsw-alias-label-primary) 28%, transparent);
}
.dsh-sd-title { margin: 0 0 10px; font-size: 15px; line-height: 22px; font-weight: 600; }
.dsh-sd-body { margin: 0 0 8px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); word-break: break-word; }
.dsh-sd-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-sd-error { margin: 10px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); word-break: break-word; }
.dsh-sd-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.dsh-sd-button {
  padding: 6px 14px; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px; line-height: 18px;
}
.dsh-sd-button:hover { border-color: var(--dsw-alias-border-l2); }
.dsh-sd-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-sd-button[data-primary="true"] {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
  background: transparent;
}
.dsh-sd-button:disabled { cursor: default; opacity: 0.55; }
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

    /** One row in the Session "..." menu. */
    function SessionDeleteMenuItem(props) {
      const t = texts()
      const menuState = menuStateOf(props)
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      const displayTitle = props && typeof props.displayTitle === 'string' ? props.displayTitle : ''
      const activate = event => {
        if (event) {
          event.preventDefault()
          event.stopPropagation()
        }
        if (!sessionId) return
        dismissMenu(menuState)
        openDialog({ sessionId, displayTitle })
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

    /** Frame-wide confirmation dialog. */
    function SessionDeleteDialog() {
      const state = useDialog()
      const confirmRef = React.useRef(null)
      const open = Boolean(state)

      React.useEffect(() => {
        if (!open) return undefined
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            closeDialog()
            return
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            void confirmDelete()
          }
        }
        document.addEventListener('keydown', onKeyDown)
        const focusTimer = setTimeout(() => {
          try {
            if (confirmRef.current && typeof confirmRef.current.focus === 'function') confirmRef.current.focus()
          } catch {
            // Focus is a convenience; a DOM that rejects it still renders.
          }
        }, 0)
        return () => {
          document.removeEventListener('keydown', onKeyDown)
          clearTimeout(focusTimer)
        }
      }, [open])

      if (!state) return null
      const t = texts()
      const title = state.displayTitle || state.sessionId || t.fallbackTitle

      return h(
        React.Fragment,
        null,
        h('style', { className: 'dsh-sd-styles' }, CSS),
        h(
          'div',
          {
            className: 'dsh-sd-backdrop',
            onClick: () => closeDialog(),
          },
          h(
            'div',
            {
              className: 'dsh-sd-panel',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t.title,
              onClick: event => event.stopPropagation(),
            },
            h('h2', { className: 'dsh-sd-title' }, t.title),
            h('p', { className: 'dsh-sd-body' }, t.body(title)),
            h('p', { className: 'dsh-sd-hint' }, t.hint),
            state.error ? h('p', { className: 'dsh-sd-error' }, `${t.failed}${state.error}`) : null,
            h(
              'div',
              { className: 'dsh-sd-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sd-button',
                  disabled: state.busy,
                  onClick: () => closeDialog(),
                },
                t.cancel,
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sd-button',
                  'data-primary': 'true',
                  disabled: state.busy || state.done,
                  ref: confirmRef,
                  onClick: () => void confirmDelete(),
                },
                state.done ? t.done : state.busy ? t.busy : t.confirm,
              ),
            ),
          ),
        ),
      )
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
