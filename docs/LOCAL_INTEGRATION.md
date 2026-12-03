# Local Integration Runbook

This guide covers running the full **Noa / User Twin** stack locally: Next.js + Clerk frontend (`:3000`), Fastify + BullMQ API (`:4000`), Python AI engine (`:8100`), PostgreSQL (`:5432`), and Redis (`:6379`).

---

## 0. Start PostgreSQL and Redis

```bash
sudo service postgresql start && sudo service redis-server start
pg_isready -h 127.0.0.1 && redis-cli ping
```

Create the local database role and databases once (if not already present):

```bash
sudo -u postgres psql -c "CREATE ROLE user_twin LOGIN PASSWORD '<local-password>' CREATEDB;"
sudo -u postgres psql -c "CREATE DATABASE user_twin OWNER user_twin;"
sudo -u postgres psql -c "CREATE DATABASE user_twin_test OWNER user_twin;"
```

---

## 1. Backend Control Plane (`backend/api`, `:4000`)

```bash
cd backend/api
cp .env.example .env   # Fill values; never commit .env
npm ci
npx prisma migrate deploy
npm run dev            # Runs Fastify API + memory worker + twin-reply worker
```

---

## 2. Python AI Engine (`multi_agent_system`, `:8100`)

```bash
# From repository root
cp .env.example .env   # INTERNAL_SERVICE_SECRET must match backend/api/.env
pip install -r requirements.txt
python -m multi_agent_system.main --mode internal-api
```

- Bound to `127.0.0.1:8100` by default (`AI_ENGINE_HOST` / `AI_ENGINE_PORT`).
- Refuses to start if `INTERNAL_SERVICE_SECRET` is missing or shorter than 32 characters.
- Web-channel requests are restricted to `WEB_TWIN_TOOL_ALLOWLIST` (`memory_search`, `web_search`, `fetch_page`, `fetch_webpage`, `load_skill`).

---

## 3. Frontend (`frontend`, `:3000`)

```bash
cd frontend
cp .env.example .env.local   # Fill NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY & CLERK_SECRET_KEY
npm ci
npm run dev
```

---

## Environment Matrix

| Variable | Owner | Local Example | Production Note |
|---|---|---|---|
| `DATABASE_URL` | Backend (server) | `postgresql://user_twin:pw@127.0.0.1:5432/user_twin?schema=public` | Managed PostgreSQL TLS URL |
| `TEST_DATABASE_URL` | Backend (tests) | `postgresql://user_twin:pw@127.0.0.1:5432/user_twin_test?schema=public` | CI ephemeral Postgres DB |
| `REDIS_URL` | Backend (server) | `redis://127.0.0.1:6379` | Managed Redis (`rediss://...`) |
| `CLERK_PUBLISHABLE_KEY` | Backend (server) | `pk_test_...` | Clerk production publishable key |
| `CLERK_SECRET_KEY` | Backend + Frontend (server) | `sk_test_...` | Clerk production secret key (never `NEXT_PUBLIC_*`) |
| `CLERK_WEBHOOK_SIGNING_SECRET` | Backend (server) | `whsec_...` | Clerk dashboard webhook secret for `/api/webhooks/clerk` |
| `INTERNAL_SERVICE_SECRET` | Backend + Python (server) | 32+ char hex secret | Shared secret rotated across API and AI engine |
| `AI_ENGINE_URL` | Backend (server) | `http://127.0.0.1:8100` | Private VPC/internal service address |
| `AI_ENGINE_TIMEOUT_MS` | Backend (server) | `90000` | Request timeout in ms |
| `CORS_ORIGINS` | Backend (server) | `http://localhost:3000` | Comma-separated production web origin(s) |
| `INTERNAL_API_BASE_URL` | Python (server) | `http://127.0.0.1:4000` | Private control-plane URL for `/internal/v1/.../twin-context` |
| `AI_ENGINE_HOST` | Python (server) | `127.0.0.1` | Private interface bind address |
| `AI_ENGINE_PORT` | Python (server) | `8100` | Internal service port |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Frontend (public) | `pk_test_...` | Production Clerk publishable key |
| `NEXT_PUBLIC_API_URL` | Frontend (public) | `http://localhost:4000` | Public HTTPS API URL |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | Frontend (public) | `/sign-in` | App sign-in route |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | Frontend (public) | `/sign-up` | App sign-up route |
| `NEXT_PUBLIC_AUTH_GITHUB_ENABLED` | Frontend (public) | `false` | Set `true` if GitHub OAuth is enabled in Clerk |

---

## Verification Commands

```bash
cd backend/api && npm run typecheck && npm test && npm run build
cd frontend && npm run typecheck && npm run lint && npm run build
pytest multi_agent_system/tests -k "not live" -q
```
