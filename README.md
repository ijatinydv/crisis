# Fieldnote — medicine supply intelligence

**See shortages sooner. Test a response before it becomes a real-world decision.** Fieldnote is a medicine-supply planning prototype for a regional health network. It brings projected demand, stockout risk, expiring batches, transfer options, and procurement needs into one operator view.

> **Simulation only:** facilities, medicines, inventory, demand, routes, forecasts, and decisions are synthetic. Approvals do not move stock. Forecasts have not been validated for clinical or operational use. Do not enter patient data or use this prototype to make real supply decisions.

**Live demo:** No public Vercel URL is configured in this repository. Add the deployed production URL here before submitting.

## How the demo works

1. In **Overview**, scan network summaries and the **Stockout watch** for facility-level days of cover, projected stockout dates, and priority.
2. Use **Pressure-test demand** to change the scenario and choose **Run demand scenario**. Review how risks and suggested actions change; **Reset demo data** returns to the starting scenario.
3. Review **Transfer proposals** for the source, destination, medicine, quantity, transit time, lot, and expiry. Approve or reject a proposal; the confirmation and updated dashboard remain simulated.
4. Compare the **Expiry watch**, **Procurement needs**, and **Forecast model** panels to understand the constraints behind the recommendations.

## What it does

- Forecasts daily facility demand and shortage timing with a scikit-learn random forest. The seeded model uses weekday and trend features, then projects demand over a seven-day horizon.
- Projects consumption and expiry by batch using first-expiry-first-out (FEFO), including whether a transfer could arrive before a lot expires.
- Proposes transfers only when medicine/lot availability, donor reserves, recipient shortfall, transit timing, and expiry checks pass. Pending proposals are not counted as confirmed supply.
- Recomputes stockout and procurement projections after approved simulated transfers, accounting for eligible deliveries and open orders.
- Lets an operator change demand, approve or reject proposals, reload the page, and reset the demo. The browser keeps the action history; there is no shared or durable server-side session.

## Forecast method and limits

The default model is an 80-tree `RandomForestRegressor` with weekday and trend inputs. Its check uses 84 days of seeded synthetic facility history, holds out the final 14 days chronologically (224 observations), and compares mean absolute error (MAE) with a training-mean baseline. The dashboard shows the validation summary; automated API tests check the synthetic holdout against that baseline. This is a small, synthetic consistency check—not independent validation, a clinical study, or evidence of accuracy on real demand. No real-world accuracy claim is made. Local environments can use a deterministic trend fallback if scikit-learn is unavailable; Vercel requires scikit-learn and fails at startup rather than silently switching methods.

## Architecture

[![Fieldnote architecture: browser, API, simulation, forecasting, and deployment](docs/architecture.svg)](docs/architecture.svg)

[Open the full-size diagram](docs/architecture.svg) · [PNG version](docs/architecture.png)

The React/TypeScript and Vite interface sends the browser-owned scenario and ordered actions to a FastAPI endpoint. The API validates and replays the state against a freshly seeded temporary SQLite database, derives the dashboard, then discards that database. `serve.py` serves the built frontend and API from one origin on Vercel; `vercel.json` configures the deployment. See [deployment notes](docs/deployment.md) and [architecture and safety boundaries](docs/architecture.md).

## Run locally

Requirements: Python 3.12 and Node.js 22. From the repository root, the development script creates the Python environment, installs dependencies, builds the frontend, and starts the app:

```sh
./dev.sh
```

Open <http://localhost:5173>. For a built, single-origin preview instead, run `./dev.sh --preview` and open <http://localhost:3000>.

## Checks

After the development setup has created `.venv`, run:

```sh
.venv/bin/python -m pytest -q apps/api
npm ci
npx playwright install chromium
PATH="$PWD/.venv/bin:$PATH" npm run test:e2e
npm --prefix apps/web run build
```

API tests cover replay/state validation, same-origin mutation checks, transfer and expiry rules, projections, forecast behavior, and the Vercel model requirement. Playwright exercises the operator flow at a mobile viewport and runs axe checks tagged for WCAG 2/2.1 A/AA. These automated checks are not a full security review or an accessibility certification.

## Deploy to Vercel

Import this repository into Vercel with the repository root as the project root and keep the checked-in build settings; no output directory or external model API key is required. The deployment uses the Python API and built frontend from the same origin. Follow [the deployment guide](docs/deployment.md), then replace the live-demo notice above with the verified public URL. No deployment URL was found in the repository when this README was prepared.

## Repository map

- `apps/web` — React/TypeScript interface and Vite configuration.
- `apps/api` — FastAPI routes, synthetic data, forecasting, simulation, and API tests.
- `tests/e2e` — Playwright browser workflow and automated accessibility checks.
- `docs` — architecture, safety boundaries, and Vercel deployment notes.
- `serve.py`, `vercel.json` — single-origin serving and deployment configuration.

## Security and limitations

Mutation requests require a matching same-origin `Origin` header, but the app has no authentication, authorization, durable shared storage, or tamper-proof audit trail. Browser state is replayable and can be lost with browser data; Vercel storage is not used for a durable record. This is a hackathon simulation, not a healthcare information system. Keep it on synthetic data and independently verify any idea before applying it outside the demo.
