# Optional shared simulation API

The shared API is an authenticated, synthetic simulation mode, distinct from the existing unauthenticated guest simulator. Transfer decisions change only the shared simulation projection; they never authorize or create physical shipments and do not establish clinical or operational suitability.

## Exact API contract

All paths are under `/api/shared`. Every request requires `Authorization: Bearer <Supabase access token>`; PUTs also require `Content-Type: application/json`. Request bodies are limited to 4096 bytes; extra fields are rejected.

| Method and path | Request | Success response |
| --- | --- | --- |
| `GET /api/shared/scenario` | — | `{version, demand_multiplier, origin_date, dashboard, updated_at}` |
| `PUT /api/shared/scenario` | `{"expected_version": 1, "demand_multiplier": 1.25}`; multiplier range `[0.25, 3.0]` | Same shape as scenario GET |
| `PUT /api/shared/transfer-decision` | `{"expected_version": 1, "action": "approve", "transfer_id": "TR-0003"}`; action is `approve` or `reject` | Same shape as scenario GET |
| `PUT /api/shared/reset` | `{"expected_version": 1}`; requires explicit operator confirmation in the UI | Same shape as scenario GET |
| `GET /api/shared/audit?limit=50` | `limit` optional, integer 1–100, default 50 | Array of audit records |

`dashboard` is the existing simulator dashboard object. Its `as_of` equals the returned ISO `origin_date` (`YYYY-MM-DD`). `updated_at` is a PostgreSQL timestamp. Audit records have `{version, actor_user_id, event, previous_demand_multiplier, demand_multiplier, details, recorded_at}`. Events are `scenario.updated`, `transfer.approved`, `transfer.rejected`, and `scenario.reset`. Scenario `details` is `{"action":"scenario"}`; transfer details are `{"action":"approve|reject","transfer_id":"TR-0003"}`; reset details are `{"action":"reset","cleared_actions":true}`. Reset appends audit and never deletes/truncates earlier audit entries.

Expected errors use FastAPI's `{ "detail": "..." }` response: `400` malformed JSON; `401` missing/invalid token; `403` valid identity not enabled in the allowlist (also cross-origin mutation); `409` stale version or replay-unsafe decision/history; `413` oversized body; `422` invalid fields/ranges/extra fields; `503` unavailable configuration, dependencies, database, or JWKS service. An unknown or no-longer-present proposal returns `404`. At 100 stored actions, scenario and transfer writes return `409` with an instruction to use the explicit versioned reset endpoint. A stale reset returns `409` and instructs the operator to refresh before confirming. Clients must refetch after `409` and ask the operator to review; never retry automatically using the new version.

Each write compares `expected_version` while holding `SELECT ... FOR UPDATE`; it replays canonical history, increments version, updates scenario data, and inserts audit in one PostgreSQL transaction. At one version, concurrent writes therefore yield one success and one `409`. Reset clears only bounded simulation actions, restores multiplier `1.0`, keeps immutable `origin_date`, advances version, and appends `scenario.reset` atomically. It is not an audit deletion or a return to an earlier version. The backend does not accept browser history, actor IDs, timestamps, or dashboards as authoritative.

## Immutable simulation timeline

`origin_date` is persisted on the singleton scenario and cannot be changed by the runtime role. It anchors seeded inventory lots, demand history, proposal IDs, expiry/arrival calculations, and dashboard `as_of`. Every shared read and write reconstructs the simulator with `simulation_database(origin_date=...)`, which calls `initialize_database(origin_date=...)`; replay never reseeds from the current wall clock. This is deliberately a frozen snapshot: simulated time does not advance on later calendar days. The regression test advances the mocked clock by a day and checks the approved proposal remains byte-for-byte identical in the replayed dashboard.

If a deployed database already has action history but no saved origin date, do not backfill `CURRENT_DATE` blindly: that may remap proposal IDs. Recover the true initial simulation date from trusted deployment/audit records and migrate it before enabling replay. If it cannot be established, do not replay the old actions as though their identity were known.

## Supabase/Postgres setup and permissions

Create a Supabase project on the Free plan (review Marketplace billing before connecting it to Vercel), a private `shared_private` schema, and a restricted non-owning `fieldnote_shared_runtime` login role. The role needs schema `USAGE`, allowlist `SELECT`, scenario `SELECT` and column-level `UPDATE` only for `version`, `demand_multiplier`, `actions`, and `updated_at`, and audit `SELECT, INSERT`; it must not update `origin_date` or mutate/delete/truncate audit. Keep the schema out of exposed Data API schemas and deny `anon` and `authenticated` grants. Configure bounded lock and statement timeouts; use the Supabase shared transaction pooler and TLS.

Create `fieldnote_shared_runtime` as a non-owning login role in the SQL editor before running the grants. Set a strong, unique password through your approved database administration workflow; never commit it or paste it into chat. For Supabase’s shared transaction pooler, the database username is `fieldnote_shared_runtime.<project-ref>`; use the pooler host and transaction port from the project’s **Connect** panel and preserve TLS. URL-encode special characters in the password. Keep this restricted connection string in the Vercel server-side `SHARED_DATABASE_URL` secret, not in a `VITE_` variable. The schema setup below requires administrator privileges and is separate from that restricted runtime connection.

The following is the table/grant shape (create the login role first and run as an administrator):

```sql
CREATE SCHEMA shared_private;
REVOKE ALL ON SCHEMA shared_private FROM PUBLIC, anon, authenticated;
CREATE TABLE shared_private.shared_access (
  user_id uuid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE shared_private.shared_scenario (
  singleton smallint PRIMARY KEY CHECK (singleton = 1),
  version bigint NOT NULL CHECK (version >= 1),
  demand_multiplier double precision NOT NULL CHECK (demand_multiplier BETWEEN 0.25 AND 3.0),
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  origin_date date NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE shared_private.shared_audit (
  scenario_version bigint PRIMARY KEY,
  actor_user_id uuid NOT NULL,
  event_type text NOT NULL CONSTRAINT shared_audit_event_type_check
    CHECK (event_type IN ('scenario.updated', 'scenario.reset', 'transfer.approved', 'transfer.rejected')),
  previous_demand_multiplier double precision NOT NULL,
  demand_multiplier double precision NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO shared_private.shared_scenario (singleton, version, demand_multiplier, origin_date)
VALUES (1, 1, 1.0, CURRENT_DATE);
REVOKE ALL ON ALL TABLES IN SCHEMA shared_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA shared_private TO fieldnote_shared_runtime;
GRANT SELECT ON shared_private.shared_access, shared_private.shared_scenario, shared_private.shared_audit TO fieldnote_shared_runtime;
GRANT UPDATE (version, demand_multiplier, actions, updated_at)
  ON shared_private.shared_scenario TO fieldnote_shared_runtime;
GRANT INSERT ON shared_private.shared_audit TO fieldnote_shared_runtime;
REVOKE UPDATE, DELETE, TRUNCATE ON shared_private.shared_audit FROM fieldnote_shared_runtime;
```

For an already deployed audit table, apply this controlled migration before enabling resets; it changes only the allowed event values and retains every existing record:

```sql
ALTER TABLE shared_private.shared_audit
  DROP CONSTRAINT IF EXISTS shared_audit_event_type_check;
ALTER TABLE shared_private.shared_audit
  ADD CONSTRAINT shared_audit_event_type_check
  CHECK (event_type IN ('scenario.updated', 'scenario.reset', 'transfer.approved', 'transfer.rejected'));
```

Provision Supabase Auth users administratively (no public sign-up) and explicitly enable their UUIDs in `shared_access`. Configure server-side Vercel variables: `SUPABASE_URL` (project HTTPS URL), secret `SHARED_DATABASE_URL` (restricted role transaction-pooler URL), `SHARED_DATABASE_SSLMODE` (`require` default or `verify-full`; `disable` only for loopback tests), and optional `SHARED_DB_SCHEMA` (default `shared_private`). Enable asymmetric ES256 or RS256 Supabase signing. The API verifies issuer, `aud=authenticated`, expiry, issued-at, UUID subject, and fetched JWKS; it does not use a signing secret. Runtime dependencies are `PyJWT[crypto]>=2.10,<3` and `psycopg[binary]>=3.2,<4` (already in both Python manifests).

## Frontend and current enablement

The current workspace includes a separate shared-mode sign-in/actions UI. Configure build-time public variables `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`; the publishable key is not a secret. The UI uses Supabase Auth for existing provisioned users, sends the access token only to `/api/shared/*`, renders returned canonical state/version, requires confirmation for transfer decisions and history reset, refreshes audit, and leaves guest history separate. Reset confirmation explains that actions are cleared and multiplier returns to 1 while the origin date and audit remain unchanged. Never put database credentials, service-role keys, or signing secrets in `VITE_` variables.

The router is mounted and dependencies are present in this workspace. Supabase/database/frontend configuration is not present in this environment, so hosted authentication and live deployment remain disabled until the project is created, its restricted DB role/schema is provisioned, users are allowlisted, and the Vercel variables above are configured. Supabase Free projects may pause after inactivity and lack automatic backups; do not add paid services without approval.

## Verification

`apps/api/test_shared.py` uses a disposable loopback PostgreSQL test database with a name containing `test`; it creates an isolated schema and restricted role and does not create hosted resources. Run with `SHARED_TEST_DATABASE_URL` set. The tests cover access/JWT validation, scoped permissions, date-anchor immutability, next-day replay stability, audit behavior, stale/concurrent writes, decision validation and rollback. The shared API suite passed against local PostgreSQL; frontend production build passed. UI behavior against a configured hosted Supabase project remains unverified.
