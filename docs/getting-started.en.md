# Getting Started

A 5-minute guide to running TaskFlow for the first time and creating your first job from the UI.

## Requirements

- Python 3.11 or later (tested up to 3.14)
- Node.js 20+, npm 10+
- macOS · Linux (WSL recommended for Windows)

## Installation

```sh
git clone <this-repo> taskflow-mcp-server
cd taskflow-mcp-server
cp .env.example .env      # defaults are fine for most cases
make setup
```

What `make setup` does:

1. Creates a `backend/.venv` Python virtual environment
2. `pip install -e "backend[dev]"` — installs FastAPI, SQLAlchemy, `mcp` SDK, pytest, etc.
3. `cd frontend && npm install` — installs React and other frontend dependencies
4. `alembic upgrade head` — creates the `backend/taskflow.db` schema

Starts with an empty DB. No seed data is loaded.

## Running

```sh
make dev
```

Two processes start simultaneously:

| Process | Port | Role |
|---|---|---|
| Backend (`python -m app`) | `http://localhost:8000` | REST API · SSE |
| | `http://localhost:7391/mcp` | MCP endpoint (Bearer auth) — same process as the backend |
| Frontend | `http://localhost:5173` | React UI (API proxied via Vite) |

Open **http://localhost:5173** in your browser. Local mode starts without sign-in. For account setup, see [Operations](./operations.en.md#sign-in-and-administrator-setup).

> Vite's default dev server binds to `localhost` only. For remote access or LAN sharing, see the network binding section in [Operations](./operations.en.md).

## Creating Your First Job

![Workflow Builder](./assets/03-builder.png)

1. Dashboard → `+ New Job`
2. In the Builder, fill in:
   - **ID**: `hello` (kebab-case, lowercase)
   - **Name**: `Hello Demo`
   - **Step 1** (the prefilled `greet`): argv = `["echo", "hello from taskflow"]`, timeout = 10
   - **Step 2** (add with `+ Add Step`, id `wait`): argv = `["sleep", "1"]`, deps = `greet`, timeout = 5
3. `Save` → returns to Dashboard
4. Click `▷ Run` on the `hello` row
5. `LIVE` chip appears in the topbar → Monitor screen streams actual stdout via SSE
6. After completion, check the Audit screen for `job.create`, `job.run`, `job.run.done` events

## Step Working Directory (`cwd`)

Steps run from `TASKFLOW_STEP_CWD` (`./storage/runtime`) by default. Deployment jobs that need a specific directory should set step-level `cwd`.

```json
{
  "id": "deploy",
  "cwd": "/opt/taskflow/apps/api",
  "cmd": ["./deploy.sh"],
  "timeout": 300,
  "deps": []
}
```

Using `cd /opt/taskflow/apps/api` as a separate step is not supported. `cd` cannot change the working directory of later steps, so represent it with `cwd`.

## Output-Based Success / Failure Checks

The default success condition is still `exit_code == 0`. To additionally check stdout/stderr for specific text, set `success_contains` or `failure_contains` on the step.

```json
{
  "id": "health",
  "cmd": ["curl", "-fsS", "http://127.0.0.1:8080/actuator/health"],
  "success_contains": ["UP"],
  "failure_contains": ["DOWN", "Exception"],
  "timeout": 30,
  "deps": ["deploy"]
}
```

If any `failure_contains` string appears in output, the step becomes `FAILED`. `success_contains` is checked after exit 0 and all strings must appear; if any are missing, the step becomes `FAILED`.

## Run Params and Run Outputs

Values that change from run to run (a branch, say) are declared on the Job as **run params**; values a step finds out (the commit it deployed, say) can be recorded on the run as **outputs**.

- **Builder → Run params (optional)** — enter name · default · pattern. An empty default makes the param required, and the `PARAM_<NAME>` variables steps will receive are listed as you type.
- **▷ Run** — a Job that declares params opens a prompt for the values first (defaults prefilled). A rejected value shows an `INVALID_PARAM` toast and keeps the prompt open. A Job without params runs immediately.
- **Step logs screen** — next to the status chip, the header shows the params the run used (`branch=…`) and the outputs it recorded (`→ commit=…`) as chips. **Re-run** opens the prompt with that run's param values.
- **Job detail** — the meta card lists the declared params (`→ PARAM_<NAME>`), and the Runs table's `Outputs` column shows each run's outputs.

For the step side, see [Run Params](./run-params.en.md) and [Run Outputs](./run-outputs.en.md).

## Next Steps

- Calling from an AI Agent → [MCP API](./mcp-api.en.md)
- Working directly with REST/SSE → [REST API](./rest-api.en.md)
- Production deployment / network binding → [Operations](./operations.en.md)
- Design background / domain rules → [00-overview.md](./00-overview.md) → [03-system-spec.md](./03-system-spec.md)
