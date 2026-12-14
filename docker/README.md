# Running the tool in Docker

The whole tool — FastAPI backend + React app + 3D viewer — runs from **one
origin**, so it works the same on your laptop or on a shared server. All the app
and viewer URLs are origin-relative, so nothing points at a hardcoded machine.

There are two stacks:

| Stack | File | Use it for |
|---|---|---|
| **Prod** (shareable) | `docker-compose.prod.yml` | Sharing with someone / running on a laptop |
| **Master** (hosted server) | `docker-compose.master.yml` | The server: prod + sign-in emails through the host's Postfix |

For working on the code, run the backend (uvicorn) and Vite directly, without Docker.

## First-time setup
```bash
cp .env.example .env     # fill in whatever keys you have (all optional)
```

## Prod — shareable / server
```bash
docker compose -f docker-compose.prod.yml up --build -d
```
Open **http://localhost:8080**. The port listens on localhost only
(`127.0.0.1:8080` in `docker-compose.prod.yml`), so other machines can't reach it
directly: on the server, people come in through the host's nginx reverse proxy.
Every URL is relative, so the tool works the same behind the proxy.

nginx serves the pre-built SPA + viewer and proxies `/api` to the backend, all
on the single port 8080. Stop with
`docker compose -f docker-compose.prod.yml down`.

### Serving from a subfolder (`BASE_PATH`)
For `https://server.example.se/renovation-planner/` set `BASE_PATH=/renovation-planner`
in `.env` and rebuild (`up --build`): it is built into the web image (Vite `base`,
router basename). API and data requests get the subfolder automatically
(`frontend/src/utils/basePath.ts`, `frontend/public/base-path.js` for the 3D viewer
pages). nginx accepts requests with or without the subfolder, so it works whether
the reverse proxy strips it or passes it through (`docker/nginx-base-path.sh`).
Also put the subfolder in `APP_BASE_URL`, which the sign-in email links to.

### Keeping the data outside the clone (`APP_DATA_DIR`)
`data/` holds data that ships with the code (tracked in git) **and** files the
running app writes: accounts and saved projects, simulation results, uploaded
photos (full list: `APP_FILES` in `backend/paths.py`). Set `APP_DATA_DIR` in `.env`
to a folder outside the clone (e.g. `/srv/renovation-planner-data`); the backend
container mounts it at `/app-data` and writes only there, so new versions
installed side by side share it and a fresh clone never starts empty. Move the
existing files once, with the app stopped:
`python scripts/copy_app_data.py /srv/renovation-planner-data`.
Don't replace `data/` itself with a link: git would see its tracked files as deleted.

## How it works
- **backend** — FastAPI/uvicorn (`docker/Dockerfile.backend`). Deps are baked;
  code + data are bind-mounted from the project folder.
- **prod web** — `docker/Dockerfile.web`: builds the SPA (`npx vite build`) and
  serves it + the viewer assets from nginx (`docker/nginx.conf`), proxying
  `/api` → backend.
- **Cesium** loads from its CDN, so no Cesium files are shipped.
- **Big data** (`buildings.json`, `dtcc_vegetation.json`, the DuckDB, EPW, the
  sim DB) is **bind-mounted from the project folder, never baked** — so it
  travels with the folder and can be refreshed without rebuilding an image.

## Making changes later
- **Editing code**: re-run the prod command with `--build`.
- **New dependency** (`requirements.txt` / `frontend/package.json`): rebuild with
  `--build` once.
- **Updating data** (new `buildings.json` etc.): just replace the file in the
  project folder — it's mounted, no rebuild.

## Energy simulation
Every country (Sweden, UK, Belgium) is simulated inside the backend on EPSM's
RC model (`backend/rc_engine.py`), so the hosted server needs no separate
simulation service, database or Redis.

The EnergyPlus service (`docker-compose.epsm.yml`) is kept only for local
comparison runs: start it with `docker compose -f docker-compose.epsm.yml up -d`
and set `SIM_ENGINE=epsm` for the backend. It is not part of
`docker-compose.master.yml`.

## What travels via git vs. separately
Everything the **core tool** needs is committed, including the big
`buildings.json` and `dtcc_vegetation.json`.

The one asset that can't go in git (461 MB, over GitHub's 100 MB limit) is the
national EPC register `data/sensitivity/epc_sweden.duckdb`, which powers the
AI-chat "ask about the whole EPC dataset" feature (1.88M records × 262 fields).
It ships as a **zip** (`data/sensitivity/epc_sweden.duckdb.zip`, ~193 MB) plus an
auto-fetch script `scripts/fetch_epc_db.py`, which runs every time the
backend container starts and makes the DB appear from whichever source is available:

1. **Already unpacked** → nothing to do.
2. **Local zip present** (`data/sensitivity/epc_sweden.duckdb.zip`) → unzips it.
   This is the simplest path for the IT team: hand over the folder including the
   zip (or drop the zip in), start the stack, done.
3. **Download URL** → set `EPC_DB_URL` in `.env` (e.g. a private GitHub Release
   asset API URL) and `EPC_DB_TOKEN` (a token with repo access); the script
   downloads the zip then unzips.
4. **None available** → the core tool still runs; only dataset-wide EPC chat is
   disabled, with a clear message saying so.

Neither the `.duckdb` nor its `.zip` is committed (both gitignored). To refresh
the zip after rebuilding the DB, re-run the one-off zip step in `docker/`'s notes
or just re-zip `epc_sweden.duckdb`.

## Caveats
- **Secrets**: `.env` is loaded at runtime (`env_file`, marked optional), never
  copied into an image. Keep it out of git. A recipient with no `.env` can still
  start the stack — features whose keys are unset are simply disabled.
- **Rebuilding data inside Docker**: the offline data-pipeline scripts
  (`data_pipeline.py`, the DTCC tools) have absolute Windows paths — fine for
  *running* the tool, but they'd need a tweak to regenerate data in-container.
  The tool ships with the data already built, so recipients don't need this.
