// @vitest-environment jsdom
/** The session sync card as the user sees it: sign-in, the account state, the preview-first auto sync flow, and failures. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionSyncPreview, SessionSyncView } from '@deepseek-ai/dsh-session-sync-remote/types'
import { afterEach, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { SessionSyncSettings, type SessionSyncSettingsProps } from '../src/client/SessionSyncSettings.tsx'

afterEach(() => { cleanup() })

const OUT: SessionSyncView = { signedIn: false, deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false }
const IN: SessionSyncView = {
  signedIn: true, account: { login: 'octo' }, repo: { name: 'deepseek-harness-sessions', url: 'https://github.com/octo/deepseek-harness-sessions' },
  deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false,
}
const PREVIEW: SessionSyncPreview = { events: 1200, bytes: 2048, commits: 1, sessions: 3 }

function card(initial: SessionSyncView | undefined, dictionary: Record<string, string> = en) {
  const store = createSnapshotStore<SessionSyncView | undefined>(initial, { flush: 'sync' })
  const verbs = {
    beginLogin: vi.fn(async () => {}), cancelLogin: vi.fn(async () => {}), logout: vi.fn(async () => {}),
    preview: vi.fn(async () => PREVIEW), syncNow: vi.fn(async () => {}), setAutoSync: vi.fn(async (_enabled: boolean) => {}),
    setPassphrase: vi.fn(async (_passphrase: string) => {}), clearPassphrase: vi.fn(async () => {}),
  }
  const props = {
    ...verbs, t: makeTranslate(dictionary), useSessionSync: bindSnapshotSelector(store),
  } as unknown as SessionSyncSettingsProps
  const view = render(<SessionSyncSettings {...props} />)
  return { ...verbs, view, show: (next: SessionSyncView | undefined) => { act(() => { store.set(next) }) } }
}

it('says the service is not ready until the Host reports', () => {
  const b = card(undefined)
  expect(screen.getByRole('status').textContent).toBe(en['unavailable'])
  b.show(OUT)
  expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeTruthy()
})

it('explains what is uploaded and starts the GitHub sign-in', async () => {
  const b = card(OUT)
  expect(screen.getByText(en['privacy'])).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }))
  await vi.waitFor(() => { expect(b.beginLogin).toHaveBeenCalledOnce() })
})

it('shows the device code with a link to GitHub, and cancels the attempt', async () => {
  const b = card({ ...OUT, login: { userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: Date.UTC(2030, 0, 1) } })
  expect(screen.getByLabelText('Device code').textContent).toBe('ABCD-1234')
  const open = screen.getByRole('link', { name: 'Open GitHub' })
  expect(open.getAttribute('href')).toBe('https://github.com/login/device')
  expect(open.getAttribute('target')).toBe('_blank')
  expect(open.getAttribute('rel')).toBe('noopener noreferrer')
  expect(screen.getByText(/Waiting for you to approve/).textContent).toMatch(/The code expires at/)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await vi.waitFor(() => { expect(b.cancelLogin).toHaveBeenCalledOnce() })
})

it('shows the Host error under a sign-in and a local failure when the Host gave none', async () => {
  const b = card({ ...OUT, lastError: { code: 'GITHUB_AUTH_EXPIRED', message: 'The code expired' } })
  expect(screen.getByRole('alert').textContent).toBe('Latest errorThe code expired (GITHUB_AUTH_EXPIRED)')
  b.show(OUT)
  b.beginLogin.mockRejectedValueOnce(new Error('carrier down'))
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }))
  await vi.waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['action.failed']) })
  b.show({ ...OUT, login: { userCode: 'AAAA-0000', verificationUri: 'https://github.com/login/device', expiresAt: 1 } })
  b.cancelLogin.mockRejectedValueOnce(new Error('carrier down'))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await vi.waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['action.failed']) })
})

it('shows the account, repository, and last sync of a signed-in user', () => {
  const b = card(IN)
  expect(screen.getByText('octo')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'deepseek-harness-sessions' }).getAttribute('href')).toBe(IN.repo?.url)
  expect(screen.getByText('Not synced yet')).toBeTruthy()
  b.show({ signedIn: true, account: { login: 'octo' }, deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false, lastSyncAt: Date.UTC(2030, 0, 1) })
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByText('Not synced yet')).toBeNull()
  b.show({ ...IN, running: true })
  expect(screen.getAllByText('Syncing…').length).toBeGreaterThan(0)
  expect(screen.getByRole('button', { name: 'Syncing…' }).hasAttribute('disabled')).toBe(true)
})

it('enables auto sync only after a preview has been shown', async () => {
  const b = card(IN)
  const toggle = screen.getByRole('switch', { name: 'Auto sync' })
  expect(toggle.hasAttribute('disabled')).toBe(true)
  expect(toggle.getAttribute('title')).toBe(en['autoSync.previewFirst'])
  expect(screen.queryByRole('button', { name: 'Enable auto sync and upload' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Preview upload' }))
  await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('An upload now would send 1200 events from 3 sessions, 2.0KB in total.') })
  fireEvent.click(screen.getByRole('button', { name: 'Enable auto sync and upload' }))
  await vi.waitFor(() => { expect(b.setAutoSync).toHaveBeenCalledExactlyOnceWith(true) })
  b.show({ ...IN, autoSync: true })
  expect(screen.queryByRole('button', { name: 'Enable auto sync and upload' })).toBeNull()
  const on = screen.getByRole('switch', { name: 'Auto sync' })
  expect(on.getAttribute('aria-checked')).toBe('true')
  expect(on.hasAttribute('title')).toBe(false)
  fireEvent.click(on)
  await vi.waitFor(() => { expect(b.setAutoSync).toHaveBeenLastCalledWith(false) })
})

it('says so when there is nothing to upload and keeps a failed preview out of the card', async () => {
  const b = card(IN)
  b.preview.mockResolvedValueOnce({ events: 0, bytes: 0, commits: 0, sessions: 0 })
  fireEvent.click(screen.getByRole('button', { name: 'Preview upload' }))
  await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe('Nothing to upload.') })
  b.preview.mockRejectedValueOnce(new Error('refused'))
  fireEvent.click(screen.getByRole('button', { name: 'Preview upload' }))
  await vi.waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['action.failed']) })
  expect(screen.queryByRole('status')).toBeNull()
})

it('syncs now, signs out, and disables the controls while a verb runs', async () => {
  const b = card(IN)
  const release = Promise.withResolvers<undefined>()
  b.syncNow.mockReturnValueOnce(release.promise)
  fireEvent.click(screen.getByRole('button', { name: 'Sync now' }))
  await vi.waitFor(() => { expect(screen.getByRole('button', { name: 'Preview upload' }).hasAttribute('disabled')).toBe(true) })
  release.resolve(undefined)
  await vi.waitFor(() => { expect(screen.getByRole('button', { name: 'Sync now' }).hasAttribute('disabled')).toBe(false) })
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
  await vi.waitFor(() => { expect(b.logout).toHaveBeenCalledOnce() })
})

it('shows the Checking label while the preview is computed', async () => {
  const b = card(IN)
  const release = Promise.withResolvers<SessionSyncPreview>()
  b.preview.mockReturnValueOnce(release.promise)
  fireEvent.click(screen.getByRole('button', { name: 'Preview upload' }))
  await vi.waitFor(() => { expect(screen.getByRole('button', { name: 'Checking…' })).toBeTruthy() })
  release.resolve(PREVIEW)
  await vi.waitFor(() => { expect(screen.getByRole('button', { name: 'Preview upload' })).toBeTruthy() })
})

it('saves a passphrase, clears the field, and keeps what was typed when the Host refuses it', async () => {
  const b = card(IN)
  const field = screen.getByLabelText<HTMLInputElement>('Passphrase')
  expect(field.type).toBe('password')
  const save = screen.getByRole('button', { name: 'Save passphrase' })
  expect(save.hasAttribute('disabled')).toBe(true)
  fireEvent.change(field, { target: { value: 'correct horse' } })
  b.setPassphrase.mockRejectedValueOnce(new Error('wrong'))
  fireEvent.click(screen.getByRole('button', { name: 'Save passphrase' }))
  await vi.waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['action.failed']) })
  expect(screen.getByLabelText<HTMLInputElement>('Passphrase').value).toBe('correct horse')
  fireEvent.click(screen.getByRole('button', { name: 'Save passphrase' }))
  await vi.waitFor(() => { expect(b.setPassphrase).toHaveBeenLastCalledWith('correct horse') })
  await vi.waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('Passphrase').value).toBe('') })
})

it('shows that a passphrase is set and removes it', async () => {
  const b = card({ ...IN, passphraseSet: true })
  expect(screen.getByText(en['keys.on'])).toBeTruthy()
  expect(screen.queryByLabelText('Passphrase')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove passphrase' }))
  await vi.waitFor(() => { expect(b.clearPassphrase).toHaveBeenCalledOnce() })
})

it('reports the latest Host error in the signed-in state', () => {
  card({ ...IN, lastError: { code: 'SYNC_REMOTE_CONFLICT', message: 'The remote changed' } })
  expect(screen.getByRole('alert').textContent).toContain('SYNC_REMOTE_CONFLICT')
})

it('renders with another dictionary', () => {
  card(OUT, zh)
  expect(screen.getByRole('button', { name: zh['signIn'] })).toBeTruthy()
})
