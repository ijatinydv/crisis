import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Session } from '@supabase/supabase-js'
import type { Dashboard, Transfer } from './App'
import { getSharedSupabaseClient, sharedModeAvailable } from './sharedClient'

// this mirrors the versioned scenario envelope returned by the shared api
interface SharedScenario {
  version: number
  demand_multiplier: number
  origin_date: string
  dashboard: Dashboard
  updated_at: string
}

// this exposes only server-recorded audit fields and the verified actor identity
interface SharedAuditEntry {
  version: number
  actor_user_id: string
  event: string
  previous_demand_multiplier: number
  demand_multiplier: number
  details: Record<string, unknown>
  recorded_at: string
}

// this preserves api status codes so stale versions never trigger an implicit retry
class SharedRequestError extends Error {
  status: number

  // this keeps http status available for permission and conflict messaging
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// this sends authorized requests using the current supabase access token
async function sharedRequest<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`/api/shared/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { detail?: unknown } | null
    const detail = typeof payload?.detail === 'string' ? payload.detail : `Shared request failed (${response.status})`
    throw new SharedRequestError(response.status, detail)
  }
  return response.json() as Promise<T>
}

// this clears all server-derived state when its authorization context changes
function clearSharedView(
  setScenario: (value: SharedScenario | null) => void,
  setAudit: (value: SharedAuditEntry[]) => void,
  setAuditError: (value: string) => void,
  setDemandMultiplier: (value: number) => void,
) {
  setScenario(null)
  setAudit([])
  setAuditError('')
  setDemandMultiplier(1)
}

// this presents an optional authenticated workspace while keeping guest simulation isolated
export default function SharedWorkspace() {
  const [client] = useState(getSharedSupabaseClient)
  const [session, setSession] = useState<Session | null>(null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [scenario, setScenario] = useState<SharedScenario | null>(null)
  const [audit, setAudit] = useState<SharedAuditEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [auditError, setAuditError] = useState('')
  const [demandMultiplier, setDemandMultiplier] = useState(1)
  const sessionFingerprint = session ? `${session.user.id}:${session.access_token}:${session.refresh_token}` : ''
  const sessionFingerprintRef = useRef(sessionFingerprint)
  const sharedRequestGenerationRef = useRef(0)
  sessionFingerprintRef.current = sessionFingerprint

  useEffect(() => {
    if (!client) return
    let active = true
    void client.auth.getSession().then(({ data }) => {
      if (!active) return
      const nextFingerprint = data.session ? `${data.session.user.id}:${data.session.access_token}:${data.session.refresh_token}` : ''
      if (sessionFingerprintRef.current !== nextFingerprint) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setError('')
        setBusy(false)
      }
      sessionFingerprintRef.current = nextFingerprint
      setSession(data.session)
    })
    const { data } = client.auth.onAuthStateChange((_event, nextSession) => {
      const nextFingerprint = nextSession ? `${nextSession.user.id}:${nextSession.access_token}:${nextSession.refresh_token}` : ''
      if (sessionFingerprintRef.current !== nextFingerprint) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setError('')
        setBusy(false)
      }
      sessionFingerprintRef.current = nextFingerprint
      setSession(nextSession)
    })
    return () => {
      active = false
      data.subscription.unsubscribe()
    }
  }, [client])

  useEffect(() => {
    const token = session?.access_token
    if (!token) {
      clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
      setBusy(false)
      return
    }
    let active = true
    const requestedFingerprint = sessionFingerprint
    const requestGeneration = ++sharedRequestGenerationRef.current
    setBusy(true)
    setError('')
    clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
    const scenarioRequest = sharedRequest<SharedScenario>('scenario', token)
    const auditRequest = sharedRequest<SharedAuditEntry[]>('audit?limit=50', token)
    void scenarioRequest.then((nextScenario) => {
      if (!active || sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setScenario(nextScenario)
      setDemandMultiplier(nextScenario.demand_multiplier)
      setError('')
    }).catch((issue: unknown) => {
      if (!active || sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      sharedRequestGenerationRef.current += 1
      clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
      if (issue instanceof SharedRequestError && issue.status === 403) {
        setError('Your signed-in account is not authorized for this shared workspace.')
      } else if (issue instanceof SharedRequestError && issue.status === 401) {
        setError('Your sign-in is no longer authorized. Sign out and sign in again.')
      } else {
        setError(issue instanceof Error ? issue.message : 'Shared workspace could not be loaded.')
      }
      setBusy(false)
    })
    void auditRequest.then((nextAudit) => {
      if (!active || sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setAudit(nextAudit)
      setAuditError('')
    }).catch((issue: unknown) => {
      if (!active || sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setAudit([])
      if (issue instanceof SharedRequestError && (issue.status === 401 || issue.status === 403)) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setError(issue.status === 401
          ? 'Your sign-in is no longer authorized. Sign out and sign in again.'
          : 'Your signed-in account is not authorized to view this shared workspace.')
        setAuditError('Audit access was denied; shared data has been cleared.')
        setBusy(false)
      } else {
        setAuditError(issue instanceof Error ? issue.message : 'Audit history could not be loaded.')
      }
    }).finally(() => {
      if (active && sessionFingerprintRef.current === requestedFingerprint && sharedRequestGenerationRef.current === requestGeneration) setBusy(false)
    })
    return () => {
      active = false
    }
  }, [session?.access_token, session?.user.id])

  // this authenticates existing users without offering account creation
  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!client) return
    setBusy(true)
    setError('')
    const { error: signInError } = await client.auth.signInWithPassword({ email, password })
    setBusy(false)
    if (signInError) {
      setError(signInError.message)
      return
    }
    setPassword('')
  }

  // this requires an explicit refresh after conflicts and never resubmits stale updates
  async function refreshScenario() {
    if (!session) return
    sharedRequestGenerationRef.current += 1
    const requestedFingerprint = sessionFingerprintRef.current
    const requestGeneration = sharedRequestGenerationRef.current
    setBusy(true)
    setError('')
    clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
    try {
      const next = await sharedRequest<SharedScenario>('scenario', session.access_token)
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setScenario(next)
      setDemandMultiplier(next.demand_multiplier)
    } catch (issue) {
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      sharedRequestGenerationRef.current += 1
      clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
      setError(issue instanceof Error ? issue.message : 'Shared scenario could not be refreshed.')
      setBusy(false)
    } finally {
      if (sessionFingerprintRef.current === requestedFingerprint && sharedRequestGenerationRef.current === requestGeneration) setBusy(false)
    }
  }

  // this refreshes the bounded server audit log after an explicit operator request
  async function refreshAudit() {
    if (!session) return
    const requestedFingerprint = sessionFingerprintRef.current
    const requestGeneration = sharedRequestGenerationRef.current
    setAuditError('')
    try {
      const nextAudit = await sharedRequest<SharedAuditEntry[]>('audit?limit=50', session.access_token)
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setAudit(nextAudit)
    } catch (issue) {
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setAudit([])
      if (issue instanceof SharedRequestError && (issue.status === 401 || issue.status === 403)) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setError(issue.status === 401
          ? 'Your sign-in is no longer authorized. Sign out and sign in again.'
          : 'Your signed-in account is not authorized to view this shared workspace.')
        setBusy(false)
      }
      setAuditError(issue instanceof Error ? issue.message : 'Audit history could not be loaded.')
    }
  }

  // this applies a shared demand change only against the version the operator reviewed
  async function updateScenario() {
    if (!session || !scenario) return
    sharedRequestGenerationRef.current += 1
    const requestedFingerprint = sessionFingerprintRef.current
    const requestGeneration = sharedRequestGenerationRef.current
    setBusy(true)
    setError('')
    try {
      const next = await sharedRequest<SharedScenario>('scenario', session.access_token, 'PUT', {
        expected_version: scenario.version,
        demand_multiplier: demandMultiplier,
      })
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setScenario(next)
      await refreshAudit()
    } catch (issue) {
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      if (issue instanceof SharedRequestError && (issue.status === 401 || issue.status === 403)) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setBusy(false)
      }
      setError(issue instanceof SharedRequestError && issue.status === 409
        ? issue.message.includes('reached 100 actions')
          ? 'Shared history reached its 100-action limit. Reset the shared simulation history to continue; audit history will be retained.'
          : 'The shared scenario changed since you loaded it. Refresh the scenario before trying again.'
        : issue instanceof SharedRequestError && issue.status === 403
          ? 'Your signed-in account is not authorized to update this shared scenario.'
          : issue instanceof SharedRequestError && issue.status === 401
            ? 'Your sign-in is no longer authorized. Sign out and sign in again.'
          : issue instanceof Error ? issue.message : 'The shared scenario could not be updated.')
    } finally {
      if (sessionFingerprintRef.current === requestedFingerprint && sharedRequestGenerationRef.current === requestGeneration) setBusy(false)
    }
  }

  // this resets bounded simulation history only after explicit confirmation at the reviewed version
  async function resetScenario() {
    if (!session || !scenario) return
    const question = `Reset the shared simulation history at version ${scenario.version}? This clears simulation actions and restores demand to 1.0×. The origin date and full audit history will be kept.`
    if (!window.confirm(question)) return
    sharedRequestGenerationRef.current += 1
    const requestedFingerprint = sessionFingerprintRef.current
    const requestGeneration = sharedRequestGenerationRef.current
    setBusy(true)
    setError('')
    try {
      const next = await sharedRequest<SharedScenario>('reset', session.access_token, 'PUT', {
        expected_version: scenario.version,
      })
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setScenario(next)
      setDemandMultiplier(next.demand_multiplier)
      await refreshAudit()
    } catch (issue) {
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      if (issue instanceof SharedRequestError && (issue.status === 401 || issue.status === 403)) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setBusy(false)
      }
      setError(issue instanceof SharedRequestError && issue.status === 409
        ? `${issue.message} Refresh and review the new version before confirming reset.`
        : issue instanceof SharedRequestError && issue.status === 403
          ? 'Your signed-in account is not authorized to reset this shared simulation.'
          : issue instanceof SharedRequestError && issue.status === 401
            ? 'Your sign-in is no longer authorized. Sign out and sign in again.'
        : issue instanceof Error ? issue.message : 'The shared simulation could not be reset.')
    } finally {
      if (sessionFingerprintRef.current === requestedFingerprint && sharedRequestGenerationRef.current === requestGeneration) setBusy(false)
    }
  }

  // this records a confirmed transfer decision using the reviewed shared version
  async function decideTransfer(transfer: Transfer, action: 'approve' | 'reject') {
    if (!session || !scenario) return
    const question = action === 'approve'
      ? `Approve ${transfer.quantity} units of ${transfer.medicine} to ${transfer.destination} in the shared simulation? No live inventory will move.`
      : `Reject the proposed ${transfer.medicine} transfer to ${transfer.destination} in the shared simulation?`
    if (!window.confirm(question)) return
    sharedRequestGenerationRef.current += 1
    const requestedFingerprint = sessionFingerprintRef.current
    const requestGeneration = sharedRequestGenerationRef.current
    setBusy(true)
    setError('')
    try {
      const next = await sharedRequest<SharedScenario>('transfer-decision', session.access_token, 'PUT', {
        expected_version: scenario.version,
        action,
        transfer_id: transfer.id,
      })
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      setScenario(next)
      await refreshAudit()
    } catch (issue) {
      if (sessionFingerprintRef.current !== requestedFingerprint || sharedRequestGenerationRef.current !== requestGeneration) return
      if (issue instanceof SharedRequestError && (issue.status === 401 || issue.status === 403)) {
        sharedRequestGenerationRef.current += 1
        clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
        setBusy(false)
      }
      setError(issue instanceof SharedRequestError && issue.status === 409
        ? issue.message.includes('reached 100 actions')
          ? 'Shared history reached its 100-action limit. Reset the shared simulation history to continue; audit history will be retained.'
          : 'The shared scenario changed since you loaded it. Refresh the scenario before trying again.'
        : issue instanceof SharedRequestError && issue.status === 403
          ? 'Your signed-in account is not authorized to decide this transfer.'
          : issue instanceof SharedRequestError && issue.status === 401
            ? 'Your sign-in is no longer authorized. Sign out and sign in again.'
          : issue instanceof Error ? issue.message : 'The shared transfer decision could not be saved.')
    } finally {
      if (sessionFingerprintRef.current === requestedFingerprint && sharedRequestGenerationRef.current === requestGeneration) setBusy(false)
    }
  }

  // this signs out explicitly and discards rendered shared data without touching guest state
  async function signOut() {
    if (!client) return
    sharedRequestGenerationRef.current += 1
    sessionFingerprintRef.current = ''
    clearSharedView(setScenario, setAudit, setAuditError, setDemandMultiplier)
    setSession(null)
    setBusy(true)
    setError('')
    const { error: signOutError } = await client.auth.signOut()
    setBusy(false)
    if (signOutError) setError(signOutError.message)
  }

  if (!sharedModeAvailable() || !client) {
    return (
      <section className="shared-workspace" aria-labelledby="shared-title">
        <h1 id="shared-title">Shared mode unavailable</h1>
        <p>Shared mode is optional. Configure VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY at build time to enable Supabase sign-in.</p>
        <p>The guest demo remains available without these settings and never writes to the shared scenario.</p>
      </section>
    )
  }

  if (!session) {
    return (
      <section className="shared-workspace" aria-labelledby="shared-title">
        <h1 id="shared-title">Sign in to shared mode</h1>
        <p>Use your existing account to read and update the shared simulation. Shared decisions are audited and do not move live inventory.</p>
        <form className="shared-signin" onSubmit={(event) => void signIn(event)}>
          <label htmlFor="shared-email">Email</label>
          <input autoComplete="username" id="shared-email" onChange={(event) => setEmail(event.target.value)} required type="email" value={email} />
          <label htmlFor="shared-password">Password</label>
          <input autoComplete="current-password" id="shared-password" onChange={(event) => setPassword(event.target.value)} required type="password" value={password} />
          {error && <p className="shared-error" role="alert">{error}</p>}
          <button className="button button-primary" disabled={busy} type="submit">{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>
      </section>
    )
  }

  const transfers = scenario?.dashboard.transfers ?? []

  return (
    <section className="shared-workspace" aria-labelledby="shared-title">
      <div className="shared-heading">
        <div>
          <p className="eyebrow">AUTHENTICATED SHARED SIMULATION</p>
          <h1 id="shared-title">Shared supply scenario</h1>
          <p>Signed in as <strong>{session.user.email ?? session.user.id}</strong>. Shared actions are audited and do not move live inventory.</p>
          {scenario && <p className="shared-version">Version {scenario.version} · Origin date {scenario.origin_date} · Server updated {scenario.updated_at}</p>}
        </div>
        <div className="shared-heading-actions">
          <button className="button button-secondary" disabled={busy} onClick={() => void refreshScenario()} type="button">Refresh scenario</button>
          <button className="button button-secondary" disabled={busy} onClick={() => void signOut()} type="button">Sign out</button>
        </div>
      </div>
      {error && <p className="shared-error" role="alert">{error}</p>}
      {auditError && <p className="shared-error" role="alert">{auditError}</p>}
      {busy && !scenario ? <p role="status">Loading the authorized shared scenario…</p> : scenario && <>
        <section className="shared-panel" aria-labelledby="shared-demand-title">
          <h2 id="shared-demand-title">Shared demand scenario</h2>
          <label htmlFor="shared-demand">Demand multiplier <strong>{demandMultiplier.toFixed(1)}×</strong></label>
          <input id="shared-demand" max="3" min="0.25" onChange={(event) => setDemandMultiplier(Number(event.target.value))} step="0.05" type="range" value={demandMultiplier} />
          <button className="button button-primary" disabled={busy || demandMultiplier === scenario.demand_multiplier} onClick={() => void updateScenario()} type="button">Save shared scenario</button>
          <p>Reset clears the bounded simulation history and restores demand to 1.0×. It preserves the origin date and all audit records.</p>
          <button className="button button-secondary" disabled={busy} onClick={() => void resetScenario()} type="button">Reset shared simulation history</button>
        </section>
        <section className="shared-panel" aria-labelledby="shared-transfers-title">
          <h2 id="shared-transfers-title">Shared transfer proposals</h2>
          {transfers.length === 0 ? <p>No transfer proposals are available in this shared scenario.</p> : <ul className="shared-transfer-list">
            {transfers.map((transfer) => {
              const pending = ['pending', 'proposed'].includes(transfer.status.toLowerCase())
              return <li className="shared-transfer" key={transfer.id}>
                <div><strong>{transfer.medicine}</strong> · {transfer.quantity} units</div>
                <p>{transfer.source} to {transfer.destination} · arrives in {transfer.arrival_days} days · lot {transfer.lot}</p>
                <p>{transfer.explanation}</p>
                {pending ? <div className="shared-transfer-actions">
                  <button className="button button-primary" disabled={busy} onClick={() => void decideTransfer(transfer, 'approve')} type="button">Approve {transfer.medicine} to {transfer.destination}</button>
                  <button className="button button-secondary" disabled={busy} onClick={() => void decideTransfer(transfer, 'reject')} type="button">Reject {transfer.medicine} to {transfer.destination}</button>
                </div> : <p>Shared status: {transfer.status}</p>}
              </li>
            })}
          </ul>}
        </section>
        <section className="shared-panel" aria-labelledby="shared-audit-title">
          <div className="shared-audit-heading">
            <h2 id="shared-audit-title">Shared audit history</h2>
            <button className="button button-secondary" onClick={() => void refreshAudit()} type="button">Refresh audit history</button>
          </div>
          {audit.length === 0 ? <p>No authorized audit entries are available.</p> : <div className="shared-audit-wrap">
            <table>
              <thead><tr><th scope="col">Version</th><th scope="col">Event</th><th scope="col">Verified actor ID</th><th scope="col">Server time</th><th scope="col">Details</th></tr></thead>
              <tbody>{audit.map((entry) => <tr key={`${entry.version}-${entry.actor_user_id}`}>
                <td>{entry.version}</td><td>{entry.event}</td><td><code>{entry.actor_user_id}</code></td>
                <td><time dateTime={entry.recorded_at}>{entry.recorded_at}</time></td><td>{JSON.stringify(entry.details)}</td>
              </tr>)}</tbody>
            </table>
          </div>}
        </section>
      </>}
    </section>
  )
}
