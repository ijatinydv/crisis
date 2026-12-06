import { useCallback, useEffect, useState } from 'react'
import SharedWorkspace from './SharedWorkspace'

// these fields define the quantities operators need to compare supply with need
interface Summary {
  facilities: number
  medicines: number
  critical: number
  expiring_units: number
}

// these fields explain which locations face the nearest stockout
interface Risk {
  id: string
  facility: string
  medicine: string
  stock: number
  daily_demand: number
  days_left: number
  stockout_date: string
  status: string
  explanation: string
}

// this pairs every generated historical quantity with the calendar day it represents
interface ConsumptionObservation {
  date: string
  quantity: number
}

// this distinguishes synthetic historical records from the current demand estimate
interface ConsumptionHistory {
  id: string
  facility: string
  medicine: string
  daily_demand: number
  observations: ConsumptionObservation[]
}

// these fields identify lots that may expire before they are used
interface Expiry {
  facility: string
  medicine: string
  lot: string
  expires_on: string
  at_risk: number
}

// these fields describe a proposed movement between facilities
export interface Transfer {
  id: string
  medicine: string
  source: string
  destination: string
  quantity: number
  arrival_days: number
  lot: string
  expires_on: string
  status: string
  explanation: string
}

// this describes the shared route limits that shape each transfer proposal
interface TransportRoute {
  source: string
  destination: string
  arrival_days: number
  cold_chain_available: boolean
  capacity_units: number
  committed_units: number
  remaining_units: number
  explanation: string
}

// this groups cold chain medicine requirements with route capacity snapshots
interface TransportConstraints {
  cold_chain_medicines: { id: string; name: string }[]
  routes: TransportRoute[]
}

// these fields capture purchase needs when local redistribution is insufficient
interface Procurement {
  facility: string
  medicine: string
  quantity: number
  lead_days: number
  explanation: string
}

// these diagnostics make model quality and its limitations visible to operators
interface ModelValidation {
  method: string
  observations: number
  mae: number
  training_mean_baseline_mae: number
  limitations: string
}

// this response shape keeps the display aligned with the dashboard endpoint
export interface Dashboard {
  as_of: string
  summary: Summary
  risks: Risk[]
  expiry: Expiry[]
  transfers: Transfer[]
  transport_constraints: TransportConstraints
  procurement: Procurement[]
  model: { name: string; description: string; validation: ModelValidation }
  // this stays optional so dashboards from older api versions remain usable
  consumption_history?: ConsumptionHistory[]
}

// this records actions needed to reproduce the guest simulation
type SimulationAction =
  | { action: 'scenario'; demand_multiplier: number }
  | { action: 'approve' | 'reject'; transfer_id: string }

// this state is replayed from seeded data for every simulation request
interface SimulationState {
  demand_multiplier: number
  actions: SimulationAction[]
  origin_date?: string
}

// this keeps the browser from submitting replay histories the api cannot accept
const MAX_SIMULATION_ACTIONS = 100

// this keeps each dashboard snapshot paired with its replayable state
interface DashboardSession {
  dashboard: Dashboard
  state: SimulationState
}

// this reads saved replay history so browser reloads resume the same simulation
function readSessionState(): SimulationState {
  try {
    const stored = window.localStorage.getItem('fieldnote.session-state')
    if (!stored) return { demand_multiplier: 1, actions: [] }
    const value = JSON.parse(stored) as Partial<SimulationState>
    if (typeof value.demand_multiplier !== 'number' || !Array.isArray(value.actions)) return { demand_multiplier: 1, actions: [] }
    return {
      demand_multiplier: value.demand_multiplier,
      actions: value.actions,
      ...(typeof value.origin_date === 'string' ? { origin_date: value.origin_date } : {}),
    }
  } catch {
    return { demand_multiplier: 1, actions: [] }
  }
}

// this persists replayable actions only after the server accepts and returns them
function persistSessionState(state: SimulationState): void {
  try {
    window.localStorage.setItem('fieldnote.session-state', JSON.stringify(state))
  } catch {
    return
  }
}

// this preserves api status and validation details for safe recovery choices
class SimulationResponseError extends Error {
  status: number

  // this retains response status for recovery decisions
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// this returns quantities in a readable local format without hiding their units
function number(value: number): string {
  return new Intl.NumberFormat('en').format(value)
}

// this presents server dates consistently even when fixture dates omit a timezone
function date(value: string): string {
  const parsed = new Date(`${value.slice(0, 10)}T12:00:00`)
  return Number.isNaN(parsed.getTime()) ? value : new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(parsed)
}

// this converts backend status codes into concise operator-facing labels
function label(value: string): string {
  return value.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())
}

// this drops malformed history records while keeping older responses safe to display
function normalizeConsumptionHistory(value: unknown): ConsumptionHistory[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): ConsumptionHistory[] => {
    if (!entry || typeof entry !== 'object') return []
    const series = entry as Partial<ConsumptionHistory>
    if (
      typeof series.id !== 'string' ||
      typeof series.facility !== 'string' ||
      typeof series.medicine !== 'string' ||
      typeof series.daily_demand !== 'number' ||
      !Number.isFinite(series.daily_demand) ||
      series.daily_demand < 0
    ) return []
    const observations = Array.isArray(series.observations)
      ? series.observations.flatMap((item): ConsumptionObservation[] => {
        if (!item || typeof item !== 'object') return []
        const observation = item as Partial<ConsumptionObservation>
        if (
          typeof observation.date !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(observation.date) ||
          typeof observation.quantity !== 'number' ||
          !Number.isFinite(observation.quantity) ||
          observation.quantity < 0
        ) return []
        return [{ date: observation.date, quantity: observation.quantity }]
      }).sort((left, right) => left.date.localeCompare(right.date))
      : []
    return [{
      id: series.id,
      facility: series.facility,
      medicine: series.medicine,
      daily_demand: series.daily_demand,
      observations,
    }]
  })
}

// this retrieves the dashboard and reports malformed or unavailable responses
async function getDashboard(): Promise<DashboardSession> {
  const savedState = readSessionState()
  if (savedState.actions.length > 0 && !savedState.origin_date) {
    throw new SimulationResponseError(409, 'Saved demo actions do not include their original simulation date. Reset the demo to start a new session safely; the old decisions will not be replayed.')
  }
  const response = await fetch('/api/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(savedState),
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { detail?: unknown } | null
    const detail = typeof payload?.detail === 'string' ? payload.detail : `Dashboard unavailable (${response.status})`
    throw new SimulationResponseError(response.status, detail)
  }
  return normalizeSession(await response.json())
}

// this validates server dashboard and replay state before rendering it
function normalizeSession(value: unknown): DashboardSession {
  if (!value || typeof value !== 'object') throw new Error('Dashboard response is invalid')
  const data = value as { dashboard?: unknown; state?: unknown }
  if (!data.state || typeof data.state !== 'object' || !data.dashboard || typeof data.dashboard !== 'object') {
    throw new Error('Dashboard session is incomplete')
  }
  const dashboard = data.dashboard as Partial<Dashboard>
  const state = data.state as Partial<SimulationState>
  if (!dashboard.summary || !dashboard.model) throw new Error('Dashboard response is incomplete')
  if (typeof state.demand_multiplier !== 'number' || !Array.isArray(state.actions)) throw new Error('Simulation state is invalid')
  if (state.actions.length > 0 && typeof state.origin_date !== 'string') {
    throw new SimulationResponseError(409, 'The server did not return the original simulation date for saved actions. Reset the demo to start a new session safely.')
  }
  return {
    state: {
      demand_multiplier: state.demand_multiplier,
      actions: state.actions,
      ...(typeof state.origin_date === 'string' ? { origin_date: state.origin_date } : {}),
    },
    dashboard: {
      as_of: typeof dashboard.as_of === 'string' ? dashboard.as_of : '',
      summary: dashboard.summary,
      risks: Array.isArray(dashboard.risks) ? dashboard.risks : [],
      expiry: Array.isArray(dashboard.expiry) ? dashboard.expiry : [],
      transfers: Array.isArray(dashboard.transfers) ? dashboard.transfers : [],
      transport_constraints: {
        cold_chain_medicines: Array.isArray(dashboard.transport_constraints?.cold_chain_medicines)
          ? dashboard.transport_constraints.cold_chain_medicines
          : [],
        routes: Array.isArray(dashboard.transport_constraints?.routes)
          ? dashboard.transport_constraints.routes
          : [],
      },
      procurement: Array.isArray(dashboard.procurement) ? dashboard.procurement : [],
      model: dashboard.model,
      consumption_history: normalizeConsumptionHistory(dashboard.consumption_history),
    },
  }
}

// this shows the current supply picture and keeps consequential actions reviewable
export default function App() {
  const [mode, setMode] = useState<'guest' | 'shared'>('guest')
  const [dashboard, setDashboard] = useState<Dashboard | null>(null)
  const [sessionState, setSessionState] = useState<SimulationState>(() => readSessionState())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [health, setHealth] = useState<'checking' | 'online' | 'offline'>('checking')
  const [busy, setBusy] = useState('')
  const [scenario, setScenario] = useState(1)
  const [selectedConsumptionId, setSelectedConsumptionId] = useState('')
  const [notice, setNotice] = useState('')
  const [conflictRequiresReset, setConflictRequiresReset] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const next = await getDashboard()
      persistSessionState(next.state)
      setSessionState(next.state)
      setDashboard(next.dashboard)
      setConflictRequiresReset(false)
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : 'Unable to load the dashboard')
      setConflictRequiresReset(issue instanceof SimulationResponseError && issue.status === 409)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    fetch('/api/health')
      .then((response) => setHealth(response.ok ? 'online' : 'offline'))
      .catch(() => setHealth('offline'))
  }, [refresh])

  // this posts a guest action and preserves api conflict details for recovery
  async function postAction(state: SimulationState): Promise<DashboardSession> {
    const response = await fetch('/api/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { detail?: unknown } | null
      const detail = typeof payload?.detail === 'string' ? payload.detail : `Action could not be completed (${response.status})`
      throw new SimulationResponseError(response.status, detail)
    }
    return normalizeSession(await response.json())
  }

  // this coordinates action feedback and replaces the view with server state
  async function runAction(key: string, action: SimulationAction | null, success?: string) {
    if (action && sessionState.actions.length >= MAX_SIMULATION_ACTIONS) {
      setError(`This demo has reached its ${MAX_SIMULATION_ACTIONS}-action limit. Reset demo data to start again.`)
      setNotice('')
      return
    }
    if (action && sessionState.actions.length > 0 && !sessionState.origin_date) {
      setError('Saved demo actions are missing their original simulation date. Reset the demo to start a new session safely.')
      setConflictRequiresReset(true)
      setNotice('')
      return
    }
    setBusy(key)
    setError('')
    setNotice('')
    try {
      const nextState = action
        ? { demand_multiplier: action.action === 'scenario' ? action.demand_multiplier : sessionState.demand_multiplier, actions: [...sessionState.actions, action], origin_date: sessionState.origin_date }
        : { demand_multiplier: 1, actions: [] }
      const next = await postAction(nextState)
      persistSessionState(next.state)
      setSessionState(next.state)
      setDashboard(next.dashboard)
      setConflictRequiresReset(false)
      setNotice(success ?? 'Dashboard updated')
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : 'The action could not be completed')
      setConflictRequiresReset(issue instanceof SimulationResponseError && issue.status === 409)
    } finally {
      setBusy('')
    }
  }

  // this starts a fresh server-seeded guest session only after explicit confirmation
  async function resetDemo() {
    if (!window.confirm('Reset the demo to its starting supply data? Saved simulated decisions will be cleared and a new simulation date will be issued.')) return
    setScenario(1)
    await runAction('reset', null, 'Demo reset to starting data.')
  }

  // this asks for explicit operator confirmation before simulated transfer changes
  function confirmTransfer(transfer: Transfer, action: 'approve' | 'reject') {
    const summary = action === 'approve'
      ? `Approve ${number(transfer.quantity)} units of ${transfer.medicine} from ${transfer.source} to ${transfer.destination}? This is a simulated approval; no stock will move.`
      : `Reject the proposed ${transfer.medicine} transfer to ${transfer.destination}? This is a simulated action.`
    if (window.confirm(summary)) {
      void runAction(`${action}-${transfer.id}`, { action, transfer_id: transfer.id },
        action === 'approve' ? 'Transfer simulated as approved. Updated supply outlook is shown below.' : 'Transfer simulated as rejected.')
    }
  }

  const pendingTransfers = dashboard?.transfers.filter((transfer) => ['pending', 'proposed'].includes(transfer.status.toLowerCase())) ?? []
  const consumptionHistory = dashboard?.consumption_history ?? []
  const criticalRiskHistory = consumptionHistory.find((series) =>
    dashboard?.risks.some((risk) => risk.id === series.id && risk.status.toLowerCase() === 'critical'),
  )
  const selectedConsumption = consumptionHistory.find((series) => series.id === selectedConsumptionId)
    ?? criticalRiskHistory
    ?? consumptionHistory[0]
  const highestObservedConsumption = selectedConsumption?.observations.reduce(
    (highest, observation) => Math.max(highest, observation.quantity),
    0,
  ) ?? 0
  const consumptionAxisMaximum = Math.max(1, Math.ceil(highestObservedConsumption / 10) * 10)

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#overview">
          <span className="brand-mark" aria-hidden="true">f</span>
          <span>fieldnote<span className="brand-dot">.</span></span>
        </a>
        {mode === 'guest' && <nav aria-label="Main navigation" className="main-nav">
          <a className="nav-active" href="#overview">Overview</a>
          <a href="#transfers">Transfers <span className="nav-count">{pendingTransfers.length}</span></a>
          <a href="#procurement">Procurement</a>
        </nav>}
        <div className="topbar-meta">
          <nav aria-label="Workspace mode" className="mode-switch">
            <button aria-pressed={mode === 'guest'} onClick={() => setMode('guest')} type="button">Guest demo</button>
            <button aria-pressed={mode === 'shared'} onClick={() => setMode('shared')} type="button">Shared mode</button>
          </nav>
          <span className={`connection connection-${health}`} aria-live="polite"><span className="connection-dot" aria-hidden="true" />{mode === 'shared' ? 'Shared mode' : health === 'checking' ? 'Connecting' : health === 'online' ? 'System live' : 'System offline'}</span>
          <span className="workspace-name">Regional health network</span>
          <button className="avatar" aria-label="RN profile">RN</button>
        </div>
      </header>

      <main id="overview" className="page">
        {mode === 'shared' ? <SharedWorkspace /> : <>
        <div className="notice-strip"><span className="notice-symbol" aria-hidden="true">i</span><span><strong>Guest demo — simulated and unauthenticated.</strong> Changes stay in this browser and do not update the shared scenario or live inventory.</span></div>

        <section className="page-heading" aria-labelledby="page-title">
          <div>
            <p className="eyebrow">SUPPLY OPERATIONS <span>/</span> REGIONAL OVERVIEW</p>
            <h1 id="page-title">Medicine supply, <em>in view.</em></h1>
            <p className="page-subtitle">A clearer picture of what is needed, where it is needed, and what can move.</p>
          </div>
          <div className="heading-actions">
            <span className="updated" aria-live="polite">{loading ? 'Updating supply data…' : dashboard ? `Updated ${date(dashboard.as_of)}` : 'Checking latest data'}</span>
            <button className="button button-secondary" onClick={() => void refresh()} disabled={loading || Boolean(busy)} aria-busy={loading}>
              <span aria-hidden="true" className={loading ? 'refresh-icon spinning' : 'refresh-icon'}>↻</span> {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </section>

        {error && <div className="alert alert-error" role="alert"><span><strong>Could not update supply data.</strong> {error}</span><button onClick={() => void refresh()}>Try again</button>{conflictRequiresReset && mode === 'guest' && <button onClick={() => void resetDemo()}>Reset demo and start a new session</button>}</div>}
        {notice && <div className="alert alert-success" role="status"><span>{notice}</span><button aria-label="Dismiss message" onClick={() => setNotice('')}>Dismiss</button></div>}

        {loading && !dashboard ? <div className="loading-state" role="status"><span className="loader" />Loading the latest supply picture…</div> : dashboard ? <>
          <section className="metric-grid" aria-label="Network at a glance">
            <article className="metric-card"><div className="metric-label">FACILITIES MONITORED <span className="metric-icon">⌂</span></div><div className="metric-value">{number(dashboard.summary.facilities)}</div><div className="metric-caption">Across the regional network</div></article>
            <article className="metric-card"><div className="metric-label">MEDICINES TRACKED <span className="metric-icon">＋</span></div><div className="metric-value">{number(dashboard.summary.medicines)}</div><div className="metric-caption">Essential items in the model</div></article>
            <article className="metric-card metric-critical"><div className="metric-label">CRITICAL STOCKOUTS <span className="status-marker marker-red" aria-hidden="true" /></div><div className="metric-value">{number(dashboard.summary.critical)}</div><div className="metric-caption">Needs attention first</div></article>
            <article className="metric-card"><div className="metric-label">UNITS AT EXPIRY RISK <span className="status-marker marker-amber" aria-hidden="true" /></div><div className="metric-value">{number(dashboard.summary.expiring_units)}</div><div className="metric-caption">Potential to redistribute</div></article>
          </section>

          <section className="primary-grid">
            <article className="panel risk-panel" aria-labelledby="risk-title">
              <div className="panel-heading">
                <div><p className="eyebrow">NEEDS ATTENTION</p><h2 id="risk-title">Stockout watch</h2><p className="panel-description">Facilities most likely to run short, based on current daily demand.</p></div>
                <a className="text-link" href="#procurement">View procurement <span aria-hidden="true">↗</span></a>
              </div>
              <div className="table-wrap" role="region" aria-label="Stockout risk table" tabIndex={0}>
                <table>
                  <thead><tr><th scope="col">FACILITY / MEDICINE</th><th scope="col">ON HAND</th><th scope="col">DAILY USE</th><th scope="col">COVER</th><th scope="col">STOCKOUT</th><th scope="col">PRIORITY</th></tr></thead>
                  <tbody>{dashboard.risks.map((risk) => <tr key={risk.id}>
                    <td><strong>{risk.facility}</strong><span className="cell-sub">{risk.medicine}</span><span className="risk-explanation">{risk.explanation}</span></td>
                    <td>{number(risk.stock)}<span className="cell-sub">units</span></td>
                    <td>{number(risk.daily_demand)}<span className="cell-sub">units / day</span></td>
                    <td><span className={`cover-badge ${risk.days_left <= 3 ? 'cover-critical' : risk.days_left <= 7 ? 'cover-warning' : ''}`}>{risk.days_left} days</span></td>
                    <td>{date(risk.stockout_date)}</td>
                    <td><span className={`priority priority-${risk.status.toLowerCase()}`}><span className="priority-dot" />{label(risk.status)}</span></td>
                  </tr>)}</tbody>
                </table>
                {dashboard.risks.length === 0 && <p className="empty-state">No active stockout risks in this view.</p>}
              </div>
            </article>

            <aside className="scenario-panel" aria-labelledby="scenario-title">
              <div className="scenario-top"><span className="scenario-icon" aria-hidden="true">↗</span><span className="scenario-label">PLANNING TOOL</span></div>
              <h2 id="scenario-title">Pressure-test demand</h2>
              <p>See how a change in demand could affect projected stock cover across the network.</p>
              <label className="scenario-control" htmlFor="demand-range"><span>Demand change</span><strong>{scenario > 1 ? '+' : ''}{Math.round((scenario - 1) * 100)}%</strong></label>
              <input id="demand-range" type="range" min="0.8" max="1.8" step="0.1" value={scenario} onChange={(event) => setScenario(Number(event.target.value))} aria-describedby="scenario-hint" />
              <div className="range-labels"><span>−20%</span><span>Baseline</span><span>+80%</span></div>
              <p id="scenario-hint" className="scenario-hint">Adjust the slider, then run a scenario to update the stockout outlook.</p>
              <button className="button button-light button-full" disabled={Boolean(busy)} onClick={() => void runAction('scenario', { action: 'scenario', demand_multiplier: scenario }, `Demand scenario at ${scenario.toFixed(1)}× applied.`)}>{busy === 'scenario' ? 'Running scenario…' : 'Run demand scenario'} <span aria-hidden="true">→</span></button>
              <button className="reset-button" disabled={Boolean(busy)} onClick={() => void resetDemo()}>Reset demo data</button>
            </aside>
          </section>

          <section className="panel consumption-panel" aria-labelledby="consumption-title">
            <div className="panel-heading consumption-heading">
              <div>
                <p className="eyebrow">GENERATED HISTORY</p>
                <h2 id="consumption-title">Consumption history</h2>
                <p className="panel-description consumption-method-note">Most recent 14 days · held-out observations. These generated values are simulated, not live facility data or model-training input. The seven-day average estimate comes from the model trained on the preceding 70 days. Demand scenarios scale that estimate only; history stays unchanged.</p>
              </div>
              {consumptionHistory.length > 0 && <div className="consumption-select">
                <label htmlFor="consumption-series">Facility and medicine</label>
                <select
                  id="consumption-series"
                  value={selectedConsumption?.id ?? ''}
                  onChange={(event) => setSelectedConsumptionId(event.target.value)}
                >
                  {consumptionHistory.map((series) => <option key={series.id} value={series.id}>{series.facility} — {series.medicine}</option>)}
                </select>
              </div>}
            </div>
            {selectedConsumption ? <>
              <div className="consumption-legend" role="group" aria-label="Consumption history legend">
                <span><span className="consumption-key history-key" aria-hidden="true" />Historical simulated consumption</span>
                <span><span className="consumption-key forecast-key" aria-hidden="true" />Seven-day average forecast summary</span>
              </div>
              <div className="consumption-content">
                {selectedConsumption.observations.length > 0 ? <figure className="consumption-chart-wrap">
                  <div className="consumption-axis-title">Units per day</div>
                  <div className="consumption-chart-row">
                    <div className="consumption-y-axis" aria-hidden="true">
                      <span>{number(consumptionAxisMaximum)}</span>
                      <span>{number(Math.ceil(consumptionAxisMaximum / 2))}</span>
                      <span>0</span>
                    </div>
                    <div className="consumption-scroll" role="group" tabIndex={0} aria-label="Scrollable historical consumption chart">
                      <div
                        className="consumption-plot"
                        role="img"
                        aria-label={`Generated simulated held-out consumption for ${selectedConsumption.facility}, ${selectedConsumption.medicine}: ${selectedConsumption.observations.length} historical daily values from ${date(selectedConsumption.observations[0].date)} to ${date(selectedConsumption.observations[selectedConsumption.observations.length - 1].date)}, measured in units per day.`}
                      >
                        <div className="consumption-bars" aria-hidden="true">
                          {selectedConsumption.observations.map((observation) => {
                            const barHeight = observation.quantity === 0
                              ? 0
                              : Math.max(3, (observation.quantity / consumptionAxisMaximum) * 100)
                            return <div className="consumption-bar-slot" key={observation.date}>
                              <span className="consumption-bar-value">{number(observation.quantity)}</span>
                              <span className="consumption-bar-track"><span className="consumption-bar" style={{ height: `${barHeight}%` }} /></span>
                              <span className="consumption-date">{date(observation.date)}</span>
                            </div>
                          })}
                        </div>
                      </div>
                    </div>
                  </div>
                  <figcaption>Historical dates shown oldest to newest; each bar is a generated daily observation.</figcaption>
                </figure> : <p className="empty-state consumption-empty">No historical observations are available for this series yet.</p>}
                <aside className="consumption-forecast" aria-label="Seven-day average forecast">
                  <span className="forecast-label">Seven-day average forecast</span>
                  <strong className="forecast-value">{number(selectedConsumption.daily_demand)} <span>units per day</span></strong>
                  <p>Seven-day average estimate from the model trained on the preceding 70 days. Scenarios scale this estimate only; held-out historical observations remain unchanged. This is one summary value, not a daily forecast series or confidence interval.</p>
                </aside>
              </div>
              {selectedConsumption.observations.length > 0 && <details className="consumption-details">
                <summary>View historical values in a table</summary>
                <div className="consumption-table-wrap">
                  <table aria-label="Historical consumption values">
                    <thead><tr><th scope="col">Date</th><th scope="col">Historical quantity (units per day)</th></tr></thead>
                    <tbody>{selectedConsumption.observations.map((observation) => <tr key={observation.date}>
                      <td>{date(observation.date)}</td><td>{number(observation.quantity)}</td>
                    </tr>)}</tbody>
                  </table>
                </div>
              </details>}
            </> : <p className="empty-state consumption-empty">No historical consumption data is available yet. Older dashboard responses may not include this section.</p>}
          </section>

          <section className="lower-grid">
            <article className="panel transfers-panel" id="transfers" aria-labelledby="transfers-title">
              <div className="panel-heading compact-heading"><div><p className="eyebrow">REDISTRIBUTION</p><h2 id="transfers-title">Transfer proposals <span className="heading-count">{pendingTransfers.length}</span></h2></div><span className="panel-aside">Reviewed before action</span></div>
              <div className="transfer-list">{dashboard.transfers.map((transfer) => {
                const pending = ['pending', 'proposed'].includes(transfer.status.toLowerCase())
                const route = dashboard.transport_constraints.routes.find(
                  (candidate) => candidate.source === transfer.source && candidate.destination === transfer.destination,
                )
                const coldChainRequired = dashboard.transport_constraints.cold_chain_medicines.some(
                  (medicine) => medicine.name === transfer.medicine,
                )
                return <article className="transfer-card" key={transfer.id}>
                  <div className="transfer-main">
                    <div className="transfer-route"><span>{transfer.source}</span><span aria-label="to" className="route-arrow">→</span><strong>{transfer.destination}</strong></div>
                    <div className="transfer-item">{transfer.medicine} <span>·</span> {number(transfer.quantity)} units</div>
                    <p className="transfer-explanation">{transfer.explanation}</p>
                    <div className="transfer-meta"><span>Arrives in <strong>{transfer.arrival_days} days</strong></span><span>Lot {transfer.lot}</span><span>Expires {date(transfer.expires_on)}</span></div>
                    <div className="transfer-constraints" role="group" aria-label={`Transport constraints for ${transfer.medicine} to ${transfer.destination}`}>
                      <strong>Transport constraints</strong>
                      <span>Cold-chain requirement: {coldChainRequired ? 'Required' : 'Not required'}</span>
                      <span>Route cold-chain capability: {route ? route.cold_chain_available ? 'Available' : 'Unavailable' : 'Unavailable'}</span>
                      {route && <span>Capacity remaining after pending and in-transit reservations: {number(route.remaining_units)} of {number(route.capacity_units)} units ({number(route.committed_units)} committed).</span>}
                    </div>
                  </div>
                  <div className="transfer-action">
                    {pending ? <><button className="button button-approve" onClick={() => confirmTransfer(transfer, 'approve')} disabled={Boolean(busy)} aria-label={`Approve transfer of ${transfer.medicine} to ${transfer.destination}`}>{busy === `approve-${transfer.id}` ? 'Saving…' : 'Approve'}</button><button className="reject-button" onClick={() => confirmTransfer(transfer, 'reject')} disabled={Boolean(busy)} aria-label={`Reject transfer of ${transfer.medicine} to ${transfer.destination}`}>{busy === `reject-${transfer.id}` ? 'Saving…' : 'Reject'}</button></> : <span className={`priority priority-${transfer.status.toLowerCase()}`}><span className="priority-dot" />{label(transfer.status)}</span>}
                  </div>
                </article>
              })}</div>
              {dashboard.transfers.length === 0 && <p className="empty-state">No transfer proposals to review.</p>}
              <p className="simulation-footnote">Approvals are simulated for demonstration only. No physical stock movement is initiated.</p>
            </article>

            <article className="panel expiry-panel" aria-labelledby="expiry-title">
              <div className="panel-heading compact-heading"><div><p className="eyebrow">USE IT WELL</p><h2 id="expiry-title">Expiry watch</h2></div><span className="icon-expiry" aria-hidden="true">◷</span></div>
              <p className="panel-description">Stock that may expire before local demand can use it.</p>
              <div className="expiry-list">{dashboard.expiry.map((item, index) => <div className="expiry-item" key={`${item.lot}-${item.facility}-${index}`}>
                <span className="expiry-mark" aria-hidden="true">!</span><div className="expiry-copy"><strong>{item.medicine}</strong><span>{item.facility} · Lot {item.lot}</span></div><div className="expiry-quantity"><strong>{number(item.at_risk)}</strong><span>units · {date(item.expires_on)}</span></div>
              </div>)}</div>
              {dashboard.expiry.length === 0 && <p className="empty-state">No lots currently flagged for expiry risk.</p>}
            </article>
          </section>

          <section className="bottom-grid">
            <article className="panel procurement-panel" id="procurement" aria-labelledby="procurement-title">
              <div className="panel-heading compact-heading"><div><p className="eyebrow">FILLING THE GAPS</p><h2 id="procurement-title">Procurement needs</h2></div><a className="text-link" href="#overview">Based on current outlook <span aria-hidden="true">↗</span></a></div>
              <div className="procurement-table-wrap"><table className="procurement-table"><thead><tr><th scope="col">FACILITY</th><th scope="col">MEDICINE</th><th scope="col">SUGGESTED QTY</th><th scope="col">LEAD TIME</th><th scope="col">REASON</th></tr></thead><tbody>{dashboard.procurement.map((need, index) => <tr key={`${need.facility}-${need.medicine}-${index}`}><td><strong>{need.facility}</strong></td><td>{need.medicine}</td><td>{number(need.quantity)} units</td><td>{need.lead_days} days</td><td className="reason-cell">{need.explanation}</td></tr>)}</tbody></table></div>
              {dashboard.procurement.length === 0 && <p className="empty-state">No additional procurement needs identified.</p>}
            </article>
            <aside className="model-card" aria-label="Forecast model information">
              <p className="eyebrow">FORECAST MODEL</p><h2>{dashboard.model.name}</h2><p className="model-description">{dashboard.model.description}</p>
              <div className="validation" role="group" aria-label="Synthetic model holdout evaluation metrics"><span><strong>Synthetic holdout · {number(dashboard.model.validation.observations)} observations</strong><br />{dashboard.model.validation.method}; synthetic holdout MAE: {dashboard.model.validation.mae}; Training-mean baseline MAE: {dashboard.model.validation.training_mean_baseline_mae}.</span></div>
              <p className="model-disclaimer">{dashboard.model.validation.limitations}</p>
            </aside>
          </section>
        </> : <section className="unavailable" aria-labelledby="unavailable-title"><div className="unavailable-mark" aria-hidden="true">!</div><h2 id="unavailable-title">Your supply picture is not available yet</h2><p>We couldn't connect to the dashboard service. Check that the API is running, then try again.</p><button className="button button-primary" onClick={() => void refresh()}>Retry connection</button></section>}

        <footer className="footer"><span>FIELDNOTE <span className="footer-dot">/</span> MEDICINE SUPPLY INTELLIGENCE</span><span>For planning support · Always verify with local teams</span></footer>
        </>}
      </main>
    </div>
  )
}
