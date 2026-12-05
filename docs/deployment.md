# Run locally and deploy on Vercel

## Local development

From the repository root, run `./dev.sh`. It installs missing frontend dependencies and a project-local Python environment, builds Vite, then serves the frontend at `http://localhost:5173` and FastAPI at `http://localhost:8000`. Stop both processes with Ctrl-C.

For the built, single-origin app, run `./dev.sh --preview`; it serves the UI and API at `http://localhost:3000`.

## Vercel project setup

Connect the repository to a Vercel project and set the project Root Directory to the repository root. Keep the checked-in Vercel Build Command enabled. It installs the frontend lockfile and builds the static bundle:

```sh
npm ci --prefix apps/web && npm --prefix apps/web run build
```

Do not configure an Output Directory. Vercel deploys the FastAPI application as a Python function rather than as a standalone static export. Python dependencies, including scikit-learn for the trained shortage model, are declared in root `pyproject.toml`; `[tool.vercel]` sets the application entrypoint to `serve:app`. Vercel startup fails if scikit-learn is missing rather than silently serving trend fallback forecasts.

Vercel routes requests to the FastAPI app. `serve.py` serves API routes, static assets generated at `apps/web/dist`, and `index.html` for client-side routes. In `vercel.json`, the `serve.py` function config matches that custom entrypoint and `includeFiles` bundles `apps/web/dist/**`. No separate static project or API/SPA rewrites are needed. The same Vite app continues to use its `/api` proxy for local development.

No API secret or external service credential is required for the guest replay-state deployment. Optional shared mode requires separately provisioned Supabase Auth and Postgres; see [shared-mode setup](shared-security.md). The backend does require a same-origin `Origin` on mutation requests; Vercel's forwarded scheme is accounted for by the API.

## API state and storage behavior

The frontend sends simulation state to `POST /api/simulate`. The request contains a demand multiplier, a server-issued frozen origin date, and an ordered action history; the response contains the computed dashboard and normalized state. Sending the empty/default state resets the demo. The backend validates the multiplier and action list, replays it against a newly seeded SQLite database, and discards that database after the response.

This state is browser-owned and replayable, not signed, encrypted, or stored in a server-side session. The guest API revalidates transfer actions but does not authenticate users or create a tamper-proof audit log. Shared mode uses separately authenticated, database-backed state when configured. Vercel `/tmp` is temporary per-instance scratch storage, not persistent or shared storage. Do not rely on state surviving browser storage loss or being available on another device. The app uses synthetic data only and is not suitable for patient information or durable workflows.

## Vercel documentation

- [Project configuration (`vercel.json`)](https://vercel.com/docs/project-configuration/vercel-json): build commands, function file inclusion, and routing behavior.
- [Python runtime and FastAPI](https://vercel.com/docs/functions/runtimes/python): Python dependencies, custom entrypoints, and FastAPI request routing.
- [Function runtime filesystem](https://vercel.com/docs/functions/runtimes#filesystem): read-only filesystem and ephemeral `/tmp` limits.
