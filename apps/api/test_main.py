import math
import sys
from time import perf_counter
from datetime import date, timedelta

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from main import (
    FACILITIES,
    MEDICINES,
    SimulationState,
    build_dashboard,
    cached_forecast,
    create_app,
    create_proposals,
    forecast_demand,
    initialize_database,
    open_database,
    projected_shortfall,
    simulate_stock,
    validate_transfer,
)


# this helper creates a browser-like client with matching local development origins
def client():
    api = TestClient(create_app())
    api.headers.update({"Origin": "http://testserver"})
    return api


# this helper submits the browser-owned event log and returns the simulation response
def simulate(api, state=None):
    response = api.post("/api/simulate", json=state or {"demand_multiplier": 1.0, "actions": []})
    return response


# this test establishes the bounded stateless API envelope and fresh-state defaults
def test_simulation_contract_returns_dashboard_and_client_state():
    with client() as api:
        assert api.get("/api/health").json() == {"status": "ok"}
        response = simulate(api)
        assert response.status_code == 200
        body = response.json()
        assert set(body) == {"dashboard", "state"}
        assert body["state"] == {"demand_multiplier": 1.0, "actions": [], "origin_date": date.today().isoformat()}
        assert body["dashboard"]["summary"]["facilities"] == len(FACILITIES)
        assert body["dashboard"]["summary"]["medicines"] == len(MEDICINES)
        assert body["dashboard"]["transfers"]


# this test validates action bounds, action shapes, and the top-level scenario summary
def test_client_state_is_bounded_and_consistent():
    with pytest.raises(ValidationError):
        SimulationState.model_validate({"demand_multiplier": 2.0, "actions": []})
    with pytest.raises(ValidationError):
        SimulationState.model_validate({"demand_multiplier": 1.0, "actions": [{"action": "approve", "transfer_id": "bad"}]})
    with pytest.raises(ValidationError):
        SimulationState.model_validate({"demand_multiplier": 1.0, "actions": [{"action": "scenario", "demand_multiplier": 1.2}]})
    with pytest.raises(ValidationError):
        SimulationState.model_validate({"demand_multiplier": 1.0, "actions": [{"action": "approve", "transfer_id": "TR-0001", "other": True}]})
    with pytest.raises(ValidationError):
        SimulationState.model_validate({"demand_multiplier": 1.0, "actions": [{"action": "reject", "transfer_id": f"TR-{index:04d}"} for index in range(101)]})


# this test retains same-origin protection for local and Vercel HTTPS requests
def test_origin_guard_supports_vite_and_vercel_https(monkeypatch):
    with client() as api:
        assert simulate(api).status_code == 200
        api.headers["Origin"] = "http://attacker.example"
        assert simulate(api).status_code == 403
        api.headers["Origin"] = "https://testserver"
        assert simulate(api).status_code == 403

    monkeypatch.setenv("VERCEL", "1")
    with TestClient(create_app()) as api:
        api.headers.update({"Origin": "https://preview.example"})
        response = api.post("/api/simulate", json={"demand_multiplier": 1.0, "actions": []}, headers={"host": "preview.example"})
        assert response.status_code == 200
        api.headers["Origin"] = "http://preview.example"
        assert api.post("/api/simulate", json={"demand_multiplier": 1.0, "actions": []}, headers={"host": "preview.example", "x-forwarded-proto": "http"}).status_code == 403


# this test rejects replaying stale or duplicate decisions from a browser event log
def test_approval_and_rejection_replay_from_client_actions():
    with client() as api:
        initial = simulate(api).json()
        proposal = next(item for item in initial["dashboard"]["transfers"] if item["status"] == "pending")
        approval_state = {**initial["state"], "actions": [{"action": "approve", "transfer_id": proposal["id"]}]}
        approved = simulate(api, approval_state)
        assert approved.status_code == 200
        assert next(item for item in approved.json()["dashboard"]["transfers"] if item["id"] == proposal["id"])["status"] == "in_transit"
        duplicate = simulate(api, {**approval_state, "actions": approval_state["actions"] * 2})
        assert duplicate.status_code == 409

        rejected_state = {**initial["state"], "actions": [{"action": "reject", "transfer_id": proposal["id"]}]}
        rejected = simulate(api, rejected_state)
        assert rejected.status_code == 200
        assert next(item for item in rejected.json()["dashboard"]["transfers"] if item["id"] == proposal["id"])["status"] == "rejected"


# this test distinguishes projected destination cover from current on-hand stock after approval
def test_approved_in_transit_supply_is_not_described_as_on_hand_cover():
    with client() as api:
        initial = simulate(api).json()
        proposal = next(item for item in initial["dashboard"]["transfers"] if item["medicine"] == MEDICINES[0][1] and item["status"] == "pending")
        state = {**initial["state"], "actions": [{"action": "approve", "transfer_id": proposal["id"]}]}
        response = simulate(api, state)
        assert response.status_code == 200
        risk = next(item for item in response.json()["dashboard"]["risks"] if item["facility"] == proposal["destination"] and item["medicine"] == proposal["medicine"])
        assert risk["stock"] == 40
        assert risk["days_left"] == 7.0
        assert risk["days_left"] > risk["stock"] / risk["daily_demand"]
        assert risk["explanation"] == "Projected stock lasts about 7.0 days at forecast demand of 12.6 units per day, accounting for eligible in-transit deliveries and expiry."
        assert "current usable stock covers" not in risk["explanation"]


# this test requires stale proposals to fail after a recorded scenario change
def test_transfer_approval_revalidates_need_after_scenario_change():
    with client() as api:
        initial = simulate(api).json()
        proposal = next(item for item in initial["dashboard"]["transfers"] if item["status"] == "pending")
        state = {
            **initial["state"],
            "demand_multiplier": 0.25,
            "actions": [
                {"action": "scenario", "demand_multiplier": 0.25},
                {"action": "approve", "transfer_id": proposal["id"]},
            ],
        }
        response = simulate(api, state)
        assert response.status_code == 409


# this test confirms a valid proposal can draw from one lot without leaving its reserve there
def test_multi_lot_donor_reserve_does_not_require_reserve_in_selected_lot(tmp_path):
    path = tmp_path / "multi-lot.sqlite3"
    initialize_database(path)
    source = "Elm Hospital"
    destination = "Harbor Clinic"
    medicine_id = MEDICINES[0][0]
    lot_id = "LOT-02-01"
    with open_database(path) as db:
        db.execute("UPDATE inventory SET quantity=20 WHERE facility=? AND lot_id=?", (source, lot_id))
        extra_lot = "LOT-EXTRA"
        expiry = (date.today() + timedelta(days=120)).isoformat()
        db.execute("INSERT INTO lots VALUES (?, ?, ?)", (extra_lot, medicine_id, expiry))
        db.execute("INSERT INTO inventory VALUES (?, ?, 100)", (source, extra_lot))
        db.execute("INSERT INTO transfers VALUES ('TR-9999', ?, ?, ?, ?, 15, 2, 'pending', 'unit fixture', date('now'))", (medicine_id, source, destination, lot_id))
        transfer = db.execute("SELECT * FROM transfers WHERE id='TR-9999'").fetchone()
        validate_transfer(db, transfer)
        updated = db.execute("UPDATE inventory SET quantity=quantity-15 WHERE facility=? AND lot_id=? AND quantity>=15", (source, lot_id))
        assert updated.rowcount == 1
        assert db.execute("SELECT quantity FROM inventory WHERE facility=? AND lot_id=?", (source, lot_id)).fetchone()[0] == 5


# this test counts all source lots when calculating the shared protected reserve
def test_aggregate_donor_reserve_rejects_overallocation(tmp_path):
    path = tmp_path / "donor.sqlite3"
    initialize_database(path)
    with open_database(path) as db:
        source = "Elm Hospital"
        med = MEDICINES[0][0]
        lot = "LOT-02-01"
        db.execute("UPDATE inventory SET quantity=20 WHERE facility=? AND lot_id=?", (source, lot))
        db.execute("INSERT INTO transfers VALUES ('TR-9998', ?, ?, 'Harbor Clinic', ?, 20, 2, 'pending', 'unit fixture', date('now'))", (med, source, lot))
        transfer = db.execute("SELECT * FROM transfers WHERE id='TR-9998'").fetchone()
        with pytest.raises(HTTPException, match="donor reserve") as failure:
            validate_transfer(db, transfer)
        assert failure.value.status_code == 409


# this test checks that lots expiring inside the horizon count only what fefo can consume
def test_shortfall_respects_fefo_expiry_and_arrival_expiry(tmp_path):
    path = tmp_path / "expiry.sqlite3"
    initialize_database(path)
    facility = FACILITIES[0]
    medicine_id = MEDICINES[0][0]
    with open_database(path) as db:
        db.execute("UPDATE inventory SET quantity=0 WHERE facility=? AND lot_id IN (SELECT id FROM lots WHERE medicine_id=?)", (facility, medicine_id))
        db.execute("INSERT INTO lots VALUES ('LOT-SOON', ?, date('now','+2 day'))", (medicine_id,))
        db.execute("INSERT INTO inventory VALUES (?, 'LOT-SOON', 30)", (facility,))
        assert projected_shortfall(db, facility, medicine_id, 5, 7) == 20
        db.execute("DELETE FROM inventory WHERE facility=? AND lot_id='LOT-SOON'", (facility,))
        db.execute("DELETE FROM lots WHERE id='LOT-SOON'")
        db.execute("INSERT INTO lots VALUES ('LOT-ARRIVAL-EXPIRED', ?, date('now','+1 day'))", (medicine_id,))
        db.execute("INSERT INTO transfers VALUES ('TR-ARR-EXPIRED', ?, 'Elm Hospital', ?, 'LOT-ARRIVAL-EXPIRED', 20, 2, 'in_transit', 'arrives after expiry', date('now'))", (medicine_id, facility))
        assert projected_shortfall(db, facility, medicine_id, 5, 5) == 25


# this test prevents soon-expiring destination stock from masking transfer need
def test_proposals_use_fefo_shortfall_for_destination_stock(tmp_path):
    path = tmp_path / "proposal-expiry.sqlite3"
    initialize_database(path)
    facility = FACILITIES[0]
    medicine_id = MEDICINES[0][0]
    with open_database(path) as db:
        db.execute("UPDATE inventory SET quantity=0 WHERE facility=? AND lot_id IN (SELECT id FROM lots WHERE medicine_id=?)", (facility, medicine_id))
        db.execute("UPDATE inventory SET quantity=50 WHERE facility=? AND lot_id='LOT-01-01'", (facility,))
        db.execute("UPDATE lots SET expires_on=date('now','+2 day') WHERE id='LOT-01-01'")
        forecast, _ = forecast_demand(db)
        daily = forecast[(facility, medicine_id)]
        expected = projected_shortfall(db, facility, medicine_id, daily, 7)
        create_proposals(db)
        proposal = db.execute("SELECT quantity FROM transfers WHERE destination=? AND medicine_id=? AND status='pending'", (facility, medicine_id)).fetchone()
        assert proposal["quantity"] == expected
        assert expected > max(0, math.ceil(daily * 7 - 50))


# this test prevents today-usable but horizon-expired stock from hiding procurement need
def test_procurement_uses_projected_shortfall_and_ignores_pending_proposals(tmp_path):
    path = tmp_path / "procurement.sqlite3"
    initialize_database(path)
    facility = FACILITIES[0]
    medicine_id = MEDICINES[0][0]
    with open_database(path) as db:
        db.execute("UPDATE inventory SET quantity=50 WHERE facility=? AND lot_id='LOT-01-01'", (facility,))
        db.execute("UPDATE lots SET expires_on=date('now','+2 day') WHERE id='LOT-01-01'")
        db.execute("INSERT INTO transfers VALUES ('TR-PENDING-1', ?, 'Elm Hospital', ?, 'LOT-02-01', 40, 2, 'pending', 'not confirmed', date('now'))", (medicine_id, facility))
        dashboard = build_dashboard(db)
        expected = next(row for row in dashboard["procurement"] if row["facility"] == facility and row["medicine"] == MEDICINES[0][1])
        forecast, _ = forecast_demand(db)
        lead = db.execute("SELECT lead_days FROM procurement_orders WHERE facility=? AND medicine_id=?", (facility, medicine_id)).fetchone()[0]
        shortfall = projected_shortfall(db, facility, medicine_id, forecast[(facility, medicine_id)], lead + 7)
        assert expected["quantity"] == shortfall


# this test ensures in-transit supply is counted only when it survives until arrival
def test_stockout_projection_uses_fefo_and_filters_expired_arrivals(tmp_path):
    path = tmp_path / "projection.sqlite3"
    initialize_database(path)
    facility = FACILITIES[0]
    medicine_id = MEDICINES[0][0]
    with open_database(path) as db:
        db.execute("UPDATE inventory SET quantity=0 WHERE facility=? AND lot_id IN (SELECT id FROM lots WHERE medicine_id=?)", (facility, medicine_id))
        db.execute("INSERT INTO lots VALUES ('LOT-LATE', ?, date('now','+30 day'))", (medicine_id,))
        db.execute("INSERT INTO inventory VALUES (?, 'LOT-LATE', 20)", (facility,))
        initial, _ = simulate_stock(db, facility, medicine_id, 5)
        assert initial == 4
        db.execute("INSERT INTO lots VALUES ('LOT-EXPIRES', ?, date('now','+1 day'))", (medicine_id,))
        db.execute("INSERT INTO transfers VALUES ('TR-EXPIRES', ?, 'Elm Hospital', ?, 'LOT-EXPIRES', 20, 2, 'in_transit', 'expires before arrival', date('now'))", (medicine_id, facility))
        remains, _ = simulate_stock(db, facility, medicine_id, 5)
        assert remains == 4


# this test verifies state replay is deterministic and never needs an auth or signing secret
def test_stateless_state_replay_requires_no_secret(monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.delenv("MEDSUPPLY_STATE_SECRET", raising=False)
    with TestClient(create_app()) as api:
        api.headers["Origin"] = "https://testserver"
        first = simulate(api).json()
        second = simulate(api, first["state"]).json()
        assert first["dashboard"] == second["dashboard"]
        assert second["state"] == first["state"]


# this test makes missing model dependencies a Vercel startup error instead of a fallback
def test_vercel_startup_requires_scikit_learn(monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setitem(sys.modules, "sklearn.ensemble", None)
    with pytest.raises(RuntimeError, match="scikit-learn is required"):
        create_app()


# this test proves CI and deployment execute the trained holdout model by default
def test_random_forest_holdout_beats_training_mean_baseline():
    from sklearn.ensemble import RandomForestRegressor

    assert RandomForestRegressor.__name__ == "RandomForestRegressor"
    with client() as api:
        response = simulate(api)
        assert response.status_code == 200
        validation = response.json()["dashboard"]["model"]["validation"]
        assert response.json()["dashboard"]["model"]["name"] == "scikit-learn random forest"
        assert validation["method"] == "chronological holdout, final 14 days"
        assert validation["observations"] == 224
        assert validation["mae"] < validation["training_mean_baseline_mae"]


# this test proves scenario replay reuses the fitted model and scales cached predictions
def test_forecast_cache_reuses_training_across_demand_multipliers(tmp_path, monkeypatch):
    from sklearn.ensemble import RandomForestRegressor

    original_fit = RandomForestRegressor.fit
    fit_calls = []

    # this wrapper counts actual estimator fits to detect replay-driven retraining
    def counted_fit(model, features, values):
        fit_calls.append(1)
        return original_fit(model, features, values)

    monkeypatch.setattr(RandomForestRegressor, "fit", counted_fit)
    cached_forecast.cache_clear()
    path = tmp_path / "cached-forecast.sqlite3"
    initialize_database(path)
    with open_database(path) as db:
        first, report = forecast_demand(db)
        db.execute("UPDATE settings SET value='2.0' WHERE key='demand_multiplier'")
        second, _ = forecast_demand(db)
        assert report["name"] == "scikit-learn random forest"
        assert len(fit_calls) == 1
        assert second == {key: value * 2 for key, value in first.items()}


# this test bounds cold default-scenario response time on the required trained model
def test_default_scenario_response_latency_is_bounded():
    cached_forecast.cache_clear()
    with client() as api:
        initial = simulate(api).json()
        cached_forecast.cache_clear()
        state = {**initial["state"], "demand_multiplier": 1.2, "actions": [{"action": "scenario", "demand_multiplier": 1.2}]}
        started = perf_counter()
        response = simulate(api, state)
        elapsed = perf_counter() - started
        assert response.status_code == 200
        assert response.json()["dashboard"]["model"]["name"] == "scikit-learn random forest"
        assert elapsed < 5.0, f"cold default scenario response took {elapsed:.2f}s"
