from __future__ import annotations

import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlsplit

import jwt
import psycopg
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg import sql
from psycopg.types.json import Jsonb

from apps.api import shared


# this test verifies shared action replay remains pinned to its stored origin date
def test_shared_dashboard_replay_uses_explicit_origin_date(monkeypatch):
    from apps.api import main

    origin_date = date(2025, 1, 15)
    original_validate = main.SimulationState.model_validate
    validated = {}

    # this wrapper records the immutable shared date supplied to simulator state
    def capture_origin(cls, value, *args, **kwargs):
        validated["origin_date"] = value.get("origin_date")
        return original_validate(value, *args, **kwargs)

    monkeypatch.setattr(main.SimulationState, "model_validate", classmethod(capture_origin))
    dashboard = shared._build_dashboard(
        [{"action": "scenario", "demand_multiplier": 1.2}],
        1.2,
        origin_date,
    )
    assert validated["origin_date"] == origin_date
    assert dashboard["as_of"] == origin_date.isoformat()


# this fixture creates isolated database objects only in an explicitly named local test database
@pytest.fixture
def shared_db(monkeypatch):
    admin_url = os.getenv("SHARED_TEST_DATABASE_URL", "")
    if not admin_url:
        pytest.skip("set SHARED_TEST_DATABASE_URL to a disposable local PostgreSQL test database")
    parts = urlsplit(admin_url)
    database_name = parts.path.lstrip("/")
    if parts.scheme not in {"postgres", "postgresql"} or parts.hostname not in {"localhost", "127.0.0.1", "::1"}:
        pytest.fail("SHARED_TEST_DATABASE_URL must point to loopback PostgreSQL")
    if "test" not in database_name.lower():
        pytest.fail("SHARED_TEST_DATABASE_URL database name must include test")
    schema = f"shared_test_{uuid.uuid4().hex[:16]}"
    role = f"shared_test_{uuid.uuid4().hex[:12]}"
    role_password = uuid.uuid4().hex
    user_id = uuid.uuid4()
    with psycopg.connect(admin_url, sslmode="disable", autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
        admin.execute(
            sql.SQL(
                "CREATE TABLE {}.shared_access (user_id uuid PRIMARY KEY, enabled boolean NOT NULL DEFAULT true)"
            ).format(sql.Identifier(schema))
        )
        admin.execute(
            sql.SQL(
                "CREATE TABLE {}.shared_scenario (singleton smallint PRIMARY KEY CHECK (singleton = 1), "
                "version bigint NOT NULL CHECK (version >= 1), demand_multiplier double precision NOT NULL "
                "CHECK (demand_multiplier BETWEEN 0.25 AND 3.0), actions jsonb NOT NULL DEFAULT '[]'::jsonb, "
                "origin_date date NOT NULL, "
                "updated_at timestamptz NOT NULL DEFAULT clock_timestamp())"
            ).format(sql.Identifier(schema))
        )
        admin.execute(
            sql.SQL(
                "CREATE TABLE {}.shared_audit (scenario_version bigint PRIMARY KEY, actor_user_id uuid NOT NULL, "
                "event_type text NOT NULL CHECK (event_type IN ('scenario.updated', 'scenario.reset', 'transfer.approved', 'transfer.rejected')), "
                "previous_demand_multiplier double precision NOT NULL, demand_multiplier double precision NOT NULL, "
                "details jsonb NOT NULL DEFAULT '{{}}'::jsonb, "
                "recorded_at timestamptz NOT NULL DEFAULT clock_timestamp())"
            ).format(sql.Identifier(schema))
        )
        admin.execute(
            sql.SQL("INSERT INTO {}.shared_access (user_id) VALUES (%s)").format(sql.Identifier(schema)),
            (user_id,),
        )
        origin_date = date(2025, 1, 15)
        admin.execute(
            sql.SQL("INSERT INTO {}.shared_scenario (singleton, version, demand_multiplier, origin_date) VALUES (1, 1, 1.0, %s)").format(sql.Identifier(schema)),
            (origin_date,),
        )
        admin.execute(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(sql.Identifier(role), sql.Literal(role_password)))
        admin.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(sql.Identifier(schema), sql.Identifier(role)))
        admin.execute(
            sql.SQL("GRANT SELECT ON {}.shared_access TO {}").format(sql.Identifier(schema), sql.Identifier(role))
        )
        admin.execute(
            sql.SQL("GRANT SELECT ON {}.shared_scenario TO {}").format(sql.Identifier(schema), sql.Identifier(role))
        )
        admin.execute(
            sql.SQL("GRANT UPDATE (version, demand_multiplier, actions, updated_at) ON {}.shared_scenario TO {}").format(sql.Identifier(schema), sql.Identifier(role))
        )
        admin.execute(
            sql.SQL("GRANT SELECT, INSERT ON {}.shared_audit TO {}").format(sql.Identifier(schema), sql.Identifier(role))
        )
    runtime_url = f"postgresql://{role}:{role_password}@{parts.hostname}:{parts.port or 5432}/{database_name}"
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    monkeypatch.setenv("SHARED_DATABASE_URL", runtime_url)
    monkeypatch.setenv("SHARED_DATABASE_SSLMODE", "disable")
    monkeypatch.setenv("SHARED_DB_SCHEMA", schema)
    try:
        yield {"user_id": user_id, "schema": schema, "origin_date": origin_date}
    finally:
        with psycopg.connect(admin_url, sslmode="disable", autocommit=True) as admin:
            admin.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(schema)))
            admin.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))


# this fixture signs realistic bearer tokens while keeping key lookup local to the test process
@pytest.fixture
def test_signer(monkeypatch):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_key = private_key.public_key()
    monkeypatch.setattr(shared, "_signing_key", lambda token, jwks_url: public_key)

    # this signer issues short-lived test assertions without creating auth accounts
    def issue(user_id: uuid.UUID, **overrides):
        now = datetime.now(timezone.utc)
        claims = {
            "sub": str(user_id),
            "iss": "https://unit-test.supabase.co/auth/v1",
            "aud": "authenticated",
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(minutes=5)).timestamp()),
        }
        claims.update(overrides)
        return jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "test-key"})

    return issue


# this helper mounts the isolated router without changing the production application factory
def make_client() -> TestClient:
    app = FastAPI()
    app.include_router(shared.router)
    return TestClient(app)


# this helper builds bearer headers from a test-only signed token
def auth_headers(issue, user_id: uuid.UUID) -> dict[str, str]:
    return {"Authorization": f"Bearer {issue(user_id)}"}


# this test proves valid asymmetric Supabase-style claims resolve to their signed subject
def test_jwt_signature_and_claims_are_verified(monkeypatch, test_signer):
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    monkeypatch.setenv("SHARED_DATABASE_URL", "postgresql://local:local@127.0.0.1/test_shared")
    user_id = uuid.uuid4()
    assert shared.current_user(f"Bearer {test_signer(user_id)}") == user_id


# this test rejects altered signatures before any database authorization can occur
def test_jwt_rejects_invalid_signature(monkeypatch, test_signer):
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    monkeypatch.setenv("SHARED_DATABASE_URL", "postgresql://local:local@127.0.0.1/test_shared")
    token = test_signer(uuid.uuid4())
    altered = token[:-1] + ("A" if token[-1] != "A" else "B")
    with pytest.raises(Exception) as raised:
        shared.current_user(f"Bearer {altered}")
    assert getattr(raised.value, "status_code", None) == 401


# this test rejects symmetric signatures even when a signing key resolver returns a key
def test_jwt_rejects_symmetric_algorithm(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    monkeypatch.setenv("SHARED_DATABASE_URL", "postgresql://local:local@127.0.0.1/test_shared")
    monkeypatch.setattr(shared, "_signing_key", lambda token, jwks_url: "not-a-hmac-key")
    now = datetime.now(timezone.utc)
    token = jwt.encode(
        {
            "sub": str(uuid.uuid4()),
            "iss": "https://unit-test.supabase.co/auth/v1",
            "aud": "authenticated",
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(minutes=5)).timestamp()),
        },
        "test-hmac-key-that-is-at-least-32-bytes-long",
        algorithm="HS256",
    )
    with pytest.raises(Exception) as raised:
        shared.current_user(f"Bearer {token}")
    assert getattr(raised.value, "status_code", None) == 401


# this test rejects invalid claims and unsupported signing algorithms
@pytest.mark.parametrize(
    "claims",
    [
        {"iss": "https://attacker.invalid/auth/v1"},
        {"aud": "anon"},
        {"exp": 1},
        {"sub": "not-a-user-uuid"},
    ],
)
def test_jwt_rejects_bad_issuer_audience_expiry_and_subject(monkeypatch, test_signer, claims):
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    monkeypatch.setenv("SHARED_DATABASE_URL", "postgresql://local:local@127.0.0.1/test_shared")
    user_id = uuid.uuid4()
    token = test_signer(user_id, **claims)
    with pytest.raises(Exception) as raised:
        shared.current_user(f"Bearer {token}")
    assert getattr(raised.value, "status_code", None) == 401


# this test keeps protected endpoints closed when hosted settings or bearer identity are absent
def test_missing_configuration_and_identity_fail_closed(monkeypatch):
    monkeypatch.delenv("SUPABASE_URL", raising=False)
    monkeypatch.delenv("SHARED_DATABASE_URL", raising=False)
    with pytest.raises(Exception) as no_token:
        shared.current_user(None)
    assert getattr(no_token.value, "status_code", None) == 401
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    with pytest.raises(Exception) as no_database:
        shared.current_user("Bearer invalid")
    assert getattr(no_database.value, "status_code", None) == 503


# this test refuses plaintext database connections to hosted postgres endpoints
def test_remote_database_requires_tls(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://unit-test.supabase.co")
    monkeypatch.setenv("SHARED_DATABASE_URL", "postgresql://runtime:example@db.example.invalid/test_shared")
    monkeypatch.setenv("SHARED_DATABASE_SSLMODE", "disable")
    with pytest.raises(Exception) as raised:
        shared._settings()
    assert getattr(raised.value, "status_code", None) == 503


# this test verifies allowlisted users can update canonical state and read its durable audit event
def test_shared_scenario_update_and_audit(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    initial = client.get("/api/shared/scenario", headers=headers)
    assert initial.status_code == 200, initial.text
    assert initial.json()["version"] == 1
    assert initial.json()["origin_date"] == shared_db["origin_date"].isoformat()
    assert initial.json()["dashboard"]["as_of"] == shared_db["origin_date"].isoformat()
    updated = client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 1, "demand_multiplier": 1.5},
    )
    assert updated.status_code == 200
    assert updated.json()["version"] == 2
    assert updated.json()["demand_multiplier"] == 1.5
    assert updated.json()["origin_date"] == shared_db["origin_date"].isoformat()
    audit = client.get("/api/shared/audit", headers=headers)
    assert audit.status_code == 200
    assert audit.json() == [
        {
            "version": 2,
            "actor_user_id": str(shared_db["user_id"]),
            "event": "scenario.updated",
            "previous_demand_multiplier": 1.0,
            "demand_multiplier": 1.5,
            "details": {"action": "scenario"},
            "recorded_at": audit.json()[0]["recorded_at"],
        }
    ]


# this test proves the runtime database role cannot rewrite or delete audit history
def test_audit_is_append_only_for_runtime_role(shared_db):
    with shared._connect(shared._settings()) as connection:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            connection.execute(
                sql.SQL("UPDATE {}.shared_audit SET event_type = 'scenario.updated'").format(
                    sql.Identifier(shared_db["schema"])
                )
            )
    with shared._connect(shared._settings()) as connection:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            connection.execute(
                sql.SQL("DELETE FROM {}.shared_audit").format(sql.Identifier(shared_db["schema"]))
            )


# this test proves the runtime role cannot change the simulation timeline anchor
def test_shared_origin_date_is_immutable_to_runtime_role(shared_db):
    with shared._connect(shared._settings()) as connection:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            connection.execute(
                sql.SQL("UPDATE {}.shared_scenario SET origin_date = origin_date + 1").format(
                    sql.Identifier(shared_db["schema"])
                )
            )


# this test rejects disabled access-list entries without exposing shared state
def test_unlisted_users_cannot_read_or_write(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, uuid.uuid4())
    assert client.get("/api/shared/scenario", headers=headers).status_code == 403
    assert client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 1, "demand_multiplier": 1.5},
    ).status_code == 403
    assert client.put(
        "/api/shared/reset",
        headers=headers,
        json={"expected_version": 1},
    ).status_code == 403


# this test ensures updates require the current canonical version and never trust client identity fields
def test_stale_or_extra_fields_are_rejected(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    stale = client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 2, "demand_multiplier": 1.5},
    )
    forged = client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 1, "demand_multiplier": 1.5, "actor_user_id": str(uuid.uuid4())},
    )
    assert stale.status_code == 409
    assert forged.status_code == 422


# this test proves capped history requires a versioned reset that preserves audit and restores writes
def test_shared_history_cap_reset_preserves_audit_and_rejects_stale_version(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    changed = client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 1, "demand_multiplier": 1.5},
    )
    assert changed.status_code == 200
    full_history = [{"action": "scenario", "demand_multiplier": 1.5} for _ in range(100)]
    with psycopg.connect(os.environ["SHARED_TEST_DATABASE_URL"], sslmode="disable", autocommit=True) as admin:
        admin.execute(
            sql.SQL("UPDATE {}.shared_scenario SET actions = %s").format(sql.Identifier(shared_db["schema"])),
            (Jsonb(full_history),),
        )

    capped_scenario = client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 2, "demand_multiplier": 1.25},
    )
    capped_transfer = client.put(
        "/api/shared/transfer-decision",
        headers=headers,
        json={"expected_version": 2, "action": "approve", "transfer_id": "TR-0003"},
    )
    assert capped_scenario.status_code == 409
    assert "reset endpoint" in capped_scenario.json()["detail"]
    assert capped_transfer.status_code == 409
    assert "reset endpoint" in capped_transfer.json()["detail"]

    stale_reset = client.put("/api/shared/reset", headers=headers, json={"expected_version": 1})
    assert stale_reset.status_code == 409
    assert "refresh before confirming reset" in stale_reset.json()["detail"]
    audit_before_reset = client.get("/api/shared/audit", headers=headers).json()
    assert [entry["event"] for entry in audit_before_reset] == ["scenario.updated"]

    reset = client.put("/api/shared/reset", headers=headers, json={"expected_version": 2})
    assert reset.status_code == 200, reset.text
    assert reset.json()["version"] == 3
    assert reset.json()["demand_multiplier"] == 1.0
    assert reset.json()["origin_date"] == shared_db["origin_date"].isoformat()
    assert reset.json()["dashboard"]["as_of"] == shared_db["origin_date"].isoformat()
    audit_after_reset = client.get("/api/shared/audit", headers=headers).json()
    assert [entry["event"] for entry in audit_after_reset] == ["scenario.reset", "scenario.updated"]
    assert audit_after_reset[0]["details"] == {"action": "reset", "cleared_actions": True}

    resumed = client.put(
        "/api/shared/scenario",
        headers=headers,
        json={"expected_version": 3, "demand_multiplier": 1.25},
    )
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["version"] == 4


# this test approves a cold-chain proposal through the simulator's real safety validators
def test_shared_transfer_approval_replays_cold_chain_constraints(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    response = client.put(
        "/api/shared/transfer-decision",
        headers=headers,
        json={"expected_version": 1, "action": "approve", "transfer_id": "TR-0003"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["version"] == 2
    assert response.json()["dashboard"]["transfers"]
    decision = next(row for row in response.json()["dashboard"]["transfers"] if row["id"] == "TR-0003")
    assert decision["status"] == "in_transit"
    history = client.get("/api/shared/scenario", headers=headers).json()
    assert history["version"] == 2
    audit = client.get("/api/shared/audit", headers=headers).json()
    assert audit[0]["event"] == "transfer.approved"
    assert audit[0]["details"] == {"action": "approve", "transfer_id": "TR-0003"}


# this test keeps approved proposal identity stable when a later request arrives on another calendar day
def test_shared_transfer_replay_is_stable_on_the_next_day(shared_db, test_signer, monkeypatch):
    from apps.api import main

    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    approved = client.put(
        "/api/shared/transfer-decision",
        headers=headers,
        json={"expected_version": 1, "action": "approve", "transfer_id": "TR-0003"},
    )
    assert approved.status_code == 200, approved.text
    transfer_before = next(
        item for item in approved.json()["dashboard"]["transfers"] if item["id"] == "TR-0003"
    )
    assert transfer_before["status"] == "in_transit"

    # this simulated wall clock crosses midnight without changing the canonical scenario date
    class NextDay(date):
        # this fixed wall clock proves replay does not reseed at request time
        @classmethod
        def today(cls):
            return cls(2025, 1, 16)

    monkeypatch.setattr(main, "date", NextDay)
    replayed = client.get("/api/shared/scenario", headers=headers)
    assert replayed.status_code == 200, replayed.text
    assert replayed.json()["origin_date"] == "2025-01-15"
    assert replayed.json()["dashboard"]["as_of"] == "2025-01-15"
    transfer_after = next(
        item for item in replayed.json()["dashboard"]["transfers"] if item["id"] == "TR-0003"
    )
    assert transfer_after == transfer_before


# this test commits valid transfer rejections into canonical replay history
def test_shared_transfer_rejection_is_replayed_and_audited(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    response = client.put(
        "/api/shared/transfer-decision",
        headers=headers,
        json={"expected_version": 1, "action": "reject", "transfer_id": "TR-0001"},
    )
    assert response.status_code == 200, response.text
    decision = next(row for row in response.json()["dashboard"]["transfers"] if row["id"] == "TR-0001")
    assert decision["status"] == "rejected"
    audit = client.get("/api/shared/audit", headers=headers).json()
    assert audit[0]["event"] == "transfer.rejected"
    assert audit[0]["details"] == {"action": "reject", "transfer_id": "TR-0001"}


# this test proves an invalid decision cannot advance state or write an audit event
def test_invalid_shared_transfer_decision_is_rolled_back(shared_db, test_signer):
    client = make_client()
    headers = auth_headers(test_signer, shared_db["user_id"])
    response = client.put(
        "/api/shared/transfer-decision",
        headers=headers,
        json={"expected_version": 1, "action": "approve", "transfer_id": "TR-9999"},
    )
    assert response.status_code == 404
    scenario = client.get("/api/shared/scenario", headers=headers)
    audit = client.get("/api/shared/audit", headers=headers)
    assert scenario.json()["version"] == 1
    assert audit.json() == []


# this test detects stale concurrent writes under the real database row lock
def test_concurrent_updates_allow_only_one_version(shared_db, test_signer):
    token_headers = auth_headers(test_signer, shared_db["user_id"])

    # this concurrent request uses the same observed version to expose stale writes
    def update(multiplier):
        with make_client() as client:
            return client.put(
                "/api/shared/scenario",
                headers=token_headers,
                json={"expected_version": 1, "demand_multiplier": multiplier},
            ).status_code

    with ThreadPoolExecutor(max_workers=2) as executor:
        statuses = list(executor.map(update, [1.4, 1.6]))
    assert sorted(statuses) == [200, 409]
    with make_client() as client:
        history = client.get("/api/shared/audit", headers=token_headers)
    assert history.status_code == 200
    assert len(history.json()) == 1


# this test proves concurrent transfer decisions cannot both commit the same version
def test_concurrent_transfer_decisions_allow_only_one_version(shared_db, test_signer):
    token_headers = auth_headers(test_signer, shared_db["user_id"])

    # this concurrent request races on one observed shared version and proposal
    def approve():
        with make_client() as client:
            return client.put(
                "/api/shared/transfer-decision",
                headers=token_headers,
                json={"expected_version": 1, "action": "approve", "transfer_id": "TR-0003"},
            )

    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(lambda _: approve(), range(2)))
    assert sorted(response.status_code for response in responses) == [200, 409]
    with make_client() as client:
        scenario = client.get("/api/shared/scenario", headers=token_headers)
        audit = client.get("/api/shared/audit", headers=token_headers)
    assert scenario.status_code == 200
    assert scenario.json()["version"] == 2
    assert len(audit.json()) == 1
    assert audit.json()[0]["event"] == "transfer.approved"


# this test limits streamed request size before JSON parsing or database mutation
def test_oversized_update_body_is_rejected(shared_db, test_signer):
    client = make_client()
    response = client.put(
        "/api/shared/scenario",
        headers=auth_headers(test_signer, shared_db["user_id"]),
        content=b" " * (shared.MAX_BODY_BYTES + 1),
    )
    assert response.status_code == 413
