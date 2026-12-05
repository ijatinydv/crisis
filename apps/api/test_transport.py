import sqlite3
import math
import asyncio
import json
from datetime import date, timedelta

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from main import (
    FACILITIES,
    MEDICINES,
    ScenarioAction,
    SimulationState,
    build_dashboard,
    create_proposals,
    create_app,
    forecast_demand,
    initialize_database,
    open_database,
    projected_shortfall,
    replay_actions,
    simulate_stock,
    validate_transfer,
)


# this helper exercises ASGI requests with controlled body framing and headers
def run_asgi_request(body, content_length=None, chunk_size=4096):
    app = create_app()
    headers = [(b"host", b"testserver"), (b"origin", b"http://testserver"), (b"content-type", b"application/json")]
    if content_length is not None:
        headers.append((b"content-length", str(content_length).encode()))
    chunks = [body[offset:offset + chunk_size] for offset in range(0, len(body), chunk_size)] or [b""]
    messages = [
        {"type": "http.request", "body": chunk, "more_body": index < len(chunks) - 1}
        for index, chunk in enumerate(chunks)
    ]
    sent = []

    # this receiver supplies the controlled request stream to the application
    async def receive():
        if messages:
            return messages.pop(0)
        return {"type": "http.disconnect"}

    # this sender captures the response for assertions without a network server
    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/api/simulate",
        "raw_path": b"/api/simulate",
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 12345),
        "state": {},
    }
    asyncio.run(app(scope, receive, send))
    status = next(message["status"] for message in sent if message["type"] == "http.response.start")
    response_body = b"".join(message.get("body", b"") for message in sent if message["type"] == "http.response.body")
    return status, response_body


# this helper seeds isolated route inventory for focused transport decision tests
def make_transport_database(path):
    initialize_database(path)
    return path


# this test protects existing sqlite databases as the transport schema gains constraints
def test_legacy_database_receives_cold_chain_and_capacity_defaults(tmp_path):
    path = tmp_path / "legacy.sqlite3"
    db = sqlite3.connect(path)
    with db:
        db.execute("CREATE TABLE facilities (name TEXT PRIMARY KEY)")
        db.execute("CREATE TABLE medicines (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_daily REAL NOT NULL)")
        db.execute("CREATE TABLE routes (source TEXT NOT NULL, destination TEXT NOT NULL, arrival_days INTEGER NOT NULL, PRIMARY KEY(source,destination))")
        db.executemany("INSERT INTO facilities VALUES (?)", [(facility,) for facility in FACILITIES])
        db.execute("INSERT INTO medicines VALUES ('MED-003', 'Insulin human 100 IU/mL', 8)")
        db.execute("INSERT INTO routes VALUES ('South Clinic', 'Harbor Clinic', 1)")
    db.close()
    initialize_database(path)
    with open_database(path) as db:
        insulin = db.execute("SELECT cold_chain_required FROM medicines WHERE id='MED-003'").fetchone()[0]
        route = db.execute("SELECT cold_chain_available, capacity_units FROM routes WHERE source='South Clinic' AND destination='Harbor Clinic'").fetchone()
        assert insulin == 1
        assert route["cold_chain_available"] == 1
        assert route["capacity_units"] == 120


# this helper adds a persisted shipment so tests cover shared active route commitments
def add_transfer(db, transfer_id, medicine_id, source, destination, quantity, status):
    medicine_index = next(index for index, medicine in enumerate(MEDICINES) if medicine[0] == medicine_id)
    facility_index = FACILITIES.index(source)
    lot_id = f"LOT-{facility_index + 1:02d}-{medicine_index + 1:02d}"
    arrival_days = db.execute(
        "SELECT arrival_days FROM routes WHERE source=? AND destination=?",
        (source, destination),
    ).fetchone()[0]
    db.execute(
        "INSERT INTO transfers VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (transfer_id, medicine_id, source, destination, lot_id, quantity, arrival_days, status, "test shipment", date.today().isoformat()),
    )


# this test confirms insulin has a seeded cold-chain route for a critical destination
def test_critical_insulin_proposal_uses_cold_chain_route(tmp_path):
    path = make_transport_database(tmp_path / "insulin.sqlite3")
    with open_database(path) as db:
        create_proposals(db)
        insulin = db.execute(
            "SELECT t.source, t.destination, t.explanation, r.cold_chain_available FROM transfers t JOIN routes r USING(source,destination) WHERE t.medicine_id='MED-003' AND t.status='pending'"
        ).fetchone()
        dashboard = build_dashboard(db)
        critical_medicines = {risk["medicine"] for risk in dashboard["risks"] if risk["status"] == "critical"}
        proposed_medicines = {transfer["medicine"] for transfer in dashboard["transfers"] if transfer["status"] == "pending"}
        assert insulin is not None
        assert insulin["cold_chain_available"] == 1
        assert "Cold-chain compatible" in insulin["explanation"]
        assert critical_medicines <= proposed_medicines
        assert dashboard["transport_constraints"]["cold_chain_medicines"] == [
            {"id": "MED-003", "name": "Insulin human 100 IU/mL"}
        ]
        route = next(
            route for route in dashboard["transport_constraints"]["routes"]
            if route["source"] == insulin["source"] and route["destination"] == insulin["destination"]
        )
        expected_committed = db.execute(
            "SELECT COALESCE(SUM(quantity),0) FROM transfers WHERE source=? AND destination=? AND status IN ('pending','in_transit')",
            (insulin["source"], insulin["destination"]),
        ).fetchone()[0]
        assert route["committed_units"] == expected_committed
        assert route["remaining_units"] == route["capacity_units"] - route["committed_units"]
        assert "pending and in-transit" in route["explanation"]


# this test releases stale reservations and allows a fresh proposal when need returns
def test_scenario_change_rejects_stale_proposals_and_releases_capacity(tmp_path):
    path = make_transport_database(tmp_path / "scenario-stale.sqlite3")
    with open_database(path) as db:
        replay_actions(
            db,
            SimulationState(
                demand_multiplier=1.0,
                actions=[
                    ScenarioAction(action="scenario", demand_multiplier=0.25),
                    ScenarioAction(action="scenario", demand_multiplier=1.0),
                ],
            ),
        )
        stale = db.execute(
            "SELECT status, explanation FROM transfers WHERE id='TR-0001'"
        ).fetchone()
        pending = db.execute(
            "SELECT id, lot_id, source, destination, medicine_id FROM transfers WHERE status='pending'"
        ).fetchall()
        dashboard = build_dashboard(db)
        assert stale["status"] == "rejected"
        assert stale["explanation"].startswith("Proposal invalidated after scenario change:")
        assert any(transfer["id"] != "TR-0001" and transfer["medicine_id"] == "MED-001" for transfer in pending)
        route = next(
            route for route in dashboard["transport_constraints"]["routes"]
            if route["source"] == "Elm Hospital" and route["destination"] == "Harbor Clinic"
        )
        assert route["committed_units"] > 0


# this test prevents proposals from sending insulin over routes without cold-chain handling
def test_insulin_proposals_are_blocked_when_cold_chain_routes_are_unavailable(tmp_path):
    path = make_transport_database(tmp_path / "no-cold-chain.sqlite3")
    with open_database(path) as db:
        db.execute("UPDATE routes SET cold_chain_available=0")
        create_proposals(db)
        assert db.execute("SELECT COUNT(*) FROM transfers WHERE medicine_id='MED-003'").fetchone()[0] == 0


# this test proves proposals split to fit the remaining capacity on their exact route
def test_proposal_quantity_is_limited_by_route_capacity(tmp_path):
    path = make_transport_database(tmp_path / "route-split.sqlite3")
    with open_database(path) as db:
        db.execute("UPDATE routes SET capacity_units=5 WHERE source='Elm Hospital' AND destination='Harbor Clinic'")
        create_proposals(db)
        transfer = db.execute(
            "SELECT quantity FROM transfers WHERE source='Elm Hospital' AND destination='Harbor Clinic' AND medicine_id='MED-001'"
        ).fetchone()
        assert transfer["quantity"] == 5


# this test accounts for pending and in-transit shipments against one cumulative route limit
def test_pending_and_in_transit_shipments_share_route_capacity(tmp_path):
    path = make_transport_database(tmp_path / "aggregate-capacity.sqlite3")
    with open_database(path) as db:
        db.execute("UPDATE routes SET capacity_units=20 WHERE source='Elm Hospital' AND destination='Harbor Clinic'")
        add_transfer(db, "TR-9001", "MED-002", "Elm Hospital", "Harbor Clinic", 8, "pending")
        add_transfer(db, "TR-9002", "MED-004", "Elm Hospital", "Harbor Clinic", 6, "in_transit")
        create_proposals(db)
        committed = db.execute(
            "SELECT COALESCE(SUM(quantity),0) FROM transfers WHERE source='Elm Hospital' AND destination='Harbor Clinic' AND status IN ('pending','in_transit')"
        ).fetchone()[0]
        added = db.execute(
            "SELECT quantity FROM transfers WHERE source='Elm Hospital' AND destination='Harbor Clinic' AND medicine_id='MED-001'"
        ).fetchone()
        assert added["quantity"] <= 6
        assert committed <= 20
        route = next(
            route for route in build_dashboard(db)["transport_constraints"]["routes"]
            if route["source"] == "Elm Hospital" and route["destination"] == "Harbor Clinic"
        )
        assert route["committed_units"] == committed
        assert route["remaining_units"] == 20 - committed


# this test rejects an approval when route cold-chain support changed after proposal
def test_stale_insulin_proposal_rejects_route_without_cold_chain(tmp_path):
    path = make_transport_database(tmp_path / "stale-cold-chain.sqlite3")
    with open_database(path) as db:
        add_transfer(db, "TR-9003", "MED-003", "South Clinic", "Harbor Clinic", 1, "pending")
        db.execute("UPDATE routes SET cold_chain_available=0 WHERE source='South Clinic' AND destination='Harbor Clinic'")
        transfer = db.execute("SELECT * FROM transfers WHERE id='TR-9003'").fetchone()
        with pytest.raises(HTTPException, match="cold chain") as failure:
            validate_transfer(db, transfer)
        assert failure.value.status_code == 409


# this test rejects stale approvals after other active shipments consume route capacity
def test_stale_approval_rejects_overbooked_route(tmp_path):
    path = make_transport_database(tmp_path / "stale-capacity.sqlite3")
    with open_database(path) as db:
        db.execute("UPDATE routes SET capacity_units=15 WHERE source='Elm Hospital' AND destination='North Center'")
        add_transfer(db, "TR-9004", "MED-002", "Elm Hospital", "North Center", 12, "in_transit")
        add_transfer(db, "TR-9005", "MED-001", "Elm Hospital", "North Center", 5, "pending")
        transfer = db.execute("SELECT * FROM transfers WHERE id='TR-9005'").fetchone()
        with pytest.raises(HTTPException, match="overbook route") as failure:
            validate_transfer(db, transfer)
        assert failure.value.status_code == 409


# this test excludes near-expiry stock from the donor reserve available for approval
def test_donor_reserve_ignores_inventory_expiring_before_its_horizon(tmp_path):
    path = make_transport_database(tmp_path / "expiry-reserve.sqlite3")
    with open_database(path) as db:
        source = "Elm Hospital"
        medicine_id = "MED-001"
        lot_id = "LOT-02-01"
        forecast, _ = forecast_demand(db)
        reserve = max(10, math.ceil(forecast[(source, medicine_id)] * 5))
        db.execute(
            "UPDATE inventory SET quantity=? WHERE facility=? AND lot_id=?",
            (reserve + 19, source, lot_id),
        )
        db.execute(
            "UPDATE lots SET expires_on=? WHERE id=?",
            ((date.today() + timedelta(days=10)).isoformat(), lot_id),
        )
        db.execute("INSERT INTO lots VALUES ('LOT-EXPIRES-BEFORE-RESERVE', ?, ?)", (medicine_id, (date.today() + timedelta(days=4)).isoformat()))
        db.execute("INSERT INTO inventory VALUES (?, 'LOT-EXPIRES-BEFORE-RESERVE', 1000)", (source,))
        add_transfer(db, "TR-9010", medicine_id, source, "Harbor Clinic", 20, "pending")
        transfer = db.execute("SELECT * FROM transfers WHERE id='TR-9010'").fetchone()
        with pytest.raises(HTTPException, match="donor reserve") as failure:
            validate_transfer(db, transfer)
        assert failure.value.status_code == 409


# this test prevents approval from deducting more than remains in the exact source lot
def test_approval_rejects_exact_lot_oversell(tmp_path):
    path = make_transport_database(tmp_path / "lot-oversell.sqlite3")
    with open_database(path) as db:
        source = "Elm Hospital"
        lot_id = "LOT-02-01"
        db.execute("UPDATE inventory SET quantity=10 WHERE facility=? AND lot_id=?", (source, lot_id))
        add_transfer(db, "TR-9011", "MED-001", source, "Harbor Clinic", 11, "pending")
        transfer = db.execute("SELECT * FROM transfers WHERE id='TR-9011'").fetchone()
        with pytest.raises(HTTPException, match="no longer available") as failure:
            validate_transfer(db, transfer)
        assert failure.value.status_code == 409


# this test confirms fractional daily demand remains available across fragmented lots
@pytest.mark.parametrize("lot_quantities", [[17], [8, 9], [1, 8, 8]])
def test_fractional_demand_stockout_uses_full_fefo_balance(tmp_path, lot_quantities):
    path = make_transport_database(tmp_path / f"fractional-{len(lot_quantities)}.sqlite3")
    facility = "Harbor Clinic"
    medicine_id = "MED-001"
    with open_database(path) as db:
        db.execute("UPDATE inventory SET quantity=0 WHERE facility=? AND lot_id LIKE 'LOT-01-%'", (facility,))
        first_lot = "LOT-01-01"
        db.execute("UPDATE inventory SET quantity=? WHERE facility=? AND lot_id=?", (lot_quantities[0], facility, first_lot))
        for index, quantity in enumerate(lot_quantities[1:], start=1):
            lot_id = f"LOT-FRACTIONAL-{index}"
            db.execute("INSERT INTO lots VALUES (?, ?, ?)", (lot_id, medicine_id, (date.today() + timedelta(days=120 + index)).isoformat()))
            db.execute("INSERT INTO inventory VALUES (?, ?, ?)", (facility, lot_id, quantity))
        stockout, _ = simulate_stock(db, facility, medicine_id, daily=8.5, horizon=3)
        assert stockout == 2
        assert projected_shortfall(db, facility, medicine_id, daily=8.5, horizon=2) == 0
        assert projected_shortfall(db, facility, medicine_id, daily=8.5, horizon=3) == 9


# this test rejects oversized streamed bodies when content length is absent or understated
@pytest.mark.parametrize("content_length", [None, 1])
def test_simulate_body_limit_counts_streamed_bytes_without_trusting_length(content_length):
    body = b'{"demand_multiplier":1,"actions":[]}' + b" " * (16 * 1024)
    status, response_body = run_asgi_request(body, content_length=content_length, chunk_size=1024)
    assert status == 413
    assert json.loads(response_body)["detail"] == "simulation request body exceeds 16 KB"


# this test rejects declared oversized bodies before reading request content
def test_simulate_body_limit_rejects_oversized_declared_length_early():
    status, response_body = run_asgi_request(b"", content_length=16 * 1024 + 1)
    assert status == 413
    assert json.loads(response_body)["detail"] == "simulation request body exceeds 16 KB"


# this test keeps the full valid replay limit below the request byte cap
def test_simulate_body_limit_allows_one_hundred_actions():
    body = json.dumps(
        {
            "demand_multiplier": 1.0,
            "origin_date": date.today().isoformat(),
            "actions": [{"action": "scenario", "demand_multiplier": 1.0} for _ in range(100)],
        },
        separators=(",", ":"),
    ).encode()
    assert len(body) < 16 * 1024
    status, response_body = run_asgi_request(body, content_length=len(body), chunk_size=37)
    assert status == 200
    assert json.loads(response_body)["state"]["actions"][-1]["action"] == "scenario"


# this test proves a guest replay stays anchored when the server date advances
def test_guest_replay_keeps_canonical_origin_date_across_server_days(monkeypatch):
    import main as api_main

    # this clock lets the test verify replay across calendar boundaries
    class ControlledDate(date):
        current = date.today()

        # this override lets the test advance server time without changing client state
        @classmethod
        def today(cls):
            return cls.current

    monkeypatch.setattr(api_main, "date", ControlledDate)
    with TestClient(create_app()) as api:
        api.headers["Origin"] = "http://testserver"
        first = api.post("/api/simulate", json={"demand_multiplier": 1.0, "actions": []})
        assert first.status_code == 200
        canonical_state = first.json()["state"]
        assert canonical_state["origin_date"] == ControlledDate.current.isoformat()
        ControlledDate.current += timedelta(days=1)
        replay = api.post("/api/simulate", json=canonical_state)
        assert replay.status_code == 200
        assert replay.json()["state"]["origin_date"] == canonical_state["origin_date"]
        assert replay.json()["dashboard"] == first.json()["dashboard"]


# this test upgrades empty legacy state but rejects history whose seed date was never saved
def test_guest_legacy_state_upgrade_and_action_history_recovery():
    with TestClient(create_app()) as api:
        api.headers["Origin"] = "http://testserver"
        empty_legacy = api.post("/api/simulate", json={"demand_multiplier": 1.0, "actions": []})
        assert empty_legacy.status_code == 200
        assert empty_legacy.json()["state"]["origin_date"] == date.today().isoformat()
        unsafe_history = api.post(
            "/api/simulate",
            json={
                "demand_multiplier": 1.0,
                "actions": [{"action": "approve", "transfer_id": "TR-0001"}],
            },
        )
        assert unsafe_history.status_code == 409
        assert "reset the simulation" in unsafe_history.json()["detail"]


# this test prevents client state from selecting a future simulation seed
def test_guest_origin_date_rejects_future_dates():
    with TestClient(create_app()) as api:
        api.headers["Origin"] = "http://testserver"
        response = api.post(
            "/api/simulate",
            json={"demand_multiplier": 1.0, "actions": [], "origin_date": (date.today() + timedelta(days=1)).isoformat()},
        )
        assert response.status_code == 422
        assert "origin_date cannot be in the future" in response.text
