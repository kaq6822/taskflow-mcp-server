# Operations

실행 모드, 네트워크 바인딩, 프로덕션 릴리즈, 환경변수, DB/스토리지 관리까지 운영자가 알아야 하는 내용을 모았습니다.

## 실행 모드

3가지 중 하나를 고르세요. **프로덕션 배포는 B 또는 C**입니다.

### A. 로컬 개발 (hot-reload)

```sh
make dev
```

두 프로세스가 동시에 뜹니다. Backend 프로세스(`python -m app --reload`, 코드 변경 시 재시작) 하나가 API와 MCP를 모두 서빙합니다:

| 프로세스 | 포트 | 역할 |
|---|---|---|
| Backend | `http://localhost:8000` | REST API · SSE |
| | `http://localhost:7391/mcp` | MCP 엔드포인트 (Bearer 인증) — Backend와 같은 프로세스 |
| Frontend | `http://localhost:5173` | React UI (API는 Vite 프록시) |

### B. 프로덕션 (foreground)

```sh
make setup        # 1회
make build        # frontend/dist 생성
make start        # 한 프로세스: SPA+API(:8000) + MCP(:7391)
```

접속: `http://localhost:8000` (Vite 불필요, same-origin이라 CORS 이슈 없음). `Ctrl+C`로 정지.

`make start`/`make start-bg`는 `frontend/dist/index.html`이 **없을 때만** 자동으로 빌드합니다. 이미 `dist`가 있으면 그대로 서빙하므로, 프론트엔드가 바뀐 버전으로 올린 뒤에는 `make build`를 직접 실행해야 합니다([업그레이드](#업그레이드)).

### C. 프로덕션 (background, 로그아웃 후에도 유지)

```sh
make setup
make build
make start-bg     # nohup 기반. logs/backend.pid + logs/taskflow.log 생성
make logs         # tail -f logs/taskflow.log
make status       # running 여부 · pid · port
make stop         # 정지 — SIGTERM 후 최대 20초(STOP_TIMEOUT_SEC) 대기, 남으면 SIGKILL. 실행 중 Run은 `서버 재시작으로 중단`으로 정리. 이전 2프로세스 구성도 종료
```

포트/바인딩 변경은 `make start-bg API_PORT=80 MCP_PORT=7391` 식으로.

## 주요 명령

| 상황 | 명령 | 비고 |
|---|---|---|
| 최초 설치 | `make setup` | venv · npm · migrate |
| 로컬 dev | `make dev` | Vite와 REST는 루프백에 바인드 |
| LAN dev | `make dev-lan` | 로그인 활성화 후 LAN에서 Vite 접속 |
| 프로덕션 빌드 | `make build` | `frontend/dist` 생성 |
| 프로덕션 실행 | `make start` | 한 프로세스가 SPA+API와 MCP를 서빙 |
| 테스트 | `make test` | pytest |
| DB 마이그레이션 | `make migrate` | `alembic upgrade head` — 업그레이드 후 필수 |
| DB 초기화 | `make reset` | SQLite + storage 삭제 후 migrate |
| 전체 제거 | `make clean` | venv / node_modules / DB |

개별 서비스:

```sh
make dev-backend   # python -m app --reload (API :8000 + MCP :7391, dev)
make dev-frontend  # vite :5173 (dev)
make start-backend # production: SPA+API+MCP 한 프로세스
```

## 네트워크 바인딩

기본 `make dev`의 Vite와 REST는 루프백에 바인드합니다. 개발 모드에서도 Job은 서버 실행 계정의 권한으로 동작합니다. `make dev-lan`은 로그인을 켜고 Vite를 `0.0.0.0`에 바인드합니다. REST는 기본적으로 루프백에 두고 Vite가 프록시합니다. 관리자 계정을 먼저 만든 뒤 신뢰하는 개발 LAN에서 서버 IP의 5173 포트로 접속하세요.

각 서비스의 바인딩은 `API_HOST`, `MCP_HOST`, `FRONTEND_HOST` Make 변수로 조정할 수 있습니다. 키 인증을 사용하는 MCP의 기본 바인딩은 `0.0.0.0`입니다. 전체를 로컬에서만 쓰려면 `MCP_HOST=127.0.0.1`을 지정하세요. REST를 루프백 밖에 바인드하려면 로그인을 켜야 합니다. 리버스 프록시를 사용한다면 로그인을 켜고 원래 `Host` 헤더를 전달하세요. UI와 API를 같은 origin에서 제공하고 `/api/*`는 캐시하지 않도록 설정하세요.

## 로그인과 관리자 계정

저장소 루트의 대화형 터미널에서 실행합니다.

```sh
make admin-create
make dev TASKFLOW_AUTH_ENABLED=true
# 신뢰하는 개발 LAN에서 사용하는 경우
make dev-lan
```

`make admin-create`는 마이그레이션을 실행하고 기본 관리자 `admin`을 생성합니다. 비밀번호는 터미널에서 12~256자로 입력합니다. 로그인을 계속 사용하려면 저장소 루트의 `.env`에 `TASKFLOW_AUTH_ENABLED=true`를 설정하고 재시작하세요. 빌드된 UI를 제공하는 환경을 업그레이드할 때는 프런트엔드도 다시 빌드합니다.

**계정** 화면에서 관리자는 관리자·조회 계정을 만들고, 다른 계정의 활성 상태와 비밀번호를 관리할 수 있습니다. 각 사용자는 본인 비밀번호를 변경할 수 있습니다. 관리자는 Job 작성·실행, 아티팩트 업로드, MCP 키 관리를 할 수 있습니다. 조회 계정은 Job 정의, 실행 로그, 감사 기록 등 작업공간 데이터를 볼 수 있습니다. 초기 비밀번호는 안전한 경로로 전달하고, 사용자가 로그인 후 변경하도록 안내하세요.

세션은 기본 12시간 후 만료됩니다. 로그아웃은 현재 세션을 폐기하며, 비밀번호를 변경·재설정하거나 계정을 비활성화하면 해당 계정의 세션이 폐기됩니다. 기본 관리자의 비밀번호를 잊었다면 로컬 터미널에서 `make admin-reset`을 실행하세요. 프로덕션은 기본적으로 Secure 쿠키를 사용하므로 리버스 프록시에서 HTTPS를 제공하세요.

## 프로덕션 릴리즈

`make start`는 다음을 수행합니다:

1. Backend 한 포트에서 **API + 빌드된 SPA**를 동시 서빙 — 별도 Vite 프로세스 불필요, CORS 이슈 자연 제거 (same-origin).
2. MCP는 같은 프로세스에서 7391 포트로 따로 서빙 (API 시작 완료 후 요청을 받기 시작).
3. `TASKFLOW_ENV=production`으로 설정되어 CORS가 `TASKFLOW_CORS_ORIGINS`에 지정된 항목으로 고정됨 (`*`는 안전을 위해 production에서 자동 제거).

릴리즈 파이프라인 예:

```sh
# 1) 빌드
make build                       # frontend/dist 생성

# 2) 환경 설정 (.env 예시)
# TASKFLOW_ENV=production
# TASKFLOW_API_PORT=80
# TASKFLOW_MCP_PORT=7391
# TASKFLOW_CORS_ORIGINS=https://taskflow.example.com
# TASKFLOW_FRONTEND_DIST_DIR=../frontend/dist

# 3) 실행 (필요시 systemd / pm2 / Docker 등에 래핑)
make start API_PORT=80

# 또는 수동으로
cd backend && TASKFLOW_ENV=production \
TASKFLOW_FRONTEND_DIST_DIR=../frontend/dist \
TASKFLOW_API_PORT=80 \
  .venv/bin/python -m app
```

리버스 프록시(Nginx/Caddy)를 쓰는 경우 `/`와 `/api/*`를 backend 포트로, `/mcp`를 MCP 포트로 각각 프록시하면 됩니다. HTTPS 종단도 리버스 프록시 계층에서 처리하는 것을 권장.

API와 MCP는 한 프로세스(`python -m app`)에서 하나의 Run Engine을 공유합니다. 둘 중 하나가 기동에 실패(포트 사용 중 등)하거나 종료 시그널을 받으면 둘 다 내려가며, 프로세스를 내리면 진행 중이던 Run도 모두 중단됩니다. 끊긴 Run은 프로세스가 다시 기동할 때 `FAILED`(`서버 재시작으로 중단`)로 정리됩니다. 한 Job에는 `RUNNING` Run이 하나만 허용되므로, 재기동 전까지는 그 Job을 새로 실행할 수 없습니다 — 기다릴 수 없다면 `POST /api/runs/{id}/cancel` 또는 UI의 정지 버튼으로 정리하세요. `0005_single_running_run` 이전에 시작된 Run도 기동 시 정리 대상입니다.

## 업그레이드

새 버전으로 코드를 갱신한 뒤에는 다음을 순서대로 수행합니다.

```sh
git pull
make setup-backend   # 의존성이 바뀐 경우
make migrate         # DB 스키마 갱신 (alembic upgrade head)
make build           # 프론트엔드가 바뀐 경우 — start/start-bg는 기존 dist를 재빌드하지 않음
make stop && make start-bg   # 또는 make start
```

- **프로세스 구성이 바뀌었습니다.** 예전에는 Backend와 MCP 서버가 별도 프로세스였고 지금은 `python -m app` 하나입니다. 이 변경을 받는 업그레이드에서는 `make start-bg` 전에 반드시 `make stop`을 실행해 이전 두 프로세스를 내리세요(`make stop`은 이전 pid 구성도 처리합니다). 남아 있으면 포트 충돌로 기동에 실패합니다.
- **`make migrate`는 필수입니다.** 서버 기동 시의 테이블 자동 생성은 새 테이블만 만들고 기존 테이블에 컬럼을 추가하지 않습니다. 예를 들어 Run 파라미터(`0003_run_params` — `jobs.params`·`runs.params`)와 Run 출력값(`0004_run_outputs` — `runs.outputs`)은 마이그레이션 없이 쓰면 `no such column` 오류가 납니다.
- 마이그레이션은 `backend/alembic/versions/`에 있으며 `TASKFLOW_DB_URL`이 가리키는 DB에 적용됩니다. 적용 전 `backend/taskflow.db`를 백업해 두세요.
- `make dev`는 Vite가 소스를 직접 서빙하므로 `make build`가 필요 없습니다.

## 환경변수 참조

`TASKFLOW_*_HOST`/`TASKFLOW_*_PORT`는 `python -m app`을 수동으로 실행할 때의 값입니다. make 타깃은 위 [네트워크 바인딩](#네트워크-바인딩)처럼 Make 변수로 덮어씁니다.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `TASKFLOW_ENV` | `dev` | `dev` \| `production` |
| `TASKFLOW_DB_URL` | `sqlite+aiosqlite:///./taskflow.db` | DB URL |
| `TASKFLOW_STORAGE_DIR` | `./storage` | 아티팩트·로그 루트 |
| `TASKFLOW_STEP_CWD` | `./storage/runtime` | Step `cwd` 미지정 시 사용할 기본 subprocess cwd |
| `TASKFLOW_API_HOST` / `TASKFLOW_API_PORT` | `127.0.0.1` / `8000` | REST 바인딩. Make에서는 `API_HOST` / `API_PORT` 사용 |
| `TASKFLOW_AUTH_ENABLED` | `false` | UI·REST 로그인 사용 |
| `TASKFLOW_AUTH_SESSION_HOURS` | `12` | 세션 만료 시간 (1~168시간) |
| `TASKFLOW_AUTH_SECURE_COOKIE` | 프로덕션 `true` | HTTPS에서만 세션 쿠키 전송 |
| `TASKFLOW_MCP_HOST` / `TASKFLOW_MCP_PORT` | `0.0.0.0` / `7391` | MCP 바인딩 (`python -m app`이 읽음) |
| `TASKFLOW_MCP_MAX_SYNC_SEC` | `600` | `run_job(sync)` 최대 대기 |
| `TASKFLOW_FRONTEND_HOST` / `TASKFLOW_FRONTEND_PORT` | `localhost` / `5173` | Vite 바인딩 |
| `TASKFLOW_API_HOST_PUBLIC` | `localhost` | 외부에서 본 API 호스트 (Vite proxy target) |
| `TASKFLOW_CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | 콤마 구분 origin 화이트리스트 |
| `TASKFLOW_FRONTEND_DIST_DIR` | *(unset)* | production 모드의 SPA dist 경로 |

## Step cwd 관리

Step은 기본적으로 `TASKFLOW_STEP_CWD`에서 실행됩니다. 특정 배포 Job처럼 실행 디렉토리가 필요한 경우 Builder 또는 REST Job 정의에서 Step별 `cwd`를 지정하세요.

```json
{
  "id": "deploy",
  "cwd": "/opt/taskflow/apps/api",
  "cmd": ["./deploy.sh"],
  "timeout": 300
}
```

명시적 `cwd`는 실행 전에 이미 존재하는 디렉토리여야 합니다. 존재하지 않거나 파일이면 해당 Step은 `FAILED`가 됩니다. 운영 배포에서는 상대 경로보다 절대 경로를 권장합니다.

`cd /path`를 별도 Step으로 두는 방식은 지원하지 않습니다. `cd`는 shell/process 상태 변경이라 다음 Step에 전달되지 않으며, TaskFlow는 이를 `policy.violation`으로 거부합니다.

## 데이터 위치

| 경로 | 내용 |
|---|---|
| `backend/taskflow.db` | SQLite DB (jobs, runs, audit, keys) |
| `backend/storage/runtime/` | Step 기본 subprocess cwd (`TASKFLOW_STEP_CWD` 기본값) |
| `backend/storage/logs/<run_id>/<step_id>.log` | Step 로그 파일 |
| `backend/storage/artifacts/` | 업로드된 아티팩트 바이너리 |
| `logs/taskflow.log`, `logs/backend.pid` | `make start-bg` 로그·PID |

런타임 데이터는 전부 gitignore됩니다. 전체 초기화는 `make reset`.
