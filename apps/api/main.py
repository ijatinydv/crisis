"""Synthetic medicine supply planning API for local demonstrations."""

from __future__ import annotations

import math
import os
import sqlite3
import tempfile
from contextlib import contextmanager
from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator


FACILITIES = ["Harbor Clinic", "Elm Hospital", "North Center", "South Clinic"]
MEDICINES = [
    ("MED-001", "Amoxicillin 500 mg"),
    ("MED-002", "Oral rehydration salts"),
    ("MED-003", "Insulin human 100 IU/mL"),
    ("MED-004", "Artemether-lumefantrine 20/120 mg"),
]
STOCK_DAYS = [3, 13, 34, 20]
COLD_CHAIN_ROUTES = {
    ("Elm Hospital", "Harbor Clinic"),
    ("Elm Hospital", "South Clinic"),
    ("North Center", "Harbor Clinic"),
    ("North Center", "South Clinic"),
    ("South Clinic", "Harbor Clinic"),
}
STALE_PROPOSAL_PREFIX = "Proposal invalidated after scenario change: "
SIMULATE_BODY_LIMIT_BYTES = 16 * 1024


# this middleware caps simulation payload buffering before application parsing
class SimulationBodyLimitMiddleware:
    # this initializer binds the body gate to the request application
    def __init__(self, app):
        self.app = app

    # this handler counts streamed bytes and rejects oversized simulation requests
    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST" or scope["path"] != "/api/simulate":
            await self.app(scope, receive, send)
            return

        headers = {key.lower(): value for key, value in scope.get("headers", [])}
        content_length = headers.get(b"content-length")
        if content_length:
            try:
                if int(content_length) > SIMULATE_BODY_LIMIT_BYTES:
                    response = JSONResponse(status_code=413, content={"detail": "simulation request body exceeds 16 KB"})
                    await response(scope, receive, send)
                    return
            except ValueError:
                pass

        body = bytearray()
        disconnected = False
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                disconnected = True
                break
            chunk = message.get("body", b"")
            if len(body) + len(chunk) > SIMULATE_BODY_LIMIT_BYTES:
                response = JSONResponse(status_code=413, content={"detail": "simulation request body exceeds 16 KB"})
                await response(scope, receive, send)
                return
            body.extend(chunk)
            if not message.get("more_body", False):
                break

        replay_pending = True

        # this receiver supplies only the bounded body already checked above
        async def replay_receive():
            nonlocal replay_pending
            if replay_pending:
                replay_pending = False
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            if disconnected:
                return {"type": "http.disconnect"}
            return await receive()

        await self.app(scope, replay_receive, send)


# this action records a scenario change in chronological replay history
class ScenarioAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["scenario"]
    demand_multiplier: Annotated[float, Field(ge=0.25, le=3.0)]


# this action records an exact proposal decision for deterministic replay
class TransferAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["approve", "reject"]
    transfer_id: Annotated[str, Field(pattern=r"^TR-[0-9]{4,}$", max_length=24)]


# this state bounds client-owned history while keeping the current scenario explicit
class SimulationState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    demand_multiplier: Annotated[float, Field(ge=0.25, le=3.0)] = 1.0
    actions: list[ScenarioAction | TransferAction] = Field(default_factory=list, max_length=100)
    origin_date: date | None = None

    # this validator fixes empty legacy states while rejecting dates beyond the present
    @model_validator(mode="after")
    def validate_multiplier_history(self):
        current = 1.0
        for action in self.actions:
            if isinstance(action, ScenarioAction):
                current = action.demand_multiplier
        if current != self.demand_multiplier:
            raise ValueError("demand_multiplier must match the latest scenario action")
        if self.origin_date is None and not self.actions:
            self.origin_date = date.today()
        if self.origin_date is not None and self.origin_date > date.today():
            raise ValueError("origin_date cannot be in the future")
        return self


# this startup check prevents Vercel from silently serving a non-ML fallback
def require_trained_forecaster() -> None:
    try:
        from sklearn.ensemble import RandomForestRegressor
    except ImportError as exc:
        raise RuntimeError("scikit-learn is required for the Vercel shortage forecaster") from exc
    if RandomForestRegressor is None:
        raise RuntimeError("scikit-learn is required for the Vercel shortage forecaster")


# this app factory configures the stateless replay service for local and serverless requests
def create_app() -> FastAPI:
    if os.getenv("VERCEL") == "1":
        require_trained_forecaster()
    app = FastAPI(title="Medicine Supply Intelligence API", version="1.0.0")
    app.add_middleware(SimulationBodyLimitMiddleware)

    # this middleware rejects cross-origin writes while preserving Vercel's external HTTPS origin
    @app.middleware("http")
    async def same_origin_mutations(request: Request, call_next):
        if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
            origin = request.headers.get("origin")
            host = request.headers.get("host")
            parsed_origin = urlsplit(origin) if origin else None
            expected_scheme = "https" if app.state.vercel else request.url.scheme
            if not parsed_origin or parsed_origin.path or parsed_origin.query or parsed_origin.fragment or not host or parsed_origin.netloc.lower() != host.lower() or parsed_origin.scheme != expected_scheme:
                return JSONResponse(status_code=403, content={"detail": "mutations require a same-origin Origin header"})
        return await call_next(request)
    app.state.vercel = os.getenv("VERCEL") == "1"

    from apps.api.shared import router as shared_router

    app.include_router(shared_router)

    # this endpoint gives deployment checks a minimal non-sensitive readiness signal
    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    # this endpoint validates and replays browser-owned state against a fresh simulation database
    @app.post("/api/simulate")
    def simulate(payload: SimulationState):
        if payload.actions and payload.origin_date is None:
            raise HTTPException(
                status_code=409,
                detail="saved actions have no origin_date and cannot be replayed safely; reset the simulation and start a new session",
            )
        with simulation_database(origin_date=payload.origin_date) as db:
            replay_actions(db, payload)
            create_proposals(db)
            dashboard = build_dashboard(db)
            return {
                "dashboard": dashboard,
                "state": payload.model_dump(mode="json"),
                "consumption_history": build_consumption_history(db, dashboard["risks"]),
            }

    return app


# this helper opens a configured sqlite connection and ensures parent folders exist
def connect(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path, timeout=10, isolation_level="DEFERRED")
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


# this context creates disposable sqlite state anchored to a reproducible simulation date
@contextmanager
def simulation_database(*, origin_date: date | None = None):
    with tempfile.TemporaryDirectory(prefix="medsupply-") as temporary:
        path = Path(temporary) / "simulation.sqlite3"
        initialize_database(path, origin_date=origin_date)
        with open_database(path) as db:
            yield db


# this helper reapplies validated client events to a fresh deterministic simulation
def replay_actions(db: sqlite3.Connection, state: SimulationState) -> None:
    create_proposals(db)
    for action in state.actions:
        if isinstance(action, ScenarioAction):
            db.execute("UPDATE settings SET value=? WHERE key='demand_multiplier'", (str(action.demand_multiplier),))
            invalidate_stale_proposals(db)
            create_proposals(db)
            continue
        with db:
            transfer = get_pending_transfer(db, action.transfer_id)
            if action.action == "approve":
                validate_transfer(db, transfer)
                changed = db.execute(
                    "UPDATE inventory SET quantity=quantity-? WHERE facility=? AND lot_id=? AND quantity>=?",
                    (transfer["quantity"], transfer["source"], transfer["lot_id"], transfer["quantity"]),
                )
                if changed.rowcount != 1:
                    raise HTTPException(status_code=409, detail="the exact donor lot no longer has the proposed quantity")
                db.execute("UPDATE transfers SET status='in_transit' WHERE id=?", (action.transfer_id,))
            else:
                db.execute("UPDATE transfers SET status='rejected' WHERE id=?", (action.transfer_id,))
        create_proposals(db)


# this helper releases route and stock reservations when a scenario makes proposals unsafe
def invalidate_stale_proposals(db: sqlite3.Connection) -> None:
    pending = db.execute("SELECT * FROM transfers WHERE status='pending' ORDER BY id").fetchall()
    for transfer in pending:
        try:
            validate_transfer(db, transfer)
        except HTTPException as exc:
            db.execute(
                "UPDATE transfers SET status='rejected', explanation=? WHERE id=? AND status='pending'",
                (f"{STALE_PROPOSAL_PREFIX}{exc.detail}", transfer["id"]),
            )


# this wrapper closes sqlite connections after their transaction scopes complete
@contextmanager
def open_database(path: Path):
    connection = connect(path)
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


# this helper keeps every projection on the signed session timeline
def simulation_date(db: sqlite3.Connection) -> date:
    return date.fromisoformat(db.execute("SELECT value FROM settings WHERE key='as_of'").fetchone()[0])


# this initializer seeds handling requirements and route limits for repeatable transfer decisions
def initialize_database(path: Path, reset: bool = False, *, origin_date: date | None = None) -> None:
    with open_database(path) as db:
        if reset:
            db.executescript("DROP TABLE IF EXISTS transfers; DROP TABLE IF EXISTS procurement_orders; DROP TABLE IF EXISTS inventory; DROP TABLE IF EXISTS lots; DROP TABLE IF EXISTS demand; DROP TABLE IF EXISTS routes; DROP TABLE IF EXISTS settings; DROP TABLE IF EXISTS medicines; DROP TABLE IF EXISTS facilities;")
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS facilities (name TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS medicines (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_daily REAL NOT NULL, cold_chain_required INTEGER NOT NULL DEFAULT 0 CHECK(cold_chain_required IN (0,1)));
            CREATE TABLE IF NOT EXISTS lots (id TEXT PRIMARY KEY, medicine_id TEXT NOT NULL REFERENCES medicines(id), expires_on TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS inventory (facility TEXT NOT NULL REFERENCES facilities(name), lot_id TEXT NOT NULL REFERENCES lots(id), quantity INTEGER NOT NULL CHECK(quantity >= 0), PRIMARY KEY(facility, lot_id));
            CREATE TABLE IF NOT EXISTS demand (facility TEXT NOT NULL, medicine_id TEXT NOT NULL, day TEXT NOT NULL, quantity REAL NOT NULL, PRIMARY KEY(facility, medicine_id, day));
            CREATE TABLE IF NOT EXISTS routes (source TEXT NOT NULL, destination TEXT NOT NULL, arrival_days INTEGER NOT NULL, cold_chain_available INTEGER NOT NULL DEFAULT 0 CHECK(cold_chain_available IN (0,1)), capacity_units INTEGER NOT NULL DEFAULT 120 CHECK(capacity_units > 0), PRIMARY KEY(source, destination));
            CREATE TABLE IF NOT EXISTS transfers (id TEXT PRIMARY KEY, medicine_id TEXT NOT NULL, source TEXT NOT NULL, destination TEXT NOT NULL, lot_id TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity > 0), arrival_days INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','in_transit','rejected')), explanation TEXT NOT NULL, created_on TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS procurement_orders (id TEXT PRIMARY KEY, facility TEXT NOT NULL, medicine_id TEXT NOT NULL, quantity INTEGER NOT NULL, lead_days INTEGER NOT NULL, status TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            """
        )
        medicine_columns = {row["name"] for row in db.execute("PRAGMA table_info(medicines)")}
        if "cold_chain_required" not in medicine_columns:
            db.execute("ALTER TABLE medicines ADD COLUMN cold_chain_required INTEGER NOT NULL DEFAULT 0 CHECK(cold_chain_required IN (0,1))")
            db.execute("UPDATE medicines SET cold_chain_required=1 WHERE id='MED-003'")
        route_columns = {row["name"] for row in db.execute("PRAGMA table_info(routes)")}
        if "cold_chain_available" not in route_columns:
            db.execute("ALTER TABLE routes ADD COLUMN cold_chain_available INTEGER NOT NULL DEFAULT 0 CHECK(cold_chain_available IN (0,1))")
            db.executemany("UPDATE routes SET cold_chain_available=1 WHERE source=? AND destination=?", sorted(COLD_CHAIN_ROUTES))
        if "capacity_units" not in route_columns:
            db.execute("ALTER TABLE routes ADD COLUMN capacity_units INTEGER NOT NULL DEFAULT 120 CHECK(capacity_units > 0)")
        if db.execute("SELECT COUNT(*) FROM facilities").fetchone()[0]:
            return
        today = origin_date or date.today()
        db.executemany("INSERT INTO facilities(name) VALUES (?)", [(facility,) for facility in FACILITIES])
        db.executemany(
            "INSERT INTO medicines(id, name, base_daily, cold_chain_required) VALUES (?, ?, ?, ?)",
            [(medicine_id, name, base, int(medicine_id == "MED-003")) for (medicine_id, name), base in zip(MEDICINES, (18, 12, 8, 10))],
        )
        for source in FACILITIES:
            for destination in FACILITIES:
                if source != destination:
                    distance = (FACILITIES.index(source) + FACILITIES.index(destination)) % 3 + 1
                    cold_chain = int((source, destination) in COLD_CHAIN_ROUTES)
                    capacity = 75 + ((FACILITIES.index(source) + FACILITIES.index(destination)) % 4) * 25
                    db.execute("INSERT INTO routes(source, destination, arrival_days, cold_chain_available, capacity_units) VALUES (?, ?, ?, ?, ?)", (source, destination, distance, cold_chain, capacity))
        for facility_index, facility in enumerate(FACILITIES):
            for medicine_index, (medicine_id, _) in enumerate(MEDICINES):
                lot_id = f"LOT-{facility_index + 1:02d}-{medicine_index + 1:02d}"
                expiry_days = (18 if facility_index == 2 and medicine_index == 0 else 45 + ((facility_index + medicine_index) % 4) * 20)
                db.execute("INSERT INTO lots VALUES (?, ?, ?)", (lot_id, medicine_id, (today + timedelta(days=expiry_days)).isoformat()))
                base = (18, 12, 8, 10)[medicine_index]
                daily = base * (0.75 + medicine_index * 0.05 + facility_index * 0.03)
                quantity = max(0, round(daily * STOCK_DAYS[facility_index]))
                if facility_index == 2 and medicine_index == 0:
                    quantity += 180
                db.execute("INSERT INTO inventory VALUES (?, ?, ?)", (facility, lot_id, quantity))
                for day_offset in range(84):
                    day = today - timedelta(days=83 - day_offset)
                    weekday_factor = (1.12, 1.04, 1.02, 1.0, 1.04, 0.91, 0.87)[day.weekday()]
                    wave = 1.0 + 0.08 * math.sin(day_offset / 8 + facility_index + medicine_index)
                    quantity_demand = max(0.1, daily * weekday_factor * wave)
                    db.execute("INSERT INTO demand VALUES (?, ?, ?, ?)", (facility, medicine_id, day.isoformat(), quantity_demand))
        db.execute("INSERT INTO settings VALUES ('demand_multiplier', '1.0')")
        db.execute("INSERT INTO settings VALUES ('origin_date', ?)", (today.isoformat(),))
        db.execute("INSERT INTO settings VALUES ('as_of', ?)", (today.isoformat(),))
        for facility_index, facility in enumerate(FACILITIES):
            for medicine_index, (medicine_id, _) in enumerate(MEDICINES):
                lead_days = 9 + ((facility_index + medicine_index * 2) % 8)
                db.execute("INSERT INTO procurement_orders VALUES (?, ?, ?, ?, ?, 'open')", (f"PO-{facility_index + 1:02d}-{medicine_index + 1:02d}", facility, medicine_id, 0, lead_days))


# this helper applies the chosen scenario to cached model predictions
def forecast_demand(db: sqlite3.Connection) -> tuple[dict[tuple[str, str], float], dict[str, object]]:
    rows = tuple((row["facility"], row["medicine_id"], row["day"], float(row["quantity"])) for row in db.execute("SELECT facility, medicine_id, day, quantity FROM demand ORDER BY day"))
    today = simulation_date(db).isoformat()
    base_forecast, model = cached_forecast(rows, today)
    multiplier = float(db.execute("SELECT value FROM settings WHERE key='demand_multiplier'").fetchone()[0])
    report = {**model, "validation": dict(model["validation"])}
    return {key: value * multiplier for key, value in base_forecast}, report


# this helper exposes source demand separately from scenario-adjusted forecasts
def build_consumption_history(db: sqlite3.Connection, risks: list[dict[str, object]]) -> list[dict[str, object]]:
    rows = db.execute(
        """
        WITH ranked_demand AS (
            SELECT facility, medicine_id, day, quantity,
                   ROW_NUMBER() OVER (PARTITION BY facility, medicine_id ORDER BY day DESC) AS recency
            FROM demand
            WHERE day <= ?
        )
        SELECT facility, medicine_id, day, quantity
        FROM ranked_demand
        WHERE recency <= 14
        ORDER BY facility, medicine_id, day
        """,
        (simulation_date(db).isoformat(),),
    ).fetchall()
    observations: dict[tuple[str, str], list[dict[str, object]]] = {}
    for row in rows:
        key = (row["facility"], row["medicine_id"])
        observations.setdefault(key, []).append({"date": row["day"], "quantity": round(float(row["quantity"]), 2)})
    medicine_ids = {name: medicine_id for medicine_id, name in MEDICINES}
    return [
        {
            "id": risk["id"],
            "facility": risk["facility"],
            "medicine": risk["medicine"],
            "daily_demand": risk["daily_demand"],
            "observations": observations.get((risk["facility"], medicine_ids[risk["medicine"]]), []),
        }
        for risk in risks
    ]


# this cache reuses trained predictions for identical seeded histories across replay events
@lru_cache(maxsize=4)
def cached_forecast(rows: tuple[tuple[str, str, str, float], ...], today: str) -> tuple[tuple[tuple[tuple[str, str], float], ...], dict[str, object]]:
    days = sorted({row[2] for row in rows})
    cutoff = days[-14]
    series = {(facility, medicine_id): index for index, (facility, medicine_id) in enumerate((f, m[0]) for f in FACILITIES for m in MEDICINES)}
    features = []
    values = []
    heldout = []
    baselines = []
    histories: dict[tuple[str, str], list[float]] = {key: [] for key in series}
    for facility, medicine_id, day, quantity in rows:
        key = (facility, medicine_id)
        day_index = days.index(day)
        feature = [series[key], day_index, date.fromisoformat(day).weekday(), math.sin(day_index / 8), math.cos(day_index / 8)]
        if day < cutoff:
            features.append(feature)
            values.append(quantity)
            histories[key].append(quantity)
        else:
            heldout.append((feature, quantity, key))
            baselines.append(sum(histories[key]) / max(1, len(histories[key])))
    model_name = "scikit-learn random forest"
    limitations = "Synthetic 84-day facility series; 14-day chronological holdout; not validated for operational use."
    try:
        from sklearn.ensemble import RandomForestRegressor

        model = RandomForestRegressor(n_estimators=80, min_samples_leaf=3, random_state=17, n_jobs=1)
        model.fit(features, values)
        heldout_predictions = model.predict([item[0] for item in heldout])
        future_features = [[series[key], len(days) + offset, (date.fromisoformat(today) + timedelta(days=offset)).weekday(), math.sin((len(days) + offset) / 8), math.cos((len(days) + offset) / 8)] for key in series for offset in range(1, 8)]
        future_predictions = model.predict(future_features)
    except ImportError as exc:
        if os.getenv("VERCEL") == "1":
            raise RuntimeError("scikit-learn is required for the Vercel shortage forecaster") from exc
        model_name = "deterministic linear trend fallback (scikit-learn unavailable)"
        heldout_predictions = [0.0] * len(heldout)
        future_predictions = []
        for key in series:
            values_for_series = histories[key]
            mean_x = (len(values_for_series) - 1) / 2
            mean_y = sum(values_for_series) / len(values_for_series)
            denominator = sum((index - mean_x) ** 2 for index in range(len(values_for_series))) or 1
            slope = sum((index - mean_x) * (value - mean_y) for index, value in enumerate(values_for_series)) / denominator
            heldout_indices = [index for index, entry in enumerate(heldout) if entry[2] == key]
            for offset, heldout_index in enumerate(heldout_indices):
                heldout_predictions[heldout_index] = mean_y + slope * (len(values_for_series) + offset - mean_x)
            future_predictions.extend([max(0.1, mean_y + slope * (len(days) + offset - mean_x)) for offset in range(1, 8)])
    actuals = [item[1] for item in heldout]
    mae = sum(abs(actual - prediction) for actual, prediction in zip(actuals, heldout_predictions)) / max(1, len(actuals))
    baseline_mae = sum(abs(actual - prediction) for actual, prediction in zip(actuals, baselines)) / max(1, len(actuals))
    base_forecast = []
    index = 0
    for key in series:
        base_forecast.append((key, max(0.1, sum(max(0.1, prediction) for prediction in future_predictions[index:index + 7]) / 7)))
        index += 7
    validation = {"method": "chronological holdout, final 14 days", "observations": len(actuals), "mae": round(mae, 2), "training_mean_baseline_mae": round(baseline_mae, 2), "limitations": limitations}
    report = {"name": model_name, "description": "Daily demand forecast from synthetic facility history using weekday and trend features.", "validation": validation}
    return tuple(base_forecast), report

# this helper preserves fractional forecast consumption across fefo lots and days
def simulate_stock(db: sqlite3.Connection, facility: str, medicine_id: str, daily: float, horizon: int = 365) -> tuple[int | None, list[dict[str, object]]]:
    today = simulation_date(db)
    lots = [dict(row) for row in db.execute("SELECT l.id AS lot_id, l.expires_on, i.quantity FROM lots l JOIN inventory i ON i.lot_id=l.id WHERE i.facility=? AND l.medicine_id=? AND i.quantity>0", (facility, medicine_id))]
    arrivals: dict[int, list[dict[str, object]]] = {}
    for transfer in db.execute("SELECT t.lot_id, t.quantity, t.arrival_days, l.expires_on FROM transfers t JOIN lots l ON l.id=t.lot_id WHERE t.destination=? AND t.medicine_id=? AND t.status='in_transit'", (facility, medicine_id)):
        arrivals.setdefault(max(0, transfer["arrival_days"]), []).append({"lot_id": transfer["lot_id"], "expires_on": transfer["expires_on"], "quantity": transfer["quantity"]})
    stockout = None
    expired: list[dict[str, object]] = []
    for offset in range(horizon + 1):
        current = today + timedelta(days=offset)
        for lot in list(lots):
            if date.fromisoformat(str(lot["expires_on"])) < current:
                expired.append({**lot, "quantity": math.ceil(float(lot["quantity"])), "expired_on": str(lot["expires_on"])})
                lots.remove(lot)
        lots.extend(dict(lot) for lot in arrivals.get(offset, []) if date.fromisoformat(str(lot["expires_on"])) >= current)
        lots.sort(key=lambda lot: (str(lot["expires_on"]), str(lot["lot_id"])))
        remaining = daily
        for lot in lots:
            used = min(float(lot["quantity"]), remaining)
            lot["quantity"] = float(lot["quantity"]) - used
            remaining = max(0.0, remaining - used)
            if remaining <= 1e-9:
                remaining = 0.0
                break
        if remaining > 1e-9 and stockout is None:
            stockout = offset
        lots = [lot for lot in lots if float(lot["quantity"]) > 1e-9]
    expired.extend({**lot, "quantity": math.ceil(float(lot["quantity"])), "expired_on": str(lot["expires_on"])} for lot in lots if date.fromisoformat(str(lot["expires_on"])) <= today + timedelta(days=90))
    return stockout, expired


# this helper preserves fractional consumption and rounds only total unit shortfall upward
def projected_shortfall(db: sqlite3.Connection, facility: str, medicine_id: str, daily: float, horizon: int) -> int:
    today = simulation_date(db)
    lots = [dict(row) for row in db.execute("SELECT l.id AS lot_id, l.expires_on, i.quantity FROM inventory i JOIN lots l ON l.id=i.lot_id WHERE i.facility=? AND l.medicine_id=? AND i.quantity>0", (facility, medicine_id))]
    arrivals: dict[int, list[dict[str, object]]] = {}
    for row in db.execute("SELECT t.lot_id, t.quantity, t.arrival_days, l.expires_on FROM transfers t JOIN lots l ON l.id=t.lot_id WHERE t.destination=? AND t.medicine_id=? AND t.status='in_transit'", (facility, medicine_id)):
        arrivals.setdefault(max(0, row["arrival_days"]), []).append({"lot_id": row["lot_id"], "expires_on": row["expires_on"], "quantity": row["quantity"]})
    shortage = 0.0
    for offset in range(horizon):
        current = today + timedelta(days=offset)
        lots = [lot for lot in lots if date.fromisoformat(str(lot["expires_on"])) >= current]
        lots.extend(dict(lot) for lot in arrivals.get(offset, []) if date.fromisoformat(str(lot["expires_on"])) >= current)
        lots.sort(key=lambda lot: (str(lot["expires_on"]), str(lot["lot_id"])))
        remaining = daily
        for lot in lots:
            consumed = min(float(lot["quantity"]), remaining)
            lot["quantity"] = float(lot["quantity"]) - consumed
            remaining = max(0.0, remaining - consumed)
            if remaining <= 1e-9:
                remaining = 0.0
                break
        if remaining <= 1e-9:
            remaining = 0.0
        shortage += max(0.0, remaining)
        lots = [lot for lot in lots if float(lot["quantity"]) > 1e-9]
    return math.ceil(shortage)


# this helper proposes only transfers compatible with handling and shared route capacity
def create_proposals(db: sqlite3.Connection) -> None:
    forecast, _ = forecast_demand(db)
    today = simulation_date(db)
    cold_chain_required = {row["id"]: bool(row["cold_chain_required"]) for row in db.execute("SELECT id, cold_chain_required FROM medicines")}
    existing = {(row["source"], row["destination"], row["medicine_id"], row["lot_id"]) for row in db.execute("SELECT source, destination, medicine_id, lot_id FROM transfers WHERE status<>'rejected' OR explanation NOT LIKE ?", (f"{STALE_PROPOSAL_PREFIX}%",))}
    pending_source = {(row["source"], row["lot_id"]): row["quantity"] for row in db.execute("SELECT source, lot_id, SUM(quantity) AS quantity FROM transfers WHERE status = 'pending' GROUP BY source, lot_id")}
    pending_source_medicine = {(row["source"], row["medicine_id"]): row["quantity"] for row in db.execute("SELECT source, medicine_id, SUM(quantity) AS quantity FROM transfers WHERE status='pending' GROUP BY source, medicine_id")}
    pending_destination = {(row["destination"], row["medicine_id"]): row["quantity"] for row in db.execute("SELECT destination, medicine_id, SUM(quantity) AS quantity FROM transfers WHERE status='pending' AND arrival_days<=7 GROUP BY destination, medicine_id")}
    route_loads = {(row["source"], row["destination"]): row["quantity"] for row in db.execute("SELECT source, destination, SUM(quantity) AS quantity FROM transfers WHERE status IN ('pending','in_transit') GROUP BY source, destination")}
    next_id = db.execute("SELECT COUNT(*) FROM transfers").fetchone()[0] + 1
    for medicine_id, _ in MEDICINES:
        for destination in FACILITIES:
            daily = forecast[(destination, medicine_id)]
            stockout_days, _ = simulate_stock(db, destination, medicine_id, daily)
            need = max(0, projected_shortfall(db, destination, medicine_id, daily, 7) - pending_destination.get((destination, medicine_id), 0))
            for source in FACILITIES:
                if source == destination or need <= 0:
                    continue
                route = db.execute("SELECT arrival_days, cold_chain_available, capacity_units FROM routes WHERE source=? AND destination=?", (source, destination)).fetchone()
                if not route or (cold_chain_required[medicine_id] and not route["cold_chain_available"]):
                    continue
                capacity_remaining = route["capacity_units"] - route_loads.get((source, destination), 0)
                if capacity_remaining <= 0:
                    continue
                lots = db.execute("SELECT l.id, l.expires_on, i.quantity FROM lots l JOIN inventory i ON i.lot_id=l.id WHERE i.facility=? AND l.medicine_id=? ORDER BY l.expires_on", (source, medicine_id)).fetchall()
                for lot in lots:
                    if (source, destination, medicine_id, lot["id"]) in existing:
                        continue
                    if date.fromisoformat(lot["expires_on"]) <= today + timedelta(days=route["arrival_days"] + 7):
                        continue
                    if stockout_days is None or route["arrival_days"] >= stockout_days:
                        continue
                    donor_reserve = max(10, math.ceil(forecast[(source, medicine_id)] * 5))
                    reserve_horizon = (today + timedelta(days=5)).isoformat()
                    donor_usable = db.execute("SELECT COALESCE(SUM(i.quantity),0) FROM inventory i JOIN lots l ON l.id=i.lot_id WHERE i.facility=? AND l.medicine_id=? AND l.expires_on>=?", (source, medicine_id, reserve_horizon)).fetchone()[0]
                    donor_surplus = donor_usable - pending_source_medicine.get((source, medicine_id), 0) - donor_reserve
                    available = lot["quantity"] - pending_source.get((source, lot["id"]), 0)
                    quantity = min(need, max(0, available), max(0, donor_surplus), capacity_remaining)
                    if quantity <= 0:
                        continue
                    transfer_id = f"TR-{next_id:04d}"
                    handling = "Cold-chain compatible route available" if cold_chain_required[medicine_id] else "Standard handling route"
                    explanation = f"{handling}; commits {quantity} of {route['capacity_units']} route-capacity units, keeps {donor_reserve} donor-reserve units at {source}, and arrives in {route['arrival_days']} days before the projected stockout in {stockout_days} days."
                    db.execute("INSERT INTO transfers VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)", (transfer_id, medicine_id, source, destination, lot["id"], quantity, route["arrival_days"], explanation, today.isoformat()))
                    existing.add((source, destination, medicine_id, lot["id"]))
                    pending_source[(source, lot["id"])] = pending_source.get((source, lot["id"]), 0) + quantity
                    pending_source_medicine[(source, medicine_id)] = pending_source_medicine.get((source, medicine_id), 0) + quantity
                    pending_destination[(destination, medicine_id)] = pending_destination.get((destination, medicine_id), 0) + quantity
                    route_loads[(source, destination)] = route_loads.get((source, destination), 0) + quantity
                    capacity_remaining -= quantity
                    next_id += 1
                    need -= quantity
                    if need <= 0:
                        break


# this helper rejects proposals whose stock handling or route commitments became unsafe
def validate_transfer(db: sqlite3.Connection, transfer: sqlite3.Row) -> None:
    inventory = db.execute("SELECT i.quantity, l.expires_on, l.medicine_id FROM inventory i JOIN lots l ON l.id=i.lot_id WHERE i.facility=? AND i.lot_id=?", (transfer["source"], transfer["lot_id"])).fetchone()
    if not inventory or inventory["medicine_id"] != transfer["medicine_id"] or inventory["quantity"] < transfer["quantity"]:
        raise HTTPException(status_code=409, detail="the proposed medicine lot is no longer available")
    forecast, _ = forecast_demand(db)
    daily = forecast[(transfer["source"], transfer["medicine_id"])]
    reserve = max(10, math.ceil(daily * 5))
    today = simulation_date(db).isoformat()
    reserve_horizon = (simulation_date(db) + timedelta(days=5)).isoformat()
    donor_usable = db.execute("SELECT COALESCE(SUM(i.quantity),0) FROM inventory i JOIN lots l ON l.id=i.lot_id WHERE i.facility=? AND l.medicine_id=? AND l.expires_on>=?", (transfer["source"], transfer["medicine_id"], reserve_horizon)).fetchone()[0]
    pending_donor = db.execute("SELECT COALESCE(SUM(quantity),0) FROM transfers WHERE source=? AND medicine_id=? AND status='pending' AND id<>?", (transfer["source"], transfer["medicine_id"], transfer["id"])).fetchone()[0]
    if donor_usable - pending_donor - transfer["quantity"] < reserve:
        raise HTTPException(status_code=409, detail="approval would breach the donor reserve")
    today = simulation_date(db)
    if inventory["expires_on"] <= (today + timedelta(days=transfer["arrival_days"] + 7)).isoformat():
        raise HTTPException(status_code=409, detail="the exact lot will expire before safe arrival and use")
    route = db.execute("SELECT arrival_days, cold_chain_available, capacity_units FROM routes WHERE source=? AND destination=?", (transfer["source"], transfer["destination"])).fetchone()
    elapsed = max(0, (today - date.fromisoformat(transfer["created_on"])).days)
    expected_arrival = max(0, route["arrival_days"] - elapsed) if route else None
    if not route or expected_arrival != transfer["arrival_days"]:
        raise HTTPException(status_code=409, detail="the proposed route is no longer valid")
    cold_chain_required = db.execute("SELECT cold_chain_required FROM medicines WHERE id=?", (transfer["medicine_id"],)).fetchone()[0]
    if cold_chain_required and not route["cold_chain_available"]:
        raise HTTPException(status_code=409, detail="the route cannot maintain the medicine cold chain")
    committed = db.execute("SELECT COALESCE(SUM(quantity),0) FROM transfers WHERE source=? AND destination=? AND status IN ('pending','in_transit') AND id<>?", (transfer["source"], transfer["destination"], transfer["id"])).fetchone()[0]
    if committed + transfer["quantity"] > route["capacity_units"]:
        raise HTTPException(status_code=409, detail="approval would overbook route shipment capacity")
    destination_daily = forecast[(transfer["destination"], transfer["medicine_id"])]
    destination_stockout, _ = simulate_stock(db, transfer["destination"], transfer["medicine_id"], destination_daily)
    if destination_stockout is None or transfer["arrival_days"] >= destination_stockout:
        raise HTTPException(status_code=409, detail="the transfer cannot arrive before the projected stockout")
    other_pending = db.execute("SELECT COALESCE(SUM(quantity),0) FROM transfers WHERE destination=? AND medicine_id=? AND status='pending' AND arrival_days<=7 AND id<>?", (transfer["destination"], transfer["medicine_id"], transfer["id"])).fetchone()[0]
    need = max(0, projected_shortfall(db, transfer["destination"], transfer["medicine_id"], destination_daily, 7) - other_pending)
    if transfer["quantity"] > need:
        raise HTTPException(status_code=409, detail="the destination no longer needs this transfer quantity")


# this helper retrieves only pending proposals so decisions cannot be replayed
def get_pending_transfer(db: sqlite3.Connection, transfer_id: str) -> sqlite3.Row:
    transfer = db.execute("SELECT * FROM transfers WHERE id=?", (transfer_id,)).fetchone()
    if not transfer:
        raise HTTPException(status_code=404, detail="transfer proposal not found")
    if transfer["status"] != "pending":
        raise HTTPException(status_code=409, detail="transfer proposal is no longer pending")
    return transfer


# this helper exposes decisions with the route limits that make them safe to evaluate
def build_dashboard(db: sqlite3.Connection) -> dict[str, object]:
    forecast, model = forecast_demand(db)
    today = simulation_date(db)
    risks = []
    expiry = []
    expiry_units = 0
    for facility in FACILITIES:
        for medicine_id, medicine_name in MEDICINES:
            daily = forecast[(facility, medicine_id)]
            lots = db.execute("SELECT l.id, l.expires_on, i.quantity FROM lots l JOIN inventory i ON i.lot_id=l.id WHERE i.facility=? AND l.medicine_id=? ORDER BY l.expires_on", (facility, medicine_id)).fetchall()
            stock = sum(lot["quantity"] for lot in lots if lot["expires_on"] >= today.isoformat())
            stockout_days, at_risk_lots = simulate_stock(db, facility, medicine_id, daily)
            days_left = float(stockout_days) if stockout_days is not None else (round(stock / daily, 1) if daily else None)
            status = "critical" if days_left is not None and days_left <= 3 else "watch" if days_left is not None and days_left <= 7 else "stable"
            stockout = (today + timedelta(days=stockout_days)).isoformat() if stockout_days is not None else None
            risks.append({"id": f"{facility}|{medicine_id}", "facility": facility, "medicine": medicine_name, "stock": stock, "daily_demand": round(daily, 1), "days_left": days_left, "stockout_date": stockout, "status": status, "explanation": f"Projected stock lasts about {days_left} days at forecast demand of {daily:.1f} units per day, accounting for eligible in-transit deliveries and expiry."})
            for lot in at_risk_lots:
                days_to_expiry = (date.fromisoformat(str(lot["expires_on"])) - today).days
                at_risk = int(lot["quantity"])
                if at_risk > 0 and days_to_expiry <= 90:
                    expiry_units += at_risk
                    expiry.append({"facility": facility, "medicine": medicine_name, "lot": lot["lot_id"], "expires_on": lot["expires_on"], "at_risk": at_risk})
    transfers = []
    for transfer in db.execute("SELECT t.*, m.name AS medicine, l.expires_on FROM transfers t JOIN medicines m ON m.id=t.medicine_id JOIN lots l ON l.id=t.lot_id ORDER BY t.id"):
        transfers.append({"id": transfer["id"], "medicine": transfer["medicine"], "source": transfer["source"], "destination": transfer["destination"], "quantity": transfer["quantity"], "arrival_days": transfer["arrival_days"], "lot": transfer["lot_id"], "expires_on": transfer["expires_on"], "status": transfer["status"], "explanation": transfer["explanation"]})
    cold_chain_medicines = [
        {"id": row["id"], "name": row["name"]}
        for row in db.execute("SELECT id, name FROM medicines WHERE cold_chain_required=1 ORDER BY id")
    ]
    transport_routes = []
    for route in db.execute("SELECT source, destination, arrival_days, cold_chain_available, capacity_units FROM routes ORDER BY source, destination"):
        committed = db.execute("SELECT COALESCE(SUM(quantity),0) FROM transfers WHERE source=? AND destination=? AND status IN ('pending','in_transit')", (route["source"], route["destination"])).fetchone()[0]
        remaining = max(0, route["capacity_units"] - committed)
        compatibility = "supports cold-chain shipments" if route["cold_chain_available"] else "cannot carry cold-chain medicines"
        transport_routes.append({
            "source": route["source"],
            "destination": route["destination"],
            "arrival_days": route["arrival_days"],
            "cold_chain_available": bool(route["cold_chain_available"]),
            "capacity_units": route["capacity_units"],
            "committed_units": committed,
            "remaining_units": remaining,
            "explanation": f"{compatibility}; {committed} of {route['capacity_units']} route units are committed across pending and in-transit shipments, with {remaining} remaining.",
        })
    procurement = []
    for facility in FACILITIES:
        for medicine_id, medicine_name in MEDICINES:
            lead_days = db.execute("SELECT lead_days FROM procurement_orders WHERE facility=? AND medicine_id=? AND status='open'", (facility, medicine_id)).fetchone()[0]
            open_orders = db.execute("SELECT COALESCE(SUM(quantity),0) FROM procurement_orders WHERE facility=? AND medicine_id=? AND status='open'", (facility, medicine_id)).fetchone()[0]
            shortfall = projected_shortfall(db, facility, medicine_id, forecast[(facility, medicine_id)], lead_days + 7)
            quantity = max(0, shortfall - open_orders)
            if quantity:
                procurement.append({"facility": facility, "medicine": medicine_name, "quantity": quantity, "lead_days": lead_days, "explanation": f"Target covers {lead_days} lead days plus 7 buffer days, net of stock, in-transit transfers, and open orders."})
    critical = sum(item["status"] == "critical" for item in risks)
    return {"as_of": today.isoformat(), "summary": {"facilities": len(FACILITIES), "medicines": len(MEDICINES), "critical": critical, "expiring_units": expiry_units}, "risks": risks, "expiry": expiry, "transfers": transfers, "procurement": procurement, "model": model, "transport_constraints": {"cold_chain_medicines": cold_chain_medicines, "routes": transport_routes}}


app = create_app()
