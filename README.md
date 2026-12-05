# Fieldnote

Fieldnote is a medicine supply intelligence **simulation** for a regional healthcare network. It helps an operator spot a predicted shortage, understand the demand behind it, review a feasible batch-level transfer, and see how that decision changes stock cover and purchasing needs. All facilities, inventory, demand, routes, and decisions are synthetic; no real inventory moves and forecasts are not validated for clinical or operational use.

## What the demo does

- Uses a trained scikit-learn random forest for facility-level demand forecasts and shortage timing, evaluated on a chronological holdout against a simple baseline. Cached predictions avoid retraining during action replay; Vercel requires the model and never silently falls back.
- Projects batch expiry and consumption using first-expiry-first-out, rather than treating all stock as interchangeable.
- Proposes transfers only after checking medicine and batch identity, transit time, expiry, recipient need, and donor reserves. An operator explicitly approves or rejects each simulated proposal.
- Recalculates stockout risk and procurement needs with confirmed in-transit supply and existing orders. Unapproved proposals are not treated as confirmed supply.
- Allows demand scenarios, reset, and reload in the same browser. The browser owns its simulation history; it is not an authenticated, shared, or durable record.

## Run locally

Requirements: Python 3.12 and Node.js 22. From the repository root:

```sh
./dev.sh
```

Open `http://localhost:5173`. The script creates a Python virtual environment, installs dependencies, builds the frontend, and starts the Vite and API servers. Use `./dev.sh --preview` for the single-origin build at `http://localhost:3000`.

To run checks after setup:

```sh
.venv/bin/python -m pytest -q apps/api
npm ci
npx playwright install chromium
PATH="$PWD/.venv/bin:$PATH" npm run test:e2e
npm --prefix apps/web run build
```

## Deploy

Import this repository into Vercel with the repository root as the project root. The checked-in build command installs and builds the frontend; the Python entrypoint serves both the frontend and API. See [deployment instructions](docs/deployment.md) for details and limitations. The app does not require an OpenAI key or other external service.

## Repository

- `apps/web` — React interface and Vite configuration.
- `apps/api` — FastAPI endpoints, forecasting, simulation, and decision-rule tests.
- `tests/e2e` — browser workflow and accessibility checks.
- `docs` — [architecture and safety boundaries](docs/architecture.md) and deployment guidance.
- `serve.py` and `vercel.json` — single-origin deployment adapter and Vercel build configuration.

This is a hackathon prototype, **not a healthcare information system**. It has no user authentication, cross-device persistence, tamper-proof audit trail, or clinical validation. Do not enter patient information or use its recommendations for real-world decisions without independent verification and appropriate operational controls.
