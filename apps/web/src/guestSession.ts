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
  days_left: number | null
  stockout_date: string | null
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
export type SimulationAction =
  | { action: 'scenario'; demand_multiplier: number }
  | { action: 'approve' | 'reject'; transfer_id: string }

// this state is replayed from seeded data for every simulation request
export interface SimulationState {
  demand_multiplier: number
  actions: SimulationAction[]
  origin_date?: string
}

// this keeps the browser from submitting replay histories the api cannot accept
export const MAX_SIMULATION_ACTIONS = 100

// this keeps each dashboard snapshot paired with its replayable state
export interface DashboardSession {
  dashboard: Dashboard
  state: SimulationState
}

// this provides one safe shape whenever browser storage cannot be trusted
function emptySimulationState(): SimulationState {
  return { demand_multiplier: 1, actions: [] }
}

// this identifies plain objects before any nested server or storage fields are read
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// this rejects invalid numeric values before they reach charts or formatted metrics
function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

// this keeps persisted and returned scenarios within the server's accepted range
function isDemandMultiplier(value: unknown): value is number {
  return isNonNegativeNumber(value) && value >= 0.25 && value <= 3
}

// this accepts only calendar dates that the simulation api can replay
function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

// this accepts only the action variants the guest api can replay
function isSimulationAction(value: unknown): value is SimulationAction {
  if (!isRecord(value)) return false
  if (value.action === 'scenario') return isDemandMultiplier(value.demand_multiplier)
  return (value.action === 'approve' || value.action === 'reject') &&
    typeof value.transfer_id === 'string' &&
    value.transfer_id.length <= 24 &&
    /^TR-[0-9]{4,}$/.test(value.transfer_id)
}

// this prevents malformed action arrays from being replayed from persisted state
function isSimulationActionList(value: unknown): value is SimulationAction[] {
  return Array.isArray(value) && value.length <= MAX_SIMULATION_ACTIONS && value.every(isSimulationAction)
}

// this ensures the explicit multiplier agrees with replayed scenario history
function hasConsistentDemandMultiplier(multiplier: number, actions: SimulationAction[]): boolean {
  let current = 1
  for (const action of actions) {
    if (action.action === 'scenario') current = action.demand_multiplier
  }
  return current === multiplier
}

// this reads saved replay history so browser reloads resume only valid guest state
export function readSessionState(): SimulationState {
  let stored: string | null
  try {
    stored = window.localStorage.getItem('fieldnote.session-state')
  } catch {
    throw new SimulationResponseError(409, 'Saved demo state could not be read. Reset the demo to start a new session safely; saved decisions were not discarded.')
  }
  if (stored === null) return emptySimulationState()
  try {
    const value: unknown = JSON.parse(stored)
    if (
      !isRecord(value) ||
      !isDemandMultiplier(value.demand_multiplier) ||
      !isSimulationActionList(value.actions) ||
      !hasConsistentDemandMultiplier(value.demand_multiplier, value.actions) ||
      (value.origin_date !== undefined && !isIsoDate(value.origin_date))
    ) {
      throw new Error('Saved state does not match the supported replay format')
    }
    return {
      demand_multiplier: value.demand_multiplier,
      actions: value.actions,
      ...(typeof value.origin_date === 'string' ? { origin_date: value.origin_date } : {}),
    }
  } catch {
    throw new SimulationResponseError(409, 'Saved demo state is invalid and was not replayed. Reset the demo to start a new session; saved decisions have been left intact.')
  }
}

// this persists replayable actions only after the server accepts and returns them
export function persistSessionState(state: SimulationState): void {
  try {
    window.localStorage.setItem('fieldnote.session-state', JSON.stringify(state))
  } catch {
    return
  }
}

// this preserves api status and validation details for safe recovery choices
export class SimulationResponseError extends Error {
  status: number

  // this retains response status for recovery decisions
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// this converts one structurally valid history response into displayable records
function normalizeConsumptionSeries(entry: unknown): ConsumptionHistory | null {
  if (!isRecord(entry)) return null
  if (
    typeof entry.id !== 'string' ||
    typeof entry.facility !== 'string' ||
    typeof entry.medicine !== 'string' ||
    !isNonNegativeNumber(entry.daily_demand) ||
    !Array.isArray(entry.observations)
  ) return null
  const observations: ConsumptionObservation[] = []
  for (const item of entry.observations) {
    if (!isRecord(item) || !isIsoDate(item.date) || !isNonNegativeNumber(item.quantity)) return null
    observations.push({ date: item.date, quantity: item.quantity })
  }
  return {
    id: entry.id,
    facility: entry.facility,
    medicine: entry.medicine,
    daily_demand: entry.daily_demand,
    observations: observations.sort((left, right) => left.date.localeCompare(right.date)),
  }
}

// this preserves absent legacy history while rejecting malformed returned history
function normalizeConsumptionHistory(value: unknown): ConsumptionHistory[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('Dashboard response has invalid consumption history')
  return value.map((entry, index) => {
    const series = normalizeConsumptionSeries(entry)
    if (!series) throw new Error(`Dashboard response has invalid consumption history record ${index + 1}`)
    return series
  })
}

// this converts summary totals into finite nonnegative values before rendering
function normalizeSummary(value: unknown): Summary | null {
  if (!isRecord(value)) return null
  if (
    !isNonNegativeNumber(value.facilities) ||
    !isNonNegativeNumber(value.medicines) ||
    !isNonNegativeNumber(value.critical) ||
    !isNonNegativeNumber(value.expiring_units)
  ) return null
  return {
    facilities: value.facilities,
    medicines: value.medicines,
    critical: value.critical,
    expiring_units: value.expiring_units,
  }
}

// this keeps malformed risk rows out of the dashboard tables
function normalizeRisk(value: unknown): Risk | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.facility !== 'string' ||
    typeof value.medicine !== 'string' ||
    !isNonNegativeNumber(value.stock) ||
    !isNonNegativeNumber(value.daily_demand) ||
    (value.days_left !== null && !isNonNegativeNumber(value.days_left)) ||
    (value.stockout_date !== null && !isIsoDate(value.stockout_date)) ||
    typeof value.status !== 'string' ||
    typeof value.explanation !== 'string'
  ) return null
  return {
    id: value.id,
    facility: value.facility,
    medicine: value.medicine,
    stock: value.stock,
    daily_demand: value.daily_demand,
    days_left: value.days_left,
    stockout_date: value.stockout_date,
    status: value.status,
    explanation: value.explanation,
  }
}

// this keeps malformed expiry rows out of the dashboard tables
function normalizeExpiry(value: unknown): Expiry | null {
  if (!isRecord(value)) return null
  if (
    typeof value.facility !== 'string' ||
    typeof value.medicine !== 'string' ||
    typeof value.lot !== 'string' ||
    !isIsoDate(value.expires_on) ||
    !isNonNegativeNumber(value.at_risk)
  ) return null
  return {
    facility: value.facility,
    medicine: value.medicine,
    lot: value.lot,
    expires_on: value.expires_on,
    at_risk: value.at_risk,
  }
}

// this keeps malformed transfer rows from breaking simulated action controls
function normalizeTransfer(value: unknown): Transfer | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.medicine !== 'string' ||
    typeof value.source !== 'string' ||
    typeof value.destination !== 'string' ||
    !isNonNegativeNumber(value.quantity) ||
    !isNonNegativeNumber(value.arrival_days) ||
    typeof value.lot !== 'string' ||
    !isIsoDate(value.expires_on) ||
    typeof value.status !== 'string' ||
    typeof value.explanation !== 'string'
  ) return null
  return {
    id: value.id,
    medicine: value.medicine,
    source: value.source,
    destination: value.destination,
    quantity: value.quantity,
    arrival_days: value.arrival_days,
    lot: value.lot,
    expires_on: value.expires_on,
    status: value.status,
    explanation: value.explanation,
  }
}

// this keeps malformed transport routes from reaching cold chain summaries
function normalizeTransportRoute(value: unknown): TransportRoute | null {
  if (!isRecord(value)) return null
  if (
    typeof value.source !== 'string' ||
    typeof value.destination !== 'string' ||
    !isNonNegativeNumber(value.arrival_days) ||
    typeof value.cold_chain_available !== 'boolean' ||
    !isNonNegativeNumber(value.capacity_units) ||
    !isNonNegativeNumber(value.committed_units) ||
    !isNonNegativeNumber(value.remaining_units) ||
    typeof value.explanation !== 'string'
  ) return null
  return {
    source: value.source,
    destination: value.destination,
    arrival_days: value.arrival_days,
    cold_chain_available: value.cold_chain_available,
    capacity_units: value.capacity_units,
    committed_units: value.committed_units,
    remaining_units: value.remaining_units,
    explanation: value.explanation,
  }
}

// this keeps malformed medicine requirements out of transport comparisons
function normalizeColdChainMedicine(value: unknown): { id: string; name: string } | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string') return null
  return { id: value.id, name: value.name }
}

// this keeps malformed procurement recommendations out of operator decisions
function normalizeProcurement(value: unknown): Procurement | null {
  if (!isRecord(value)) return null
  if (
    typeof value.facility !== 'string' ||
    typeof value.medicine !== 'string' ||
    !isNonNegativeNumber(value.quantity) ||
    !isNonNegativeNumber(value.lead_days) ||
    typeof value.explanation !== 'string'
  ) return null
  return {
    facility: value.facility,
    medicine: value.medicine,
    quantity: value.quantity,
    lead_days: value.lead_days,
    explanation: value.explanation,
  }
}

// this keeps malformed model diagnostics from being formatted as valid metrics
function normalizeModel(value: unknown): Dashboard['model'] | null {
  if (!isRecord(value) || !isRecord(value.validation)) return null
  const validation = value.validation
  if (
    typeof value.name !== 'string' ||
    typeof value.description !== 'string' ||
    typeof validation.method !== 'string' ||
    !isNonNegativeNumber(validation.observations) ||
    !isNonNegativeNumber(validation.mae) ||
    !isNonNegativeNumber(validation.training_mean_baseline_mae) ||
    typeof validation.limitations !== 'string'
  ) return null
  return {
    name: value.name,
    description: value.description,
    validation: {
      method: validation.method,
      observations: validation.observations,
      mae: validation.mae,
      training_mean_baseline_mae: validation.training_mean_baseline_mae,
      limitations: validation.limitations,
    },
  }
}

// this rejects malformed required rows rather than presenting a misleading partial dashboard
function normalizeItems<T>(value: unknown, field: string, normalize: (entry: unknown) => T | null): T[] {
  if (!Array.isArray(value)) throw new Error(`Dashboard response has invalid ${field}`)
  return value.map((entry, index) => {
    const item = normalize(entry)
    if (!item) throw new Error(`Dashboard response has invalid ${field} record ${index + 1}`)
    return item
  })
}

// this validates server dashboard and replay state before rendering it
export function normalizeSession(value: unknown): DashboardSession {
  if (!isRecord(value)) throw new Error('Dashboard response is invalid')
  if (!isRecord(value.state) || !isRecord(value.dashboard)) throw new Error('Dashboard session is incomplete')
  const dashboard = value.dashboard
  const state = value.state
  const summary = normalizeSummary(dashboard.summary)
  const model = normalizeModel(dashboard.model)
  if (!summary || !model) throw new Error('Dashboard response is incomplete')
  if (
    !isDemandMultiplier(state.demand_multiplier) ||
    !isSimulationActionList(state.actions) ||
    !hasConsistentDemandMultiplier(state.demand_multiplier, state.actions)
  ) {
    throw new Error('Simulation state is invalid')
  }
  if (state.origin_date !== undefined && !isIsoDate(state.origin_date)) {
    throw new SimulationResponseError(409, 'The server returned an invalid original simulation date. Reset the demo to start a new session safely.')
  }
  if (state.actions.length > 0 && !isIsoDate(state.origin_date)) {
    throw new SimulationResponseError(409, 'The server did not return the original simulation date for saved actions. Reset the demo to start a new session safely.')
  }
  if (!isIsoDate(dashboard.as_of)) throw new Error('Dashboard response has invalid simulation date')
  if (!isRecord(dashboard.transport_constraints)) throw new Error('Dashboard response has invalid transport constraints')
  const constraints = dashboard.transport_constraints
  return {
    state: {
      demand_multiplier: state.demand_multiplier,
      actions: state.actions,
      ...(typeof state.origin_date === 'string' ? { origin_date: state.origin_date } : {}),
    },
    dashboard: {
      as_of: dashboard.as_of,
      summary,
      risks: normalizeItems(dashboard.risks, 'stockout risks', normalizeRisk),
      expiry: normalizeItems(dashboard.expiry, 'expiry risks', normalizeExpiry),
      transfers: normalizeItems(dashboard.transfers, 'transfers', normalizeTransfer),
      transport_constraints: {
        cold_chain_medicines: normalizeItems(constraints.cold_chain_medicines, 'cold-chain medicines', normalizeColdChainMedicine),
        routes: normalizeItems(constraints.routes, 'transport routes', normalizeTransportRoute),
      },
      procurement: normalizeItems(dashboard.procurement, 'procurement recommendations', normalizeProcurement),
      model,
      consumption_history: normalizeConsumptionHistory(dashboard.consumption_history),
    },
  }
}

// this submits guest replay state and converts api failures into recoverable errors
export async function submitSimulation(state: SimulationState, fallbackMessage: string): Promise<DashboardSession> {
  const response = await fetch('/api/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state),
  })
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null)
    const detail = isRecord(payload) && typeof payload.detail === 'string'
      ? payload.detail
      : `${fallbackMessage} (${response.status})`
    throw new SimulationResponseError(response.status, detail)
  }
  const payload: unknown = await response.json().catch(() => null)
  return normalizeSession(payload)
}

// this retrieves the dashboard and preserves the legacy replay reset safeguard
export async function getDashboard(): Promise<DashboardSession> {
  const savedState = readSessionState()
  if (savedState.actions.length > 0 && !savedState.origin_date) {
    throw new SimulationResponseError(409, 'Saved demo actions do not include their original simulation date. Reset the demo to start a new session safely; the old decisions will not be replayed.')
  }
  try {
    return await submitSimulation(savedState, 'Dashboard unavailable')
  } catch (issue) {
    if (issue instanceof SimulationResponseError && issue.status === 422) {
      throw new SimulationResponseError(409, 'The server rejected the saved demo state. Reset the demo to start a new session; saved decisions have been left intact.')
    }
    throw issue
  }
}
