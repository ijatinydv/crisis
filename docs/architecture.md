# Architecture and limits

## Application shape

The React/Vite client lives in `apps/web`; the FastAPI application is `apps.api.main:app`. In local development, Vite runs on port `5173` and proxies `/api` requests to FastAPI on port `8000`. `./dev.sh --preview` and Vercel use `serve.py` (`serve:app`) to serve the built files in `apps/web/dist`, API routes, and the SPA fallback from one origin.

## Replay-based simulation state

The browser sends the current simulation state and its server-issued frozen origin date to `POST /api/simulate`. The request is a JSON object containing `demand_multiplier` and an ordered `actions` list. For example, the initial state is `{"demand_multiplier":1.0,"actions":[]}`; a scenario action is `{"action":"scenario","demand_multiplier":1.4}`; and a transfer decision is `{"action":"approve","transfer_id":"TR-0001"}` or `{"action":"reject","transfer_id":"TR-0001"}`. The multiplier is limited to `0.25–3.0`; history is limited to 100 actions. The backend validates the payload, replays the actions against a freshly seeded SQLite database, computes the dashboard, and returns `{ "dashboard": ..., "state": ... }` with normalized state. An empty/default state resets the simulation and receives a fresh origin date. Legacy nonempty histories without a date require an explicit reset rather than replaying against a different seed.

This is browser-owned replay state, not a signed token or server-side session. The server validates the state shape and rechecks transfer decisions during replay, but the client can edit its own request history. The design does not provide identity, authorization, tamper-proof audit history, confidentiality, or shared state. Do not use it for sensitive or consequential records.

## Temporary storage and limits

Every simulation request constructs a temporary SQLite database, computes its result, and discards the database. Vercel's writable `/tmp` is instance-local scratch space and is not durable or shared between function invocations. In guest mode the browser-provided action history is the only continuity mechanism; it is not an account-backed or cross-device store. Do not claim persistence across browser loss, different clients, or deployments.

## Shortage intelligence model

Scikit-learn is a default dependency in root `pyproject.toml` and `apps/api/requirements.txt`, and the CI development requirements inherit it. The deployed forecast uses an 80-tree random forest trained on seeded demand, with the final 14 days held out chronologically (224 observations); CI asserts the reported model, held-out metrics, and synthetic-fixture MAE improvement over the training-mean baseline. This is synthetic-data evidence only, not operational validation. A per-worker cache reuses the fit and base predictions for identical seeded histories and scales results by the current multiplier. Local environments may use a deterministic trend fallback if scikit-learn is unavailable; Vercel fails at startup rather than silently using it.

## Optional shared simulation

When configured, a separate shared workspace uses Supabase Auth to verify bearer tokens and a PostgreSQL allowlist to authorize participants. PostgreSQL stores the canonical shared action history, version, immutable simulation origin date, and append-only-to-the-runtime-role audit events. Mutations use a row lock, replay supply constraints, check the reviewed version, and write state and audit atomically. The shared scenario is frozen at its origin date; it is a synthetic simulation, not an operational inventory feed. Guest history is never imported as trusted shared state. See [shared-mode setup and limits](shared-security.md).

An independent synthetic [forecast stress test](forecast-validation.md) compares the model with stronger naive baselines and records where those baselines perform better. This does not establish real-world accuracy. Transport limits, cold-chain handling, and route capacities are illustrative simulation inputs, not validated logistics data.

All facility, medicine, demand, and transfer data are synthetic. Forecasts are not validated for clinical or operational decisions. Guest mode is unauthenticated; even the optional shared mode is not a clinical safety or privacy system and must not be used with real patient information.
