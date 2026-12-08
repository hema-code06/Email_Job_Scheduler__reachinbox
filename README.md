# 📧 Email Job Scheduler

**A production-style email scheduling service with a React dashboard — users schedule bulk emails, and the system sends them at the right time, survives restarts, respects per-sender hourly limits and alerts Slack when a limit is hit.**

* **As a user:** sign in with Google, compose a campaign for a list of recipients, schedule it now or later, and track every email on the Scheduled and Sent tabs.
* **As an operator:** watch the queue live in Bull Board, rely on restart-safe scheduling (no cron anywhere), and get a Slack message when a sender reaches its hourly limit.

> 🌐 **Live link:** not deployed publicly. Run it locally ([Local setup](#-local-setup)) or deploy it yourself on any server ([Deployment](#-deployment)).

## ✨ Features

### 📬 Users (dashboard)

- Sign in with Google, log out, and see your name, email and avatar in the header.
- **Scheduled** and **Sent** tabs with live counts (refreshed every 10 seconds), plus loading, empty and error states. Sent includes failed emails with their error.
- **Compose** page: sender picker, CSV or text list upload with a "N email addresses detected" count, subject, body, delay between emails, hourly limit, **Send Later** (date picker with presets) and **Schedule**.
- Create a test sender in one click with **+ New sender** (a fresh Ethereal fake-SMTP account).
- Search across both tabs (debounced, powered by Elasticsearch).
- Email detail page with sender, recipient, time, body and any send error.
- Connect and disconnect Slack from the header.

### ⚙️ Scheduling engine (backend)

| Requirement | Implementation |
|---|---|
| Scheduler | BullMQ delayed jobs, no cron |
| Persistence | Redis AOF, Postgres as source of truth, startup reconcile |
| No duplicates | Job id, atomic claim, idempotency key |
| Concurrency | `WORKER_CONCURRENCY` |
| Delay between emails | BullMQ limiter, `MIN_DELAY_BETWEEN_EMAILS_MS` |
| Hourly limit | Redis `INCR` counters per sender per hour, over-limit jobs delayed to the next window |
| Multiple senders | `Sender` table, Ethereal accounts |
| Slack alerts | OAuth v2 flow, live webhook message on limit hit |
| Search | Elasticsearch indexing and search endpoint |
| Queue visibility | Bull Board at `/admin/queues` |

### 🔔 Slack notifications

- Users connect Slack through the real OAuth v2 flow; the incoming-webhook URL is stored per user.
- When a sender hits its hourly limit, a message is posted, for example: *Hourly limit (2) reached for someone@ethereal.email. Pending emails rescheduled to 2026-09-30T16:00:00.000Z.*
- Only the first limit hit per sender per hour sends a message, even with several workers.
- If Slack is not connected, nothing is sent and nothing breaks. Connecting later works immediately; disconnecting deletes the webhook.
- A failed Slack call is logged and never affects email delivery.

### 🛂 Access rules

- The login page is public. Every dashboard page, compose page and API route (except `/health` and the OAuth callbacks) needs a valid session cookie.
- Users only ever see and search their own emails and senders.
- Unauthenticated visitors are redirected to `/login`.
- Bull Board uses the same session cookie.

## 🛠️ Tech stack

### Frontend

| Technology | Purpose |
| --- | --- |
| React 19 and TypeScript | User interface |
| Vite | Build tool and dev server |
| Tailwind CSS 4 | Styling |
| TanStack Query | Data fetching, caching and 10-second polling |
| React Router 7 | Routing and protected routes |
| Axios | API client (sends cookies) |
| React Hot Toast | Notifications |

### Backend

| Technology | Purpose |
| --- | --- |
| Node.js 20 and Express 5 (TypeScript) | REST API |
| BullMQ on Redis | Delayed jobs, limiter, worker (AOF persistence enabled) |
| PostgreSQL and Prisma 7 | Database and migrations |
| Nodemailer with Ethereal | Fake SMTP sending |
| Elasticsearch 8 | Email search |
| Google OAuth 2.0 and JWT (httpOnly cookie) | Authentication, 7-day expiry |
| Slack OAuth v2 and incoming webhooks | Limit alerts |
| Bull Board | Queue dashboard |
| Zod | Request and environment validation |
| Axios, ioredis, dotenv | HTTP calls, Redis client, config |

### Hosting and tooling

| Service | Purpose |
| --- | --- |
| Docker Compose | Local infrastructure (Postgres, Redis, Elasticsearch) and the full production stack |
| Caddy | Serves the built frontend, proxies the API, automatic HTTPS |
| Any Linux server (AWS EC2, DigitalOcean, Hetzner, Oracle Cloud) | Production hosting, see [Deployment](#-deployment) |
| Postman | API testing |

## 🧭 Architecture

```text
Browser (React)
   |  POST /api/emails/schedule
   v
Express API ──> PostgreSQL (one row per recipient, status SCHEDULED)
   |
   └──> BullMQ delayed job per email (jobId = email id) ──> Redis
                                                              |
                                          Worker process <────┘
                                            1. claim row (SCHEDULED -> PROCESSING)
                                            2. check hourly limit (Redis counter)
                                            3. send via SMTP
                                            4. update row (SENT / FAILED) + index in Elasticsearch
                                            5. on limit hit: delay job + Slack message
```

1. The API and the worker are **two separate processes**. Emails are only sent while the worker is running.
2. The user is always taken from the JWT cookie, never from the request body. Every query is filtered by that user.
3. PostgreSQL is the source of truth; Redis only holds the timing. Elasticsearch is a search index and never blocks sending.
4. Rows for a batch share a `batchId`.

### 🕒 Scheduling

`POST /api/emails/schedule` takes a sender, subject, body, recipient list, start time, delay and hourly limit. It removes duplicate recipients, stores one `Email` row per recipient and spaces them out: `scheduledAt = startTime + index * delaySeconds`. Each email becomes a BullMQ delayed job with `delay = scheduledAt - now`. There is no cron, no polling loop and no scheduler library.

### 💾 Persistence and restarts

- Redis runs with AOF persistence, so delayed jobs survive a Redis or machine restart.
- When the worker boots, `reconcile()` reads every `SCHEDULED` row and re-adds its job. BullMQ ignores a job whose id already exists, so surviving jobs are untouched and only missing ones are recreated.
- The worker prints `Worker ready, reconciled N pending emails` on startup and closes cleanly on `SIGTERM` / `SIGINT`.

### 🔁 Idempotency (no duplicate sends)

1. **Job id.** The BullMQ `jobId` is the email's id, so the same email can never be queued twice.
2. **Atomic claim.** Before sending, the worker runs `UPDATE ... SET status='PROCESSING' WHERE id=? AND status='SCHEDULED'`. Only one worker wins; a duplicate finds count 0 and exits.
3. **Request level.** The schedule endpoint accepts an `Idempotency-Key` header. Repeating a request with the same key returns the original result (kept in Redis for 24 hours). The compose page sends one key per page visit.

### 🚦 Concurrency and rate limits

- `WORKER_CONCURRENCY` sets how many jobs run in parallel.
- A BullMQ limiter (`max: 1` per `MIN_DELAY_BETWEEN_EMAILS_MS`, default **2 seconds**) enforces a minimum gap between sends. It lives in Redis, so it holds across several workers, and applies to the whole queue.
- **Hourly limit:** counters live in Redis under `rl:{senderId}:{hourWindow}` (UTC clock hour), using an atomic `INCR` with a 2-hour expiry. The effective limit is `min(hourlyLimit from the form, MAX_EMAILS_PER_HOUR_PER_SENDER)`.
- When the limit is exceeded the job is **not dropped or failed**: the row goes back to `SCHEDULED` with `scheduledAt` set to the start of the next hour, and the job is moved there with `moveToDelayed`.

### 📈 Behavior under load (1000+ emails)

All rows go in with one `createMany` and all jobs with one `addBulk`. The worker sends at most one email per 2 seconds, up to the hourly limit per sender; the rest move to the next hour window. A batch of N emails with limit L takes about `ceil(N / L)` hours to drain.

### 🔍 Search

Every email is indexed in Elasticsearch when created and again on each status change, and the worker backfills the index on startup. `GET /api/emails/search?q=` runs a multi-field match on recipient, subject and body, filtered to the logged-in user (max 50 results). If `ELASTICSEARCH_URL` is empty, the same endpoint falls back to a case-insensitive Postgres search, so the app also runs on small servers.

### 🔌 API reference

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/health` | Health check (no login) |
| GET | `/api/auth/google` | Start Google login |
| GET | `/api/auth/google/callback` | Google OAuth callback |
| GET | `/api/auth/me` | Current user |
| POST | `/api/auth/logout` | Clear the session cookie |
| GET / POST | `/api/senders` | List senders / add your own SMTP sender |
| POST | `/api/senders/ethereal` | Create an Ethereal test sender |
| POST | `/api/emails/schedule` | Schedule a batch (`Idempotency-Key` header supported) |
| GET | `/api/emails/scheduled` | Scheduled and processing emails |
| GET | `/api/emails/sent` | Sent and failed emails |
| GET | `/api/emails/search?q=` | Search emails |
| GET | `/api/emails/:id` | Email detail |
| GET | `/api/slack/connect` | Start Slack OAuth |
| GET | `/api/slack/callback` | Slack OAuth callback |
| GET / DELETE | `/api/slack/status`, `/api/slack` | Slack connection status / disconnect |
| GET | `/admin/queues` | Bull Board (login required) |

## 🔧 Local setup

Requirements: Node.js 20 or newer, Docker Desktop, a Google account and a Slack workspace. Elasticsearch needs roughly 1 GB of free memory (it is optional, see below).

### 1. Clone and start the infrastructure

```bash
git clone https://github.com/<your-username>/<your-repo>.git
cd <your-repo>

docker compose up -d
docker compose ps
```

Postgres (5432), Redis (6379) and Elasticsearch (9200) should all be running. Redis runs with `--appendonly yes` so delayed jobs are saved to disk.

### 2. Environment files

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

`backend/.env`:

| Variable | Description |
|---|---|
| `PORT` | API port (default 4000) |
| `DATABASE_URL` | Postgres URL, e.g. `postgresql://app:app@localhost:5432/scheduler` |
| `REDIS_URL` | Redis URL, e.g. `redis://localhost:6379` |
| `ELASTICSEARCH_URL` | e.g. `http://localhost:9200`. Optional: if empty, search uses Postgres instead |
| `JWT_SECRET` | Random string, 16+ characters |
| `FRONTEND_URL` | e.g. `http://localhost:5173` (CORS origin and redirect target) |
| `NODE_ENV` | `development` or `production` |
| `COOKIE_SAME_SITE` | `lax` (default), `strict` or `none` (only if frontend and API are on different sites) |
| `COOKIE_SECURE` | `true` in production over HTTPS (forced on when `COOKIE_SAME_SITE=none`) |
| `WORKER_CONCURRENCY` | Jobs processed in parallel (default 5) |
| `MIN_DELAY_BETWEEN_EMAILS_MS` | Minimum gap between sends (default 2000) |
| `MAX_EMAILS_PER_HOUR_PER_SENDER` | Global cap per sender per hour (default 200) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Google OAuth (required) |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_REDIRECT_URI` | Slack OAuth (required) |

`frontend/.env`:

```env
VITE_API_URL=http://localhost:4000
```

### 3. Google OAuth

1. In Google Cloud Console, create a project and configure the OAuth consent screen (External). Add your Google account under **Test users**.
2. Create an **OAuth client ID** of type Web application.
3. Add the authorized redirect URI `http://localhost:4000/api/auth/google/callback`.
4. Copy the client ID and secret into `backend/.env`.

The consent screen is in Testing mode, so only listed test users can sign in.

### 4. Slack OAuth

1. Create an app at https://api.slack.com/apps (from scratch).
2. Under **OAuth & Permissions**, add the bot scope `incoming-webhook`.
3. Add the redirect URL from `SLACK_REDIRECT_URI` and save it.
4. Copy the client ID and secret into `backend/.env`.

### 5. Ethereal (fake SMTP)

In **Compose**, click **+ New sender**. The backend creates an Ethereal test account and stores it as a sender. You can also add your own with `POST /api/senders`. To read delivered mail, open https://ethereal.email/messages and log in with the sender's SMTP credentials (visible in the `Sender` table via `npx prisma studio`). Ethereal accounts expire after a while; create a new sender if sends fail with `535 Authentication failed`.

### 6. Run

```bash
# Terminal 1: API
cd backend
npm install
npx prisma migrate deploy
npm run dev

# Terminal 2: worker (emails are only sent while this runs)
cd backend
npm run dev:worker

# Terminal 3: frontend
cd frontend
npm install
npm run dev
```

Open http://localhost:5173. The worker should print `Worker ready, reconciled N pending emails`. The queue dashboard is at http://localhost:4000/admin/queues while you are logged in.

## 🚀 Deployment

The project is not tied to Vercel. The recommended setup is **one Linux server running Docker Compose**: Postgres, Redis, Elasticsearch, the API, the worker and Caddy (static frontend, reverse proxy and automatic HTTPS) on a single domain. Same domain means no CORS or cross-site cookie problems.

### Free live link (recommended for demos)

Use an **Oracle Cloud Always Free** VM (Ubuntu, ARM Ampere A1 with 2 to 4 GB RAM) and a free **DuckDNS** subdomain (e.g. `my-scheduler.duckdns.org`), then follow the steps below. Leave `ELASTICSEARCH_URL` empty so search uses Postgres and the stack fits in small memory. Open ports 80 and 443 in the Oracle security list **and** on the VM:

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

> ⚠️ **Render's free plan cannot run this project.** The worker sends mail over SMTP (port 587), and Render blocks outbound SMTP ports 25, 465 and 587 on free web services. Use a VM (Oracle, Google Cloud, AWS, DigitalOcean, Hetzner) or a paid Render instance.

### Server and domain

- A server with **1 GB RAM or more** (2 GB or more if you also run Elasticsearch): Oracle Cloud free tier, AWS EC2 (t3.small), DigitalOcean or Hetzner.
- A domain or subdomain (e.g. `mail.example.com` or a free DuckDNS name) with an A record pointing at the server's IP.
- Open ports 22, 80 and 443 in the firewall or security group.

### Steps

1. Install Docker on the server:

   ```bash
   curl -fsSL https://get.docker.com | sh
   ```

2. Clone the repository and create the production env file:

   ```bash
   git clone https://github.com/<your-username>/<your-repo>.git
   cd <your-repo>
   cp deploy/production.env.example .env
   nano .env
   ```

   Set `DOMAIN`, a strong `POSTGRES_PASSWORD` and `JWT_SECRET`, and the Google and Slack credentials. Keep `COOKIE_SECURE=true`.

3. In Google Cloud Console add the redirect URI `https://<your-domain>/api/auth/google/callback` (and your Google account as a test user). In the Slack app add `https://<your-domain>/api/slack/callback`.

4. Start everything:

   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   docker compose -f docker-compose.prod.yml logs -f api worker
   ```

   The API container runs `prisma migrate deploy` before starting. Look for `API on 4000` and `Worker ready, reconciled N pending emails`.

5. Open `https://<your-domain>`, log in with Google, create a sender and schedule a test email.

### Operations

```bash
docker compose -f docker-compose.prod.yml ps                  # status
docker compose -f docker-compose.prod.yml logs -f worker      # worker logs
git pull && docker compose -f docker-compose.prod.yml up -d --build   # update
```

Data lives in Docker volumes (`pgdata`, `redisdata`, `esdata`), so it survives restarts and updates. Back up `pgdata` regularly; Postgres is the source of truth and Redis and Elasticsearch can be rebuilt from it by the worker's startup reconcile and reindex.

### Alternative: split hosting

If you prefer managed services (on a **paid** plan, because free plans block SMTP), run the API and the worker as two services from `backend/` (build `npm install && npm run build`, start `npm run start` and `npm run start:worker`) on Render, Railway or Fly.io, and host `frontend/dist` on Netlify or Cloudflare Pages with a rewrite of every route to `index.html`. Use managed Postgres, a Redis that does not evict keys (BullMQ requires it) and an Elasticsearch service such as Elastic Cloud. Put both on subdomains of one custom domain (e.g. `app.example.com` and `api.example.com`) so the login cookie works, set `VITE_API_URL` to the API URL at build time, `FRONTEND_URL` to the frontend URL, and `COOKIE_SECURE=true`. If they end up on different sites, also set `COOKIE_SAME_SITE=none`, though some browsers block those third-party cookies.

## 🛡️ Security

- Google OAuth only; sessions are JWTs in an **httpOnly** cookie that expires after 7 days.
- Cookie `SameSite` and `Secure` are configurable for production HTTPS.
- Every API route checks the session, and every query is scoped to the logged-in user.
- Slack OAuth uses a signed, 10-minute `state` token so a callback cannot be forged.
- Request bodies and environment variables are validated with Zod; the server refuses to start with missing config.
- Production secrets live in `.env` files that are git-ignored.

## ⏳ Assumptions, trade-offs and known limitations

- **Not deployed publicly.** The Google consent screen is in Testing mode, so only listed test users can sign in.
- **SMTP passwords are stored in plain text.** They belong to throwaway Ethereal accounts. A real system would encrypt them.
- **At-most-once sending.** If a worker is killed between claiming an email and finishing the send, that row stays `PROCESSING` and is not retried. This is deliberate, so an email is never sent twice.
- **No automatic retries.** A failed send is marked `FAILED` with the error saved.
- **The hourly window is a fixed UTC clock hour**, not a rolling window. The counter is per sender, so two batches from the same sender with different hourly limits share one counter.
- **The effective gap between sends** is the larger of the compose form's delay and `MIN_DELAY_BETWEEN_EMAILS_MS`.
- **Bull Board** is visible to any logged-in user, which is fine for a demo but not for production.
- **Plain-text bodies.** The compose body is plain text (line breaks become `<br>`). Rich-text toolbar, attachments, and email and password login are not implemented; login is Google only.
- **No pagination.** The tables load every email for the user, and search returns at most 50 results.

## 📈 Future improvements

- [ ] Automatic retries with backoff for failed sends
- [ ] Recovery of emails stuck in `PROCESSING` after a worker crash
- [ ] Encrypt stored SMTP credentials
- [ ] Restrict Bull Board to admin users
- [ ] Pagination for the Scheduled and Sent tables
- [ ] Rich-text editor and attachments
- [ ] Rolling-window hourly limits and per-sender delay
- [ ] Automated unit and integration tests

---

*Built with ❤️ React · TypeScript · Node.js · Express · BullMQ · Redis · PostgreSQL · Prisma · Elasticsearch · Docker · Caddy*
