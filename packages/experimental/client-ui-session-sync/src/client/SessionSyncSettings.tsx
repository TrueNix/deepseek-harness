/**
 * Bundle details for session sync: GitHub sign-in with the device code, the account and repository, the last sync, a
 * preview of what an upload sends, automatic sync, and a manual sync.
 */
import { useCallback, useState, type ChangeEvent, type ReactNode } from 'react'
import { Button, Input, Switch, fileSizeText } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionSyncPreview, SessionSyncView } from '@deepseek-ai/dsh-session-sync-remote/types'
import type { NS } from './locales.ts'
import css from './SessionSync.module.css'

/**
 * Entry-injected view of the Host's session sync state, and the verbs of the card. Each verb rejects when the Host
 * refuses it or cannot be reached.
 */
export interface SessionSyncSettingsInjected {
  hooks: {
    /** The Host's latest view; `undefined` until the first report and while the Host cannot be reached. */
    sessionSync: HostObservable<SessionSyncView | undefined>
  }
  /** Request a GitHub device code; the view then carries it. */
  beginLogin: () => Promise<void>
  /** Abandon the login in progress. */
  cancelLogin: () => Promise<void>
  /** Remove the stored sign-in. */
  logout: () => Promise<void>
  /**
   * Plan an upload without storing anything.
   * @returns what an upload now would send.
   */
  preview: () => Promise<SessionSyncPreview>
  /** Pull, then upload. */
  syncNow: () => Promise<void>
  /**
   * Save whether the Host syncs on a timer; enabling needs a finished preview.
   * @param enabled - the wanted state.
   */
  setAutoSync: (enabled: boolean) => Promise<void>
  /**
   * Store the passphrase that encrypts synced API keys on this device.
   * @param passphrase - at least eight characters; every device must use the same one.
   */
  setPassphrase: (passphrase: string) => Promise<void>
  /** Remove the passphrase from this device. */
  clearPassphrase: () => Promise<void>
}

/** Props of the bundle details section. */
export type SessionSyncSettingsProps = InjectFace<SessionSyncSettingsInjected> & PropsLocale<typeof NS>

type Translate = SessionSyncSettingsProps['t']
type Verbs = Omit<SessionSyncSettingsInjected, 'hooks'>
type Task = 'login' | 'logout' | 'preview' | 'sync' | 'save' | 'keys'

/**
 * Run one verb at a time and remember whether it failed.
 * @returns the running task, whether the last one failed, and a runner that reports the verb's result.
 */
function useTask() {
  const [task, setTask] = useState<Task | undefined>()
  const [failed, setFailed] = useState(false)
  const run = useCallback(async <T,>(name: Task, action: () => Promise<T>): Promise<T | undefined> => {
    setTask(name)
    setFailed(false)
    try {
      return await action()
    } catch (_refused) {
      // The Host's reason reaches the view as `lastError`; the card only needs to know that the action did not happen.
      setFailed(true)
      return undefined
    } finally {
      setTask(undefined)
    }
  }, [])
  return { task, failed, run }
}

function Problem({ view, failed, t }: { readonly view: SessionSyncView; readonly failed: boolean; readonly t: Translate }) {
  if (view.lastError !== undefined) {
    return (
      <p className={css.error} role="alert">
        <span>{t('error')}</span>
        <code>{view.lastError.message} ({view.lastError.code})</code>
      </p>
    )
  }
  return failed ? <p className={css.error} role="alert">{t('action.failed')}</p> : null
}

function SignedOut({ view, verbs, t }: { readonly view: SessionSyncView; readonly verbs: Verbs; readonly t: Translate }) {
  const { task, failed, run } = useTask()
  const { beginLogin, cancelLogin } = verbs
  const signIn = useCallback((): void => { void run('login', beginLogin) }, [run, beginLogin])
  const cancel = useCallback((): void => { void run('login', cancelLogin) }, [run, cancelLogin])
  const login = view.login
  if (login !== undefined) {
    return (
      <div className={css.login}>
        <p>{t('login.title')}</p>
        <output className={css.code} aria-label={t('login.code')}>{login.userCode}</output>
        <p className={css.muted}>{t('login.waiting')} {t('login.expires', { time: new Date(login.expiresAt).toLocaleTimeString() })}</p>
        <div className={css.actions}>
          <a className={css.open} href={login.verificationUri} target="_blank" rel="noopener noreferrer">{t('login.open')}</a>
          <Button size="sm" onClick={cancel} disabled={task !== undefined}>{t('login.cancel')}</Button>
        </div>
        <Problem view={view} failed={failed} t={t} />
      </div>
    )
  }
  return (
    <div className={css.login}>
      <p>{t('intro')}</p>
      <p className={css.muted}>{t('privacy')}</p>
      <div className={css.actions}>
        <Button variant="primary" size="sm" onClick={signIn} disabled={task !== undefined}>
          {t('signIn')}
        </Button>
      </div>
      <Problem view={view} failed={failed} t={t} />
    </div>
  )
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return <div className={css.row}><span className={css.label}>{label}</span><span className={css.value}>{children}</span></div>
}

function previewText(preview: SessionSyncPreview, t: Translate): string {
  return preview.events === 0
    ? t('preview.empty')
    : t('preview.result', { events: preview.events, sessions: preview.sessions, size: fileSizeText(preview.bytes) })
}

function lastSyncText(view: SessionSyncView, t: Translate): string {
  if (view.running) return t('syncing')
  return view.lastSyncAt === undefined ? t('lastSync.never') : new Date(view.lastSyncAt).toLocaleString()
}

function ApiKeys({ view, verbs, t, busy, run }: {
  readonly view: SessionSyncView
  readonly verbs: Verbs
  readonly t: Translate
  readonly busy: boolean
  readonly run: ReturnType<typeof useTask>['run']
}) {
  const [passphrase, setPassphrase] = useState('')
  const { setPassphrase: store, clearPassphrase: remove } = verbs
  const save = useCallback((): void => {
    void (async () => {
      const stored = await run('keys', async () => { await store(passphrase); return true })
      if (stored === true) setPassphrase('')
    })()
  }, [run, store, passphrase])
  const clear = useCallback((): void => { void run('keys', remove) }, [run, remove])
  const edit = useCallback((event: ChangeEvent<HTMLInputElement>): void => { setPassphrase(event.target.value) }, [])
  return (
    <div className={css.keys}>
      <span className={css.label}>{t('keys.title')}</span>
      {view.passphraseSet ? (
        <>
          <p className={css.muted}>{t('keys.on')}</p>
          <div className={css.actions}>
            <Button size="sm" onClick={clear} disabled={busy}>{t('keys.clear')}</Button>
          </div>
        </>
      ) : (
        <>
          <p className={css.muted}>{t('keys.hint')}</p>
          <div className={css.actions}>
            <Input
              type="password" autoComplete="new-password" value={passphrase} onChange={edit}
              placeholder={t('keys.placeholder')} aria-label={t('keys.placeholder')} disabled={busy}
            />
            <Button size="sm" onClick={save} disabled={busy || passphrase === ''}>{t('keys.save')}</Button>
          </div>
        </>
      )}
    </div>
  )
}

function SignedIn({ view, verbs, t }: { readonly view: SessionSyncView; readonly verbs: Verbs; readonly t: Translate }) {
  const { task, failed, run } = useTask()
  const [preview, setPreview] = useState<SessionSyncPreview | undefined>()
  const busy = task !== undefined
  const { preview: loadPreview, setAutoSync, syncNow, logout } = verbs
  const showPreview = useCallback((): void => {
    void (async () => { setPreview(await run('preview', loadPreview)) })()
  }, [run, loadPreview])
  const enable = useCallback((): void => { void run('save', () => setAutoSync(true)) }, [run, setAutoSync])
  const disable = useCallback((): void => { void run('save', () => setAutoSync(false)) }, [run, setAutoSync])
  const sync = useCallback((): void => { void run('sync', syncNow) }, [run, syncNow])
  const signOut = useCallback((): void => { void run('logout', logout) }, [run, logout])
  return (
    <div className={css.signedIn}>
      <Row label={t('account')}>{view.account?.login}</Row>
      {view.repo !== undefined && (
        <Row label={t('repo')}>
          <a className={css.link} href={view.repo.url} target="_blank" rel="noopener noreferrer">{view.repo.name}</a>
        </Row>
      )}
      <Row label={t('lastSync')}>{lastSyncText(view, t)}</Row>
      <div className={css.autoSync}>
        <Switch
          checked={view.autoSync}
          label={t('autoSync')}
          disabled={busy || !view.autoSync}
          title={view.autoSync ? undefined : t('autoSync.previewFirst')}
          onChange={disable}
        />
        <span>{t('autoSync')}</span>
        <span className={css.muted}>{t('autoSync.hint')}</span>
      </div>
      <ApiKeys view={view} verbs={verbs} t={t} busy={busy} run={run} />
      {preview !== undefined && <p role="status">{previewText(preview, t)}</p>}
      <div className={css.actions}>
        <Button size="sm" onClick={showPreview} disabled={busy}>
          {task === 'preview' ? t('preview.busy') : t('preview')}
        </Button>
        {preview !== undefined && !view.autoSync && (
          <Button variant="primary" size="sm" onClick={enable} disabled={busy}>{t('enable')}</Button>
        )}
        <Button size="sm" onClick={sync} disabled={busy || view.running}>
          {task === 'sync' || view.running ? t('syncNow.busy') : t('syncNow')}
        </Button>
        <Button size="sm" onClick={signOut} disabled={busy}>{t('signOut')}</Button>
      </div>
      <Problem view={view} failed={failed} t={t} />
    </div>
  )
}

/**
 * Render the session sync section of the bundle's details.
 * @param props - the injected view hook and verbs, and the translator.
 * @returns the sign-in flow while signed out, otherwise the account, sync state, and controls.
 */
export function SessionSyncSettings(props: SessionSyncSettingsProps) {
  const { useSessionSync, t, beginLogin, cancelLogin, logout, preview, syncNow, setAutoSync, setPassphrase, clearPassphrase } = props
  const verbs: Verbs = { beginLogin, cancelLogin, logout, preview, syncNow, setAutoSync, setPassphrase, clearPassphrase }
  const view = useSessionSync(current => current)
  if (view === undefined) return <div className={css.settings}><p className={css.muted} role="status">{t('unavailable')}</p></div>
  const Section = view.signedIn ? SignedIn : SignedOut
  return <div className={css.settings}><Section view={view} verbs={verbs} t={t} /></div>
}
