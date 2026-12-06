# Fieldnote — medicine supply intelligence

**See shortages sooner. Test a response before it becomes a real-world decision.** Fieldnote is a medicine-supply planning prototype for a regional health network. It brings projected demand, stockout risk, expiring batches, transfer options, and procurement needs into one operator view.

> **Simulation only:** facilities, medicines, inventory, demand, routes, forecasts, and decisions are synthetic. Approvals do not move stock, whether in guest or optional shared mode. Forecasts have not been validated for clinical or operational use. Do not enter patient data or use this prototype to make real supply decisions.

**Live demo:** [fieldnote-wheat.vercel.app](https://fieldnote-wheat.vercel.app/) — choose **Guest demo**; no login or API key is required.

## Chosen vertical: healthcare supply chains

Hospitals and clinics can experience medicine shortages while usable stock sits elsewhere or approaches expiry. Fieldnote models a regional network and supports a supply coordinator in spotting shortages early, reviewing possible redistribution, and planning procurement. It is a decision-support simulation, not a patient-facing or clinical system.

## Approach and decision logic

1. **Forecast demand:** use seeded daily consumption for each facility and medicine to estimate the next seven days with a random forest. A chronological holdout compares the model with a simple baseline; the estimate is not a guarantee.
2. **Project stockout and expiry:** simulate daily demand against individual lots in first-expiry-first-out order, removing expired stock and adding eligible in-transit transfers at their arrival. Flag a shortage as critical at three days or less and watch at seven days or less; show projected expiry exposure for lots within 90 days.
3. **Propose redistribution:** identify an expected seven-day shortfall and a matching donor lot. A candidate must arrive before the projected stockout, remain usable beyond transit plus seven days, respect cold-chain compatibility and remaining route capacity, and leave the donor the greater of ten units or five days of predicted demand. Pending proposals reserve capacity and stock but are not counted as confirmed incoming supply.
4. **Plan procurement:** project unmet demand across supplier lead time plus a seven-day buffer, accounting for usable inventory, eligible in-transit transfers and existing orders. Recommend only the remaining whole-unit shortfall.
5. **Explain and review:** display the inputs, expected dates, route and reserve constraints for each recommendation, with model validation in the dashboard. Confirming or rejecting a proposal updates the simulated outlook; it never dispatches stock or places an order.

## Assumptions and boundaries

- All facilities, medicines, lots, demand, orders, routes, capacities and lead times are **synthetic**. Four facilities and four fixed medicine identities make the scenario reproducible; no real patient or inventory data is used.
- A medicine's units are interchangeable only within the exact seeded medicine identity. There is no clinical substitution, patient-level demand, cost optimization or real supplier/transport integration.
- The demand forecast is a seven-day average used in forward projections. Forecasts are uncertain; the current interface does not provide calibrated prediction intervals. Risk thresholds, reserves, expiry window and buffers above are demonstration policy choices, not clinical rules.
- Route travel times, unit capacities and cold-chain availability are fixed simulated inputs. Pending and in-transit transfers share the stated route capacity; they do not represent a live delivery schedule.
- Each simulation is anchored to a fixed origin date. Guest actions stay in that browser and are not authenticated or a shared audit record; optional Shared mode needs separately configured Supabase and remains a simulation.

## How the demo works

1. In **Overview**, scan network summaries and the **Stockout watch** for facility-level days of cover, projected stockout dates, and priority.
2. In **Consumption history**, choose a facility and medicine to inspect the most recent 14 simulated observations alongside the seven-day average forecast. Expand the values table for the exact daily figures. The model is trained on the preceding 70 days; the displayed 14 are held out for evaluation, not used to fit it.
3. Review **Transfer proposals** for the source, destination, medicine, quantity, transit time, lot, expiry, and handling constraints. Approve or reject a proposal; the confirmation and updated dashboard remain simulated.
4. Compare the **Expiry watch**, **Procurement needs**, and **Forecast model** panels to understand the assumptions behind the recommendations.
5. Use **Pressure-test demand** and choose **Run demand scenario** to see how risks change; **Reset demo data** returns to the starting scenario.

## What it does

- Forecasts daily facility demand and shortage timing with a scikit-learn random forest. The seeded model uses weekday and trend features, then projects demand over a seven-day horizon.
- Projects consumption and expiry by batch using first-expiry-first-out (FEFO), including whether a transfer could arrive before a lot expires.
- Proposes transfers only when medicine/lot availability, donor reserves, recipient shortfall, transit timing, expiry, cold-chain compatibility, and shared route-capacity checks pass. Transport capacities are synthetic unit-based assumptions. Pending proposals are not counted as confirmed supply.
- Recomputes stockout and procurement projections after approved simulated transfers, accounting for eligible deliveries and open orders.
- Lets a guest change demand, approve or reject proposals, reload the page, and reset the demo. Guest action history and its frozen simulation date stay in the browser. Older saved histories without that date require an explicit reset rather than an unsafe replay. An optional shared mode supports authorized participants and a database-backed audit after separate Supabase setup.

## Forecast method and limits

The default model is an 80-tree `RandomForestRegressor` with weekday and trend inputs. Its check uses 84 days of seeded synthetic facility history, trains on the first 70 days, holds out the final 14 days chronologically (224 observations), and compares mean absolute error (MAE) with a training-mean baseline. The currently deployed model is not refit on the final 14 days after this check. The dashboard shows the validation summary; automated API tests check the synthetic holdout against that baseline. This is a small, synthetic consistency check—not independent validation, a clinical study, or evidence of accuracy on real demand. A separate [stress-test benchmark](docs/forecast-validation.md) compares the model with seasonal-naive and rolling-mean baselines on independently generated synthetic series, including demand shocks. The current forest does not consistently beat simpler baselines; the report includes limitations and reproducible results. No real-world accuracy claim is made. Local environments can use a deterministic trend fallback if scikit-learn is unavailable; Vercel requires scikit-learn and fails at startup rather than silently switching methods.

## Architecture

[![Fieldnote architecture: browser, API, simulation, forecasting, and deployment](docs/architecture.svg)](docs/architecture.svg)

[Open the full-size diagram](docs/architecture.svg) · [PNG version](docs/architecture.png)

In guest mode, the React/TypeScript interface sends browser-owned actions to FastAPI, which validates and replays them against a temporary SQLite database. Optional shared mode verifies Supabase identities and an allowlist, then uses a PostgreSQL-backed shared scenario and append-only-to-the-runtime-role audit history. Both paths remain synthetic; the shared service requires separate provisioning. `serve.py` serves the built frontend and API from one origin on Vercel; `vercel.json` configures the deployment. See [deployment notes](docs/deployment.md) and [architecture and safety boundaries](docs/architecture.md).

## Run locally

Requirements: Python 3.12 and Node.js 22. From the repository root, the development script creates the Python environment, installs dependencies, builds the frontend, and starts the app:

```sh
./dev.sh
```

Open <http://localhost:5173>. For a built, single-origin preview instead, run `./dev.sh --preview` and open <http://localhost:3000>.

## Checks

After the development setup has created `.venv`, run:

```sh
.venv/bin/python -m ruff check apps/api
.venv/bin/python -m pytest -q apps/api
npm ci
npx playwright install chromium
PATH="$PWD/.venv/bin:$PATH" npm run test:e2e
E2E_SHARED_MODE=1 PATH="$PWD/.venv/bin:$PATH" npm run test:e2e -- tests/e2e/shared.spec.ts
.venv/bin/python apps/api/forecast_validation.py --days 224 --seed 202604
npm --prefix apps/web run build
```

CI runs Python correctness linting, the strict TypeScript build, API tests, and guest and shared-mode browser checks. API tests cover replay/state validation, same-origin mutation checks, transfer and expiry rules, projections, forecast behavior, and the Vercel model requirement. Playwright exercises the operator flow at a mobile viewport and runs axe checks tagged for WCAG 2.0/2.1 A/AA and 2.2 AA. Shared Postgres integration tests run in CI against a disposable database; without its local test URL they are skipped. These automated checks are not a full security review or an accessibility certification.

## Deploy to Vercel

Import this repository into Vercel with the repository root as the project root and keep the checked-in build settings; no output directory or external model API key is required. The deployment uses the Python API and built frontend from the same origin. Follow [the deployment guide](docs/deployment.md) to deploy your own instance. Shared mode is disabled until a Supabase project and restricted database role are configured as described in [shared-mode setup](docs/shared-security.md).

## Repository map

- `apps/web` — React/TypeScript interface and Vite configuration.
- `apps/web/src/guestSession.ts` — guest replay-state and API response validation at the UI boundary.
- `apps/api` — FastAPI routes, synthetic data, forecasting, simulation, and API tests.
- `apps/api/simulation_models.py` — bounded, validated guest replay request models.
- `tests/e2e` — Playwright browser workflow and automated accessibility checks.
- `docs` — architecture, safety boundaries, and Vercel deployment notes.
- `serve.py`, `vercel.json` — single-origin serving and deployment configuration.

## Security and limitations

Mutation requests require a matching same-origin `Origin` header. Guest mode has no authentication or durable shared state; its browser history is replayable and can be lost. Optional shared mode requires a verified Supabase identity, a database-backed allowlist, and a restricted PostgreSQL role; audit records are append-only for that role, not tamper-proof against database owners. Hosted shared mode remains unverified until a Supabase project is configured. This is a hackathon simulation, not a healthcare information system. Keep it on synthetic data and independently verify any idea before applying it outside the demo.
