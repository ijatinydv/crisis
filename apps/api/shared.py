from __future__ import annotations

import ipaddress
import json
import os
import re
from dataclasses import dataclass
from datetime import date
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

router = APIRouter(prefix="/api/shared", tags=["shared demo"])
MAX_BODY_BYTES = 4096
MAX_SHARED_ACTIONS = 100
ALLOWED_JWT_ALGORITHMS = ["ES256", "RS256"]


# this immutable configuration keeps hosted auth and storage endpoints explicit
@dataclass(frozen=True)
class SharedSettings:
    database_url: str
    database_sslmode: str
    database_schema: str
    supabase_url: str
    issuer: str
    jwks_url: str


# this request model rejects client supplied identity and audit metadata
class ScenarioUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    expected_version: int = Field(ge=1)
    demand_multiplier: float = Field(ge=0.25, le=3.0, allow_inf_nan=False)


# this request model restricts shared transfer decisions to actual simulator proposal identifiers
class TransferDecision(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    expected_version: int = Field(ge=1)
    action: Literal["approve", "reject"]
    transfer_id: str = Field(pattern=r"^TR-[0-9]{4,}$", max_length=24)


# this model makes destructive history clearing an explicit versioned action
class ResetScenario(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    expected_version: int = Field(ge=1)


# this configuration gate keeps missing or unsafe hosted settings from degrading access control
def _settings() -> SharedSettings:
    database_url = os.getenv("SHARED_DATABASE_URL", "").strip()
    supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    database_sslmode = os.getenv("SHARED_DATABASE_SSLMODE", "require").strip().lower()
    database_schema = os.getenv("SHARED_DB_SCHEMA", "shared_private").strip()
    if not database_url or not supabase_url:
        raise HTTPException(status_code=503, detail="shared service is not configured")
    database_parts = urlsplit(database_url)
    supabase_parts = urlsplit(supabase_url)
    if database_parts.scheme not in {"postgres", "postgresql"} or not database_parts.hostname:
        raise HTTPException(status_code=503, detail="shared service is not configured")
    if database_sslmode not in {"require", "verify-full", "disable"}:
        raise HTTPException(status_code=503, detail="shared service is not configured")
    try:
        is_loopback = ipaddress.ip_address(database_parts.hostname).is_loopback
    except ValueError:
        is_loopback = database_parts.hostname.lower() == "localhost"
    if database_sslmode == "disable" and not is_loopback:
        raise HTTPException(status_code=503, detail="shared service is not configured")
    if (
        supabase_parts.scheme != "https"
        or not supabase_parts.hostname
        or supabase_parts.username
        or supabase_parts.password
        or supabase_parts.path not in {"", "/"}
        or supabase_parts.query
        or supabase_parts.fragment
        or not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", database_schema)
    ):
        raise HTTPException(status_code=503, detail="shared service is not configured")
    normalized_url = f"https://{supabase_parts.netloc}"
    issuer = f"{normalized_url}/auth/v1"
    return SharedSettings(
        database_url=database_url,
        database_sslmode=database_sslmode,
        database_schema=database_schema,
        supabase_url=normalized_url,
        issuer=issuer,
        jwks_url=f"{issuer}/.well-known/jwks.json",
    )


# this connection helper enforces encrypted hosted database access and short failure timeouts
def _connect(settings: SharedSettings):
    try:
        import psycopg
    except ImportError as exc:
        raise HTTPException(status_code=503, detail="shared service dependencies are unavailable") from exc
    try:
        return psycopg.connect(
            settings.database_url,
            connect_timeout=3,
            sslmode=settings.database_sslmode,
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail="shared database is unavailable") from exc


# this key resolver obtains signing keys only from the configured Supabase project
def _signing_key(token: str, jwks_url: str):
    import jwt

    return jwt.PyJWKClient(jwks_url, timeout=3).get_signing_key_from_jwt(token).key


# this dependency verifies Supabase signatures and returns only the authenticated subject
def current_user(authorization: Annotated[str | None, Header()] = None) -> UUID:
    if not authorization:
        raise HTTPException(status_code=401, detail="bearer token required")
    scheme, separator, token = authorization.partition(" ")
    if not separator or scheme.lower() != "bearer" or not token.strip() or " " in token.strip():
        raise HTTPException(status_code=401, detail="invalid bearer token")
    settings = _settings()
    try:
        import jwt
        from jwt.exceptions import InvalidTokenError, PyJWKClientConnectionError, PyJWKClientError
    except ImportError as exc:
        raise HTTPException(status_code=503, detail="shared service dependencies are unavailable") from exc
    try:
        key = _signing_key(token.strip(), settings.jwks_url)
    except PyJWKClientConnectionError as exc:
        raise HTTPException(status_code=503, detail="identity provider is unavailable") from exc
    except PyJWKClientError as exc:
        raise HTTPException(status_code=401, detail="invalid bearer token") from exc
    except Exception as exc:
        raise HTTPException(status_code=503, detail="identity provider is unavailable") from exc
    try:
        claims = jwt.decode(
            token.strip(),
            key,
            algorithms=ALLOWED_JWT_ALGORITHMS,
            audience="authenticated",
            issuer=settings.issuer,
            options={"require": ["aud", "exp", "iat", "iss", "sub"]},
        )
        return UUID(claims["sub"])
    except (InvalidTokenError, ValueError, TypeError, KeyError) as exc:
        raise HTTPException(status_code=401, detail="invalid bearer token") from exc


# this helper quotes only validated schema names before building private table references
def _tables(schema: str) -> tuple[str, str, str]:
    prefix = f'"{schema}"'
    return (
        f"{prefix}.shared_access",
        f"{prefix}.shared_scenario",
        f"{prefix}.shared_audit",
    )


# this helper rebuilds a shared simulation at its immutable origin date
def _build_dashboard(
    actions: list[dict[str, object]],
    demand_multiplier: float,
    origin_date: date,
) -> dict[str, object]:
    from apps.api.main import SimulationState, build_dashboard, create_proposals, replay_actions, simulation_database

    try:
        state = SimulationState.model_validate({"demand_multiplier": demand_multiplier, "actions": actions, "origin_date": origin_date})
    except ValidationError as exc:
        raise HTTPException(status_code=409, detail="shared action history cannot be extended") from exc
    with simulation_database(origin_date=origin_date) as database:
        replay_actions(database, state)
        create_proposals(database)
        return build_dashboard(database)


# this check blocks users not explicitly enabled for shared state
def _require_access(connection, access_table: str, user_id: UUID) -> None:
    row = connection.execute(
        f"SELECT enabled FROM {access_table} WHERE user_id = %s",
        (user_id,),
    ).fetchone()
    if row is None or not row[0]:
        raise HTTPException(status_code=403, detail="shared demo access is not authorized")


# this helper translates absent database objects and transient failures into closed service errors
def _unavailable() -> HTTPException:
    return HTTPException(status_code=503, detail="shared service is unavailable")


# this endpoint returns canonical shared state only to users on the database allowlist
@router.get("/scenario")
def get_scenario(actor: Annotated[UUID, Depends(current_user)]):
    settings = _settings()
    access_table, scenario_table, _ = _tables(settings.database_schema)
    try:
        with _connect(settings) as connection:
            _require_access(connection, access_table, actor)
            row = connection.execute(
                f"SELECT version, demand_multiplier, actions, origin_date, updated_at FROM {scenario_table} WHERE singleton = 1"
            ).fetchone()
            if row is None:
                raise HTTPException(status_code=503, detail="shared scenario is not initialized")
            return {
                "version": row[0],
                "demand_multiplier": float(row[1]),
                "origin_date": row[3].isoformat(),
                "dashboard": _build_dashboard(row[2], float(row[1]), row[3]),
                "updated_at": row[4].isoformat(),
            }
    except HTTPException:
        raise
    except Exception as exc:
        raise _unavailable() from exc


# this parser bounds streamed JSON before validating its narrow update contract
async def _parse_update(
    request: Request,
    model: type[BaseModel] = ScenarioUpdate,
) -> BaseModel:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail="request body is too large")
        body.extend(chunk)
    try:
        value = json.loads(body)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=400, detail="request body must be valid JSON") from exc
    try:
        return model.model_validate(value)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="invalid shared scenario update") from exc


# this endpoint atomically versions shared scenario changes and records their authenticated actor
@router.put("/scenario")
async def update_scenario(
    request: Request,
    actor: Annotated[UUID, Depends(current_user)],
):
    payload = await _parse_update(request)
    settings = _settings()
    access_table, scenario_table, audit_table = _tables(settings.database_schema)
    try:
        with _connect(settings) as connection:
            _require_access(connection, access_table, actor)
            current = connection.execute(
                f"SELECT version, demand_multiplier, actions, origin_date FROM {scenario_table} WHERE singleton = 1 FOR UPDATE"
            ).fetchone()
            if current is None:
                raise HTTPException(status_code=503, detail="shared scenario is not initialized")
            version, previous_multiplier, actions, origin_date = current
            if payload.expected_version != version:
                raise HTTPException(status_code=409, detail="shared scenario version is stale")
            if len(actions) >= MAX_SHARED_ACTIONS:
                raise HTTPException(
                    status_code=409,
                    detail="shared history reached 100 actions; use the versioned reset endpoint after explicit confirmation",
                )
            next_actions = [*actions, {"action": "scenario", "demand_multiplier": payload.demand_multiplier}]
            dashboard = _build_dashboard(next_actions, payload.demand_multiplier, origin_date)
            updated = connection.execute(
                f"UPDATE {scenario_table} SET version = version + 1, demand_multiplier = %s, actions = %s, updated_at = clock_timestamp() "
                "WHERE singleton = 1 RETURNING version, demand_multiplier, updated_at",
                (payload.demand_multiplier, json.dumps(next_actions)),
            ).fetchone()
            connection.execute(
                f"INSERT INTO {audit_table} "
                "(scenario_version, actor_user_id, event_type, previous_demand_multiplier, demand_multiplier, details) "
                "VALUES (%s, %s, 'scenario.updated', %s, %s, %s)",
                (updated[0], actor, previous_multiplier, updated[1], json.dumps({"action": "scenario"})),
            )
            return {
                "version": updated[0],
                "demand_multiplier": float(updated[1]),
                "origin_date": origin_date.isoformat(),
                "dashboard": dashboard,
                "updated_at": updated[2].isoformat(),
            }
    except HTTPException:
        raise
    except Exception as exc:
        raise _unavailable() from exc


# this route transactionally replays shared history before accepting an audited transfer decision
@router.put("/transfer-decision")
async def decide_transfer(
    request: Request,
    actor: Annotated[UUID, Depends(current_user)],
):
    payload = await _parse_update(request, TransferDecision)
    settings = _settings()
    access_table, scenario_table, audit_table = _tables(settings.database_schema)
    try:
        with _connect(settings) as connection:
            _require_access(connection, access_table, actor)
            current = connection.execute(
                f"SELECT version, demand_multiplier, actions, origin_date FROM {scenario_table} WHERE singleton = 1 FOR UPDATE"
            ).fetchone()
            if current is None:
                raise HTTPException(status_code=503, detail="shared scenario is not initialized")
            version, demand_multiplier, actions, origin_date = current
            if payload.expected_version != version:
                raise HTTPException(status_code=409, detail="shared scenario version is stale")
            if len(actions) >= MAX_SHARED_ACTIONS:
                raise HTTPException(
                    status_code=409,
                    detail="shared history reached 100 actions; use the versioned reset endpoint after explicit confirmation",
                )
            next_actions = [*actions, {"action": payload.action, "transfer_id": payload.transfer_id}]
            dashboard = _build_dashboard(next_actions, float(demand_multiplier), origin_date)
            updated = connection.execute(
                f"UPDATE {scenario_table} SET version = version + 1, actions = %s, updated_at = clock_timestamp() "
                "WHERE singleton = 1 RETURNING version, demand_multiplier, updated_at",
                (json.dumps(next_actions),),
            ).fetchone()
            connection.execute(
                f"INSERT INTO {audit_table} "
                "(scenario_version, actor_user_id, event_type, previous_demand_multiplier, demand_multiplier, details) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (
                    updated[0],
                    actor,
                    "transfer.approved" if payload.action == "approve" else "transfer.rejected",
                    demand_multiplier,
                    demand_multiplier,
                    json.dumps({"action": payload.action, "transfer_id": payload.transfer_id}),
                ),
            )
            return {
                "version": updated[0],
                "demand_multiplier": float(updated[1]),
                "origin_date": origin_date.isoformat(),
                "dashboard": dashboard,
                "updated_at": updated[2].isoformat(),
            }
    except HTTPException:
        raise
    except Exception as exc:
        raise _unavailable() from exc


# this endpoint clears bounded replay history only after an authorized operator confirms its current version
@router.put("/reset")
async def reset_scenario(
    request: Request,
    actor: Annotated[UUID, Depends(current_user)],
):
    payload = await _parse_update(request, ResetScenario)
    settings = _settings()
    access_table, scenario_table, audit_table = _tables(settings.database_schema)
    try:
        with _connect(settings) as connection:
            _require_access(connection, access_table, actor)
            current = connection.execute(
                f"SELECT version, demand_multiplier, origin_date FROM {scenario_table} WHERE singleton = 1 FOR UPDATE"
            ).fetchone()
            if current is None:
                raise HTTPException(status_code=503, detail="shared scenario is not initialized")
            version, previous_multiplier, origin_date = current
            if payload.expected_version != version:
                raise HTTPException(status_code=409, detail="shared scenario version is stale; refresh before confirming reset")
            dashboard = _build_dashboard([], 1.0, origin_date)
            updated = connection.execute(
                f"UPDATE {scenario_table} SET version = version + 1, demand_multiplier = 1.0, actions = '[]'::jsonb, updated_at = clock_timestamp() "
                "WHERE singleton = 1 RETURNING version, demand_multiplier, updated_at"
            ).fetchone()
            connection.execute(
                f"INSERT INTO {audit_table} "
                "(scenario_version, actor_user_id, event_type, previous_demand_multiplier, demand_multiplier, details) "
                "VALUES (%s, %s, 'scenario.reset', %s, 1.0, %s)",
                (updated[0], actor, previous_multiplier, json.dumps({"action": "reset", "cleared_actions": True})),
            )
            return {
                "version": updated[0],
                "demand_multiplier": float(updated[1]),
                "origin_date": origin_date.isoformat(),
                "dashboard": dashboard,
                "updated_at": updated[2].isoformat(),
            }
    except HTTPException:
        raise
    except Exception as exc:
        raise _unavailable() from exc


# this endpoint exposes a bounded audit view to authorized demo participants
@router.get("/audit")
def get_audit(
    actor: Annotated[UUID, Depends(current_user)],
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
):
    settings = _settings()
    access_table, _, audit_table = _tables(settings.database_schema)
    try:
        with _connect(settings) as connection:
            _require_access(connection, access_table, actor)
            rows = connection.execute(
                f"SELECT scenario_version, actor_user_id, event_type, previous_demand_multiplier, "
                f"demand_multiplier, details, recorded_at FROM {audit_table} "
                "ORDER BY scenario_version DESC LIMIT %s",
                (limit,),
            ).fetchall()
            return [
                {
                    "version": row[0],
                    "actor_user_id": str(row[1]),
                    "event": row[2],
                    "previous_demand_multiplier": float(row[3]),
                    "demand_multiplier": float(row[4]),
                    "details": row[5],
                    "recorded_at": row[6].isoformat(),
                }
                for row in rows
            ]
    except HTTPException:
        raise
    except Exception as exc:
        raise _unavailable() from exc
