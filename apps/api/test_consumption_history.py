from datetime import date, timedelta

from fastapi.testclient import TestClient

from main import FACILITIES, MEDICINES, create_app, simulation_database
from apps.api import shared


ORIGIN_DATE = (date.today() - timedelta(days=30)).isoformat()


# this client exercises the same-origin API contract used by the browser
def api_client():
    api = TestClient(create_app())
    api.headers.update({"Origin": "http://testserver"})
    return api


# this request fixes replay time while keeping scenario inputs explicit
def simulate(api, *, actions=None, demand_multiplier=1.0):
    return api.post(
        "/api/simulate",
        json={
            "origin_date": ORIGIN_DATE,
            "demand_multiplier": demand_multiplier,
            "actions": actions or [],
        },
    )


# this test labels held-out observations as evaluation data alongside the prior model forecast
def test_consumption_history_exposes_fourteen_evaluation_points_for_each_forecast():
    with api_client() as api:
        response = simulate(api)
        assert response.status_code == 200
        baseline = response.json()
        assert set(baseline) == {"dashboard", "state"}
        history = baseline["dashboard"]["consumption_history"]
        risks = baseline["dashboard"]["risks"]

        assert len(history) == len(risks) == len(FACILITIES) * len(MEDICINES)
        assert baseline["dashboard"]["model"]["validation"]["method"] == "chronological holdout, final 14 days"
        assert "Seven-day demand forecast" in baseline["dashboard"]["model"]["description"]
        risk_by_id = {risk["id"]: risk for risk in risks}
        history_by_id = {item["id"]: item for item in history}
        medicine_ids = {name: medicine_id for medicine_id, name in MEDICINES}
        assert history_by_id.keys() == risk_by_id.keys()

        expected_dates = [
            (date.fromisoformat(ORIGIN_DATE) - timedelta(days=days_ago)).isoformat()
            for days_ago in range(13, -1, -1)
        ]
        with simulation_database(origin_date=date.fromisoformat(ORIGIN_DATE)) as db:
            demand_rows = db.execute(
                "SELECT facility, medicine_id, day, quantity FROM demand WHERE day <= ? ORDER BY facility, medicine_id, day",
                (ORIGIN_DATE,),
            ).fetchall()
        raw_history = {}
        for row in demand_rows:
            key = (row["facility"], row["medicine_id"])
            raw_history.setdefault(key, []).append({"date": row["day"], "quantity": round(float(row["quantity"]), 2)})
        raw_history = {key: values[-14:] for key, values in raw_history.items()}
        for item in history:
            risk = risk_by_id[item["id"]]
            assert set(item) == {"id", "facility", "medicine", "daily_demand", "observations"}
            assert item["facility"] == risk["facility"]
            assert item["medicine"] == risk["medicine"]
            assert item["id"] == f'{item["facility"]}|{medicine_ids[item["medicine"]]}'
            assert item["daily_demand"] == risk["daily_demand"]
            observations = item["observations"]
            assert len(observations) == 14
            assert [observation["date"] for observation in observations] == expected_dates
            assert all(isinstance(observation["quantity"], (int, float)) for observation in observations)
            assert all(observation["quantity"] > 0 for observation in observations)
            assert observations == raw_history[(item["facility"], medicine_ids[item["medicine"]])]

        repeated = simulate(api).json()
        assert repeated["state"]["origin_date"] == ORIGIN_DATE
        assert repeated["dashboard"]["consumption_history"] == history


# this test ensures scenario replay changes forecasts without rewriting history and can reset
def test_consumption_history_is_scenario_independent_and_resettable():
    with api_client() as api:
        baseline = simulate(api).json()
        pending = next(item for item in baseline["dashboard"]["transfers"] if item["status"] == "pending")
        transfer = simulate(api, actions=[{"action": "approve", "transfer_id": pending["id"]}]).json()
        scenario_action = [{"action": "scenario", "demand_multiplier": 1.5}]
        scenario = simulate(api, actions=scenario_action, demand_multiplier=1.5).json()
        scenario_replay = simulate(api, actions=scenario_action, demand_multiplier=1.5).json()

        baseline_history = baseline["dashboard"]["consumption_history"]
        transfer_history = transfer["dashboard"]["consumption_history"]
        scenario_history = scenario["dashboard"]["consumption_history"]
        baseline_by_id = {item["id"]: item for item in baseline_history}
        scenario_by_id = {item["id"]: item for item in scenario_history}
        scenario_risks = {risk["id"]: risk for risk in scenario["dashboard"]["risks"]}
        assert [item["observations"] for item in transfer_history] == [item["observations"] for item in baseline_history]
        assert scenario["state"]["origin_date"] == ORIGIN_DATE
        assert scenario_history == scenario_replay["dashboard"]["consumption_history"]
        assert scenario_history == [
            {**baseline_by_id[item["id"]], "daily_demand": item["daily_demand"]}
            for item in scenario_history
        ]
        assert all(item["daily_demand"] == scenario_risks[item["id"]]["daily_demand"] for item in scenario_history)
        assert any(
            scenario_by_id[risk["id"]]["daily_demand"] > risk["daily_demand"]
            for risk in baseline["dashboard"]["risks"]
        )

        reset = simulate(api).json()
        assert reset["state"]["demand_multiplier"] == 1.0
        assert reset["state"]["actions"] == []
        assert reset["state"]["origin_date"] == ORIGIN_DATE
        assert reset["dashboard"]["consumption_history"] == baseline_history
        assert [risk["daily_demand"] for risk in reset["dashboard"]["risks"]] == [
            risk["daily_demand"] for risk in baseline["dashboard"]["risks"]
        ]


# this test protects nested history in dashboards rebuilt by shared replay
def test_shared_dashboard_replay_includes_evaluation_history_with_forecast():
    origin_date = date.fromisoformat(ORIGIN_DATE)
    dashboard = shared._build_dashboard(
        [{"action": "scenario", "demand_multiplier": 1.5}],
        1.5,
        origin_date,
    )

    assert dashboard["as_of"] == ORIGIN_DATE
    assert len(dashboard["consumption_history"]) == len(dashboard["risks"])
    risks = {risk["id"]: risk for risk in dashboard["risks"]}
    for item in dashboard["consumption_history"]:
        assert item["daily_demand"] == risks[item["id"]]["daily_demand"]
        assert len(item["observations"]) == 14
        assert item["observations"][-1]["date"] == ORIGIN_DATE
