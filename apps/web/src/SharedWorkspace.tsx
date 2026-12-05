import { useEffect, useState, type FormEvent } from 'react'
import type { Session } from '@supabase/supabase-js'
import type { Dashboard, Transfer } from './App'
import { getSharedSupabaseClient, sharedModeAvailable } from './sharedClient'

// this mirrors the versioned scenario envelope returned by the shared api
interface SharedScenario {
  version: number
  demand_multiplier: number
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

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// this sends authorized requests using the current supabase access token
async function sharedRequest<T>(path: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  // this holds the authorized endpoint response for status-aware handling
  const response = await fetch(`/api/shared/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    // this reads backend details without assuming every failure has a json body
    const payload = await response.json().catch(() => null) as { detail?: unknown } | null
    // this preserves useful server context while retaining a safe fallback message
    const detail = typeof payload?.detail === 'string' ? payload.detail : `Shared request failed (${response.status})`
    throw new SharedRequestError(response.status, detail)
  }
  return response.json() as Promise<T>
}

// this presents an optional authenticated workspace while keeping guest simulation isolated
export default function SharedWorkspace() {
  // this binds shared mode to configuration supplied at build time
  const [client] = useState(getSharedSupabaseClient)
  // this retains the verified supabase session only while the tab remains open
  const [session, setSession] = useState<Session | null>(null)
  // this keeps credentials in controlled fields only until password sign-in completes
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  // this tracks the independently loaded shared scenario and its optimistic version
  const [scenario, setScenario] = useState<SharedScenario | null>(null)
  // this holds server audit entries without mixing them with guest history
  const [audit, setAudit] = useState<SharedAuditEntry[]>([])
  // this gives sign-in and scenario requests one clear pending state
  const [busy, setBusy] = useState(false)
  // this reports errors without silently switching workspace modes
  const [error, setError] = useState('')
  // this keeps audit load failures distinct from scenario authorization errors
  const [auditError, setAuditError] = useState('')
  // this stores an editable shared demand value separate from the guest slider
  const [demandMultiplier, setDemandMultiplier] = useState(1)

  // this restores a tab session and listens for sign-in refresh or sign-out events
  useEffect(() => {
    if (!client) return
    // this prevents session state updates after the shared view is removed
    let active = true
    void client.auth.getSession().then(({ data }) => {
      if (active) setSession(data.session)
    })
    // this receives refresh and sign-out events directly from supabase auth
    const { data } = client.auth.onAuthStateChange((_event, nextSession) => setSession(nextSession))
    return () => {
      active = false
      data.subscription.unsubscribe()
    }
  }, [client])

  // this loads authorized shared state and audit records only for a signed-in user
  useEffect(() => {
    // this supplies only the current supabase bearer credential to shared requests
    const token = session?.access_token
    if (!token) {
      setScenario(null)
      setAudit([])
      return
    }
    // this prevents stale network completions from replacing a later account state
    let active = true
    setBusy(true)
    setError('')
    // this loads scenario and audit data together for one authorized view
    void Promise.all([
      sharedRequest<SharedScenario>('scenario', token),
      sharedRequest<SharedAuditEntry[]>('audit?limit=50', token),
    ]).then(([nextScenario, nextAudit]) => {
      if (!active) return
      setScenario(nextScenario)
      setDemandMultiplier(nextScenario.demand_multiplier)
      setAudit(nextAudit)
      setAuditError('')
    }).catch((issue: unknown) => {
      if (!active) return
      if (issue instanceof SharedRequestError && issue.status === 403) {
        setError('Your signed-in account is not authorized for this shared workspace.')
      } else if (issue instanceof SharedRequestError && issue.status === 401) {
        setError('Your sign-in is no longer authorized. Sign out and sign in again.')
      } else {
        setError(issue instanceof Error ? issue.message : 'Shared workspace could not be loaded.')
      }
    }).finally(() => {
      if (active) setBusy(false)
    })
    return () => {
      active = false
    }
  }, [session?.access_token])

  // this authenticates existing users without offering account creation
  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!client) return
    setBusy(true)
    setError('')
    // this uses password sign-in only and leaves account creation unavailable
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
    setBusy(true)
    setError('')
    try {
      // this fetches current version only after the operator explicitly asks
      const next = await sharedRequest<SharedScenario>('scenario', session.access_token)
      setScenario(next)
      setDemandMultiplier(next.demand_multiplier)
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : 'Shared scenario could not be refreshed.')
    } finally {
      setBusy(false)
    }
  }

  // this refreshes the bounded server audit log after an explicit operator request
  async function refreshAudit() {
    if (!session) return
    setAuditError('')
    try {
      // this reloads only server audit records for the active signed-in user
      setAudit(await sharedRequest<SharedAuditEntry[]>('audit?limit=50', session.access_token))
    } catch (issue) {
      setAuditError(issue instanceof Error ? issue.message : 'Audit history could not be loaded.')
    }
  }

  // this applies a shared demand change only against the version the operator reviewed
  async function updateScenario() {
    if (!session || !scenario) return
    setBusy(true)
    setError('')
    try {
      // this sends the version displayed to the user for optimistic concurrency control
      const next = await sharedRequest<SharedScenario>('scenario', session.access_token, 'PUT', {
        expected_version: scenario.version,
        demand_multiplier: demandMultiplier,
      })
      setScenario(next)
      await refreshAudit()
    } catch (issue) {
      setError(issue instanceof SharedRequestError && issue.status === 409
        ? 'The shared scenario changed since you loaded it. Refresh the scenario before trying again.'
        : issue instanceof SharedRequestError && issue.status === 403
          ? 'Your signed-in account is not authorized to update this shared scenario.'
          : issue instanceof Error ? issue.message : 'The shared scenario could not be updated.')
    } finally {
      setBusy(false)
    }
  }

  // this records a confirmed transfer decision using the reviewed shared version
  async function decideTransfer(transfer: Transfer, action: 'approve' | 'reject') {
    if (!session || !scenario) return
    // this explains that shared approval remains a simulation before asking for confirmation
    const question = action === 'approve'
      ? `Approve ${transfer.quantity} units of ${transfer.medicine} to ${transfer.destination} in the shared simulation? No live inventory will move.`
      : `Reject the proposed ${transfer.medicine} transfer to ${transfer.destination} in the shared simulation?`
    if (!window.confirm(question)) return
    setBusy(true)
    setError('')
    try {
      // this submits the explicit decision against the version the user reviewed
      const next = await sharedRequest<SharedScenario>('transfer-decision', session.access_token, 'PUT', {
        expected_version: scenario.version,
        action,
        transfer_id: transfer.id,
      })
      setScenario(next)
      await refreshAudit()
    } catch (issue) {
      setError(issue instanceof SharedRequestError && issue.status === 409
        ? 'The shared scenario changed since you loaded it. Refresh the scenario before trying again.'
        : issue instanceof SharedRequestError && issue.status === 403
          ? 'Your signed-in account is not authorized to decide this transfer.'
          : issue instanceof Error ? issue.message : 'The shared transfer decision could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  // this signs out explicitly and discards rendered shared data without touching guest state
  async function signOut() {
    if (!client) return
    setBusy(true)
    setError('')
    // this ends the supabase session without altering independent guest browser state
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

  // this selects only proposals supplied by the current shared scenario
  const transfers = scenario?.dashboard.transfers ?? []

  return (
    <section className="shared-workspace" aria-labelledby="shared-title">
      <div className="shared-heading">
        <div>
          <p className="eyebrow">AUTHENTICATED SHARED SIMULATION</p>
          <h1 id="shared-title">Shared supply scenario</h1>
          <p>Signed in as <strong>{session.user.email ?? session.user.id}</strong>. Shared actions are audited and do not move live inventory.</p>
          {scenario && <p className="shared-version">Version {scenario.version} · Server updated {scenario.updated_at}</p>}
        </div>
        <div className="shared-heading-actions">
          <button className="button button-secondary" disabled={busy} onClick={() => void refreshScenario()} type="button">Refresh scenario</button>
          <button className="button button-secondary" disabled={busy} onClick={() => void signOut()} type="button">Sign out</button>
        </div>
      </div>
      {error && <p className="shared-error" role="alert">{error}</p>}
      {busy && !scenario ? <p role="status">Loading the authorized shared scenario…</p> : scenario && <>
        <section className="shared-panel" aria-labelledby="shared-demand-title">
          <h2 id="shared-demand-title">Shared demand scenario</h2>
          <label htmlFor="shared-demand">Demand multiplier <strong>{demandMultiplier.toFixed(1)}×</strong></label>
          <input id="shared-demand" max="3" min="0.25" onChange={(event) => setDemandMultiplier(Number(event.target.value))} step="0.05" type="range" value={demandMultiplier} />
          <button className="button button-primary" disabled={busy || demandMultiplier === scenario.demand_multiplier} onClick={() => void updateScenario()} type="button">Save shared scenario</button>
        </section>
        <section className="shared-panel" aria-labelledby="shared-transfers-title">
          <h2 id="shared-transfers-title">Shared transfer proposals</h2>
          {transfers.length === 0 ? <p>No transfer proposals are available in this shared scenario.</p> : <ul className="shared-transfer-list">
            {transfers.map((transfer) => {
              // this limits shared review actions to decisions the server still considers open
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
          {auditError && <p className="shared-error" role="alert">{auditError}</p>}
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
