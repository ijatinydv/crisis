# Optional shared demo API

This isolated feature adds authenticated, database-backed shared scenario changes and simulated transfer decisions. It does not change the existing public guest simulator, create user accounts, approve physical shipments, or establish clinical or operational suitability. Guest requests remain unauthenticated simulations; they are not authorized actions and are not written to shared state or the audit log.

## Router contract

The new `apps/api/shared.py` exports `router` with these routes:

| Method and path | Behavior |
| --- | --- |
| `GET /api/shared/scenario` | Returns current version, multiplier, immutable `origin_date`, replayed dashboard, and database timestamp. |
| `PUT /api/shared/scenario` | Body: `{"expected_version": 1, "demand_multiplier": 1.25}`. Appends a scenario action and atomically updates canonical state and audit. |
| `PUT /api/shared/transfer-decision` | Body: `{"expected_version": 1, "action": "approve", "transfer_id": "TR-0003"}`. `action` is `approve` or `reject`; replays and validates the proposal before committing state and audit. |
| `GET /api/shared/audit?limit=50` | Returns up to 100 newest audit entries; `limit` is optional and ranges from 1 to 100. |

Successful scenario GET/PUT and transfer PUT responses have this shape:

```json
{
  "version": 2,
  "demand_multiplier": 1.25,
  "origin_date": "2025-01-15",
  "dashboard": { "as_of": "...", "transfers": [] },
  "updated_at": "..."
}
```

The dashboard uses the existing simulator response shape. Audit GET returns an array of `{ "version", "actor_user_id", "event", "previous_demand_multiplier", "demand_multiplier", "details", "recorded_at" }`. `details` is `{ "action": "scenario" }` or `{ "action": "approve"|"reject", "transfer_id": "TR-..." }`. Event values are `scenario.updated`, `transfer.approved`, and `transfer.rejected`.

Every route requires a bearer access token issued by the configured Supabase Auth project and a matching `shared_private.shared_access` row with `enabled = true`. A missing or invalid token returns `401`; a valid identity without an enabled allowlist record returns `403`; missing configuration, dependencies, schema, or an unavailable identity/database service returns `503`. Updates with a stale version return `409`; oversized streamed bodies return `413`. The update accepts only a bounded multiplier and expected version; extra fields such as actor, role, action, or timestamp are rejected. The actor comes from the verified JWT `sub`; event times come from PostgreSQL.

For frontend requests, send `Authorization: Bearer <access_token>` and `Content-Type: application/json` on PUTs. On `409`, refetch the scenario and let the operator review; never automatically retry using the new version. A decision must target a pending canonical proposal; missing IDs return `404`, and no-longer-pending or unsafe decisions return `409`. Successful decisions are **simulation only** and never authorize a physical shipment.

The canonical shared object stores the demand multiplier, immutable `origin_date`, and up to 100 typed actions in order. The date anchors seeded lots, demand history, transfer IDs, expiry/arrival calculations, and dashboard `as_of`. The backend lazily imports the simulator and explicitly reconstructs with `simulation_database(origin_date=...)` and `initialize_database(origin_date=...)`; replay never consults the later wall-clock date. This is a frozen simulation snapshot: simulated time does not advance day-to-day. The runtime role can update only version, multiplier, actions, and updated timestamp—not `origin_date`. Every decision is checked against the real proposal replay, including pending status, stock/reserves, lot expiry, cold-chain route compatibility, transport capacity, arrival timing, and destination need. Scenario changes preserve earlier transfer decisions. The shared row is locked with `SELECT ... FOR UPDATE` before checking one expected version; replay, updated JSON history, version increment, and audit insert occur inside the same PostgreSQL transaction. An invalid or stale decision rolls back without changing shared state or audit. Audit event types distinguish scenario updates and transfer approvals/rejections. The runtime role has no audit update/delete/truncate privilege. This is append-only for that role, not tamper-proof against database owners, compromised runtime credentials, or a compromised API.

## Parent integration and dependencies

The existing application is unchanged. To expose this optional router, the parent should import `router` from `apps.api.shared` and call `app.include_router(router)` while building the existing FastAPI app, before the frontend catch-all route is attached. Do not mount it unless the database schema, runtime role, dependencies, and hosted environment variables are configured. Existing guest routes should remain clearly separate and must not use this router's service identity or be described as authorized.

The root `pyproject.toml` and `apps/api/requirements.txt` currently include these runtime dependencies:

```toml
"PyJWT[crypto]>=2.10,<3",
"psycopg[binary]>=3.2,<4",
```

The imports in the isolated module are lazy; without those packages the router responds with `503` rather than weakening verification or falling back to guest behavior.

The browser sign-in is not implemented here. Use Supabase Auth with `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`; send the signed-in user's short-lived access token as `Authorization: Bearer ...`. Add sign-in-only access; do not add public sign-up or a client-side admin/role claim. A Supabase Auth user must be provisioned by an authorized project administrator and separately enabled in the database allowlist. The frontend publishable key may be public; no database URL, secret key, service-role key, or JWT signing secret may use a `VITE_` name or ship to the browser.

The shared UI should be a distinct mode from guest simulation. Fetch the canonical shared dashboard and version after sign-in; use returned transfer proposals for approve/reject controls and include that version on every decision. Replace local shared state with each successful response and refresh the audit feed. On `409`, refetch and require a human to review the new state; on `401`/`403`, show sign-in/access denial rather than passing guest state off as shared. Do not synchronize guest local history into the canonical database. Exercise accessible keyboard controls, confirmation, stale-version notices, and audit announcements before release.

## Supabase and Vercel setup

Create a Supabase project explicitly on the **Free** plan and connect it to the intended Vercel project. Confirm the chosen Marketplace billing plan before installation; Marketplace availability does not make every provider plan free. The Free plan can pause after about seven days of low database activity and does not include automatic backups, so a dormant public demo may require an administrator to resume the project. Never upgrade or add paid compute without explicit approval.

In Supabase, create a private schema, an application login role, and the three tables below as an administrator. Use the Supabase SQL editor or another approved admin path; do not put passwords in source control, issue text, or chat. Create the login role's password in the provider's secure credential flow and use its **shared transaction pooler** connection string from the Dashboard's Connect panel. Configure TLS (`sslmode=require` or stronger). The application role must not own these tables or the schema.

```sql
CREATE SCHEMA shared_private;
REVOKE ALL ON SCHEMA shared_private FROM PUBLIC;
REVOKE ALL ON SCHEMA shared_private FROM anon, authenticated;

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
    event_type text NOT NULL CHECK (event_type IN ('scenario.updated', 'transfer.approved', 'transfer.rejected')),
    previous_demand_multiplier double precision NOT NULL,
    demand_multiplier double precision NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO shared_private.shared_scenario (singleton, version, demand_multiplier, origin_date)
VALUES (1, 1, 1.0, CURRENT_DATE);

REVOKE ALL ON ALL TABLES IN SCHEMA shared_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA shared_private TO fieldnote_shared_runtime;
GRANT SELECT ON shared_private.shared_access TO fieldnote_shared_runtime;
GRANT SELECT ON shared_private.shared_scenario TO fieldnote_shared_runtime;
GRANT UPDATE (version, demand_multiplier, actions, updated_at) ON shared_private.shared_scenario TO fieldnote_shared_runtime;
GRANT SELECT, INSERT ON shared_private.shared_audit TO fieldnote_shared_runtime;
REVOKE UPDATE, DELETE, TRUNCATE ON shared_private.shared_audit FROM fieldnote_shared_runtime;
```

Create `fieldnote_shared_runtime` as a restricted login role before these grants, for example `CREATE ROLE fieldnote_shared_runtime WITH LOGIN NOINHERIT;`. Set its generated password through an approved secret flow and do not record the value here. Apply `ALTER ROLE fieldnote_shared_runtime SET lock_timeout = '3s';` and `ALTER ROLE fieldnote_shared_runtime SET statement_timeout = '5s';` for bounded requests. If the provider's pooler requires a project-qualified database username, use the exact transaction-pooler URI it shows for that role. Keep the schema out of the Supabase Data API's exposed schemas; also keep `anon` and `authenticated` without grants. This API uses the server-side database role and application allowlist, not Supabase client-side RLS claims.

Provision one Supabase Auth user through the project administrator workflow; public self-registration is not part of this feature. Obtain that user's UUID from the trusted Supabase dashboard, then allow the user explicitly:

```sql
INSERT INTO shared_private.shared_access (user_id, enabled)
VALUES ('<authorized-auth-user-uuid>', true);
```

Revoke access with `UPDATE shared_private.shared_access SET enabled = false WHERE user_id = '<uuid>';`. Do not grant the application role write access to this allowlist. A request rechecks the allowlist inside its database transaction; revocation blocks new checks after it commits, while an operation that already passed its check may finish.

Set these Vercel **server-side** variables for the deployment environment that is intended to use the feature:

| Variable | Value |
| --- | --- |
| `SUPABASE_URL` | Supabase project HTTPS URL; used to derive the exact issuer and `/.well-known/jwks.json` URL. |
| `SHARED_DATABASE_URL` | Restricted role's Supabase shared transaction-pooler URI, kept secret and server-side. |
| `SHARED_DATABASE_SSLMODE` | `require` (the default) or `verify-full`; only local loopback test databases may use `disable`. |
| `SHARED_DB_SCHEMA` | `shared_private` (the default). |

Use separate Supabase/Vercel environments for previews and production if preview users or data must not reach production state. Supabase redirect allowlists should contain only the intended frontend origins. Configure Supabase Auth to issue tokens with an active asymmetric `ES256` or `RS256` signing key before enabling this router; the legacy symmetric JWT secret is deliberately unsupported. No JWT signing secret is configured in the API: it fetches the project's public signing keys over HTTPS, requires `iss`, `aud=authenticated`, `exp`, `iat`, and a UUID `sub`, and only permits asymmetric `ES256`/`RS256` signatures. Key-fetch failures return service unavailable; invalid keys/claims return unauthorized. The API never trusts `user_metadata`, user-controlled roles, timestamps, or an unsigned identity header.

## Local verification

`apps/api/test_shared.py` uses real PostgreSQL transactions and a temporary schema plus a restricted runtime database role. It refuses non-loopback test database URLs and database names that do not include `test`; it does not create hosted resources. Without `SHARED_TEST_DATABASE_URL`, database integration tests skip. JWT test tokens are genuinely signed and cryptographically verified with an ephemeral RSA test key; only remote JWKS key lookup is replaced in tests.

Against a disposable local database named for tests, set `SHARED_TEST_DATABASE_URL` to a loopback PostgreSQL connection and run:

```sh
SHARED_TEST_DATABASE_URL='postgresql://postgres@127.0.0.1:5432/fieldnote_shared_test' \
  .venv/bin/pytest -q apps/api/test_shared.py
```

These routes share one global demo scenario for all allowlisted users and have no organization boundaries, physical inventory effects, account recovery, multi-factor policy, or production audit-retention controls. Transfer approval changes only the synthetic projection; it does not issue a shipment. Keep all data synthetic. The shared feature does not upgrade the forecasting model or validate decisions for healthcare operations.

## UI integration plan (not implemented)

Keep guest mode separate, visibly unauthenticated, and non-audited. Add an explicit “Shared demo” mode using Supabase Auth for provisioned users only; send its access token only to `/api/shared/*`. Do not copy guest `localStorage` history into canonical shared history. After sign-in, fetch the shared scenario and render its returned dashboard, version, and audit feed. Transfer approve/reject controls call `PUT /api/shared/transfer-decision` with `expected_version`, action, and proposal ID; on success replace the displayed dashboard/version and refresh the audit. On `409`, refresh shared state and explain another operator changed it; never blindly retry. On `401`/`403`, show sign-in or access-denied state without presenting guest state as authorized shared state. Manually exercise keyboard focus, decision confirmation, stale-version feedback, and screen-reader announcements before enabling this UI.

Official setup references: [Supabase Postgres roles and connections](https://supabase.com/docs/guides/database/connecting-to-postgres), [transaction pooling for serverless](https://supabase.com/docs/guides/database/connecting-to-postgres#serverless-and-edge-functions), [JWT verification](https://supabase.com/docs/guides/auth/jwts), [signing keys](https://supabase.com/docs/guides/auth/signing-keys), [private/exposed schemas](https://supabase.com/docs/guides/api/using-custom-schemas), [Vercel Marketplace storage](https://vercel.com/docs/marketplace-storage), and [Vercel Python FastAPI runtime](https://vercel.com/docs/frameworks/backend/fastapi).
