# QueueLess API

Express 5 + MongoDB API for QueueLess, deployed on Render from this repo. The web app lives in its own repo and is deployed separately.

## Setup

1. Copy `.env.example` to `.env` and set `MONGODB_URI` to your Atlas connection string.
   In Atlas, allow your IP under **Network Access**. Every Atlas cluster is a replica set, which the API needs for transactions and change streams.
2. Run it:

```sh
npm install
npm run dev        # http://localhost:4000/api, restarts on file changes
npm run seed       # wipe the `queueless` database and reseed the demo orgs
npm run typecheck
npm start          # run without watching, as in production
```

On start, if the database has no organisations, it seeds City Care Clinic, Sunrise Bank and a suspended Ward 12 office (`SEED_IF_EMPTY`, on by default in development and off in production). The API only touches the database named by `MONGODB_DB` (default `queueless`).

### Demo accounts

All use `DEMO_PASSWORD` (default `queueless-demo`; change it in `.env` before seeding if you like).

| Email | Role |
|---|---|
| `platform@queueless.test` | Platform Admin |
| `admin@citycare.test` | Org Admin, City Care Clinic |
| `asha@citycare.test` | Staff, City Care Clinic |
| `admin@sunrise.test` | Org Admin, Sunrise Bank |
| `*.bot@citycare.test`, `kiran.bot@sunrise.test` | Staff accounts used by the QueueLess simulator |

Anyone can register; new accounts are visitors.

### Google sign-in

1. In Google Cloud Console → APIs & Services → Credentials, open the OAuth 2.0 client and add the Authorized redirect URI `http://localhost:5173/api/auth/google/callback` (it goes through the web app's Vite proxy, so cookies land on the web app's origin).
2. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` and restart the API.

The web app shows "Continue with Google" only when both are set (`GET /auth/providers`).

## What's built (P0)

| Area | Endpoints | Features |
|---|---|---|
| Auth | `POST /auth/register`, `/login`, `/refresh`, `/logout`, `GET /auth/me`, `/auth/providers`, `/auth/google`, `/auth/google/callback` | AUTH-01 to AUTH-04 |
| Public | `GET /orgs/:slug`, `/services`, `/services/summary`, `/display`, `/stream` | JOIN-01 picker, DSP-01, LIVE-01 |
| Visitor (guest or signed in) | `POST /orgs/:slug/tokens`, `GET /orgs/:slug/tokens/:id`, `POST …/tokens/:id/cancel`, `GET /orgs/:slug/my-tokens` | JOIN-01, LIVE-02, JOIN-03 |
| Staff (ST, OA) | `GET /orgs/:slug/counters`, `GET …/counters/:id/queue`, `POST …/counters/:id/claim`, `/release`, `/call-next`, `POST …/tokens/:id/arrived`, `/complete`, `/recall` | STF-01 to STF-04 |
| Org admin (OA) | `GET /orgs/:slug/overview` | ANL-01 |
| Platform (PA) | `GET /platform/overview` | PLAT-04 |

### How sign-in works

- **Passwords** are hashed with argon2id. Login is limited to 5 failures per minute per IP + email (then `429`), and a wrong email and a wrong password get the same message.
- **Access token:** a JWT (HS256, 15 min) with only `sub`, `platformRole` and `sid`. Org roles are never in the token: `requireOrgRole` loads the caller's membership on every request, so a role change applies immediately. No membership, or the wrong role, answers `404`.
- **Refresh token:** 256 random bits in an httpOnly, Secure, SameSite=Strict cookie on `/api/auth`, stored only as a SHA-256 hash. Each refresh rotates it. Presenting a used token revokes the whole login (family), except within 10 s of its use, which is treated as two tabs racing and answered `409` so the client retries.
- **Counters belong to people:** only the staff member holding a counter can call, mark arrived, complete or recall there; an Org Admin can act at any counter.
- **Google** (`src/modules/auth/google.ts`): Authorization Code + PKCE by hand. `state`, the PKCE verifier and a nonce live in an `OAuthAttempt` record (10 min TTL, deleted on first use), referenced by a SameSite=Lax `ql_oauth` cookie. The ID token's signature, `iss`, `aud`, `exp`, `nonce` and `email_verified` are checked. The first sign-in creates a user; later ones match on Google `sub`. If the email already belongs to a password account, sign-in is refused: linking (AUTH-05) needs the password first and isn't built yet.
- **Platform Admins** get no org access through the normal org routes (PLAT-05's audited path is separate and not built yet).

How the rules are enforced (see `src/modules/queue.service.ts`):

- **Token numbers:** a daily counter per service, incremented with `findOneAndUpdate` + `$inc`.
- **One active token per phone per service:** a unique partial index on `{ orgId, serviceId, guestPhone }` where `active: true`.
- **State table:** every transition is one conditional `findOneAndUpdate` that only matches allowed "from" states; anything else is `409`.
- **Call next:** an atomic `findOneAndUpdate` sorted by `joinedAt, seq`, so two counters can't claim the same token.
- **Releasing a counter:** a transaction puts its called tokens back in line at their original place.
- **Estimates:** EST-01 moving average (α = 0.2, outliers over 5× ignored) and the EST-02 range.
- **Live updates:** one MongoDB change stream per process, fanned out as SSE to each org's clients. Events carry ids only, never names.

## Deployment (Docker)

The image runs the TypeScript sources directly on Node 26 (built-in type stripping): no build step, no `tsx`, no dev dependencies. The build typechecks first, so a commit that doesn't typecheck can't produce an image.

```sh
docker build -t queueless-api .
docker run --env-file .env -e NODE_ENV=production -p 4000:4000 queueless-api
```

The container runs as the unprivileged `node` user, listens on `PORT` (default 4000), has a `HEALTHCHECK` on `GET /api/health` (503 until MongoDB is connected), and shuts down gracefully on `SIGTERM` (open event streams are closed; the web app reconnects).

### Production environment

Set these in your platform's secret store, never in the image:

| Variable | Production value |
|---|---|
| `NODE_ENV` | `production` (the image sets it) |
| `MONGODB_URI` | Atlas connection string. Allow the server's outbound IP in Atlas **Network Access**. |
| `MONGODB_DB` | `queueless`, or a separate database per environment |
| `JWT_SECRET` | Required. At least 32 random characters, e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `WEB_ORIGIN` | The web app's origin, or several comma-separated (e.g. `https://queueless-fe.onrender.com,http://localhost:5173`). All pass CORS; Google sign-in returns people to the one they started from (by `Referer`), else the first. |
| `TRUST_PROXY` | Number of proxies in front of the API (usually `1` behind a load balancer), so login rate limiting sees the visitor's IP |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional. Leave unset to hide Google sign-in. |
| `GOOGLE_REDIRECT_URI` | This API's public callback, e.g. `https://queueless-be.onrender.com/api/auth/google/callback`. Sign-ins from a `localhost` web app use `http://localhost:5173/api/auth/google/callback` (through the dev proxy) instead. Register both in Google Cloud Console. |
| `SEED_IF_EMPTY` | Leave unset: it defaults to `false` in production. Setting it to `true` there requires a non-default `DEMO_PASSWORD`, because the demo accounts would otherwise be a public backdoor. |

Never run `npm run seed` against a production database: it deletes everything first.

### Render

`render.yaml` defines the service. Render builds the Dockerfile, sets `PORT` (10000), generates `JWT_SECRET` once, and checks `/api/health` before sending traffic to a new deploy.

1. Push this repo to GitHub.
2. Render Dashboard → **New → Blueprint** → pick the repo. Before applying, check `region` (can't be changed later; pick the one nearest your Atlas cluster) and `plan` in `render.yaml`.
3. Fill in the values Render asks for:

   | Variable | Now (web app running locally) | Later (web app deployed) |
   |---|---|---|
   | `MONGODB_URI` | Atlas connection string | same |
   | `WEB_ORIGIN` | `http://localhost:5173` | the web app's URL, plus `,http://localhost:5173` to keep local development working |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | your Google OAuth client | same |
   | `GOOGLE_REDIRECT_URI` | blank | `https://<this service>/api/auth/google/callback`, also registered in Google |

4. **Atlas access:** in the service → **Connect → Outbound**, copy the outbound IP ranges and add each one in Atlas → Network Access. Until then the deploy fails its health check with a MongoDB connection error in the logs.
5. Point the local web app at it: in the web app, create `.env.local` with `API_PROXY_TARGET=https://<service>.onrender.com` and restart `npm run dev`. The browser keeps talking to `localhost:5173`, so sign-in cookies and Google sign-in work as in development.

Every push to the default branch redeploys (`autoDeployTrigger: commit`). Free instances sleep after 15 minutes without traffic: the first request then takes about a minute and open event streams drop (the web app reconnects).

### When the web app is deployed

Sign-in uses a `SameSite=Strict` refresh cookie on `/api/auth`, so the browser must see the API as the **same site** as the web app:

- **Simplest:** serve both on one domain, with `/api/*` routed to this container (as the Vite proxy does in development). Then `GOOGLE_REDIRECT_URI` is `https://<domain>/api/auth/google/callback`.
- **Subdomains** of one registered domain (`app.example.com` and `api.example.com`) also count as same-site. Set `WEB_ORIGIN=https://app.example.com` and `GOOGLE_REDIRECT_URI=https://api.example.com/api/auth/google/callback`. The web app then has to call the API's full URL with `credentials: 'include'` (it uses relative `/api` paths today).
- Unrelated domains **won't work**: the browser won't send the cookie. That includes two Render hosts: `onrender.com` is a public suffix, so `a.onrender.com` and `b.onrender.com` are different sites. Use your own domain for both, under **Settings → Custom Domains** on each service.

The event stream (`/api/orgs/:slug/stream`) is a long-lived HTTP response: give it a proxy read timeout of several minutes and turn off response buffering (`X-Accel-Buffering: no` for nginx). The API keeps one change stream per instance, so it scales horizontally without sticky sessions.

## Layout

```
src/
├── server.ts            # connect, seed if empty, start change stream, listen
├── app.ts               # middleware: helmet, cors, json, pino-http, errors
├── config.ts            # env, validated with Zod
├── db.ts / seed.ts / models.ts
├── lib/                 # HttpError + error handler + Zod parse, logger
└── modules/
    ├── routes.ts        # all REST routes, input validated with Zod
    ├── queue.service.ts # business rules and atomic writes
    ├── views.ts         # read models per screen
    ├── stream.ts        # change stream → SSE
    └── dto.ts           # response shapes (staff vs public)
```

## Not built yet

- **Linking accounts (AUTH-05).** Linking or unlinking Google on an existing password account.
- **Display device pairing (AUTH-06).** `/display` and the event stream are still open; both carry token numbers and ids only, never names. Stream tickets (TECH_STACK §5) aren't built, because the stream carries nothing private today.
- **Invites (PLAT-02, ORG-04).** Staff and admins exist only through the seed for now.
- **`JWT_SECRET`** is random per start in development, so access tokens don't survive an API restart (the web app refreshes silently). Set it in `.env` to keep them.
- **OpenAPI.** The response shapes are mirrored by hand in the web app (`src/api/types.ts`). Generating an OpenAPI spec from the Zod schemas is the next step.
- **Tests,** including the concurrency and org-isolation tests from TECH_STACK §9.
- All P1 features, and the deadline sweeper they need.
