# PegPay Setup & Configuration

## Prerequisites

- Node.js 18+
- A Pi Network developer account and app registered at [developer.pi](https://developer.pi)

## Installation

```bash
git clone <repo-url>
cd Pi-gatway
npm install
cp .env.example .env
# edit .env with your values
```

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `DATABASE_PATH` | No | `./pipeg.db` | SQLite file path (`":memory:"` for tests) |
| `PORT` | No | `3000` | HTTP listen port |
| `PI_API_KEY` | Yes (prod) | — | Pi Network developer API key |
| `PI_NETWORK_ENV` | No | `sandbox` | `sandbox` or `mainnet` |
| `PI_PRICE_SOURCE` | No | `coingecko` | `coingecko` or `mock` |
| `PI_PRICE_MAX_AGE_SECONDS` | No | `120` | Max age of cached price before 503 |
| `DEFAULT_BUFFER` | No | `0.04` | Rate buffer (0.04 = 4% markup, protects against slippage) |
| `QUOTE_TTL_SECONDS` | No | `90` | Seconds before a quote expires |
| `PAYMENT_AMOUNT_TOLERANCE` | No | `0.01` | Fraction below quoted Pi that is still accepted (0.01 = 1%) |
| `OPERATOR_ADMIN_KEY` | Yes | — | Bearer token for `/v1/admin/*` endpoints |
| `WEBHOOK_RETRY_INTERVALS_MS` | No | see below | Comma-separated retry delays in ms |

Default webhook retry schedule (comma-separated ms):
```
30000,60000,300000,900000,1800000,3600000,7200000,14400000,28800000,86400000
```
(30s, 1m, 5m, 15m, 30m, 1h, 2h, 4h, 8h, 24h — up to 10 attempts)

## Running

```bash
# development (ts-node, auto-restart on save)
npm run dev

# production (compile first)
npm run build
node dist/server.js
```

## Database

PegPay uses SQLite with WAL mode. The schema is applied automatically on startup.

**Backup**: Copy the `.db` file while the server is stopped, or use SQLite's
online backup API. WAL mode means reads never block writes.

**Migration**: Currently no migration framework — schema changes require a new
database or manual `ALTER TABLE` statements.

## Running tests

```bash
npm test                  # all tests
npm run test:phase1       # price & quote logic
npm run test:phase2       # charge lifecycle
npm run test:phase3       # merchant & key management
npm run test:phase4       # REST API
npm run test:phase5       # metering & billing
npm run test:phase6       # security
npm run test:concurrency  # concurrent access
```

Tests use an in-memory SQLite database and mock Pi client. No external services
are called.

## Deploying

PegPay is a standard Express app. It can be deployed on any Linux host:

1. Set all required environment variables (especially `PI_API_KEY` and
   `OPERATOR_ADMIN_KEY`)
2. Run `npm run build && node dist/server.js`
3. Put a reverse proxy (nginx, Caddy) in front for TLS

**Docker** (minimal example):

```dockerfile
FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY dist/ ./dist/
COPY src/db/schema.sql ./src/db/
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "dist/server.js"]
```

## First merchant setup

Once running:

```bash
# Create first merchant (replace admin key and URL)
curl -X POST http://localhost:3000/v1/admin/merchants \
  -H "Authorization: Bearer your-operator-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"name": "My App", "piPayeeUsername": "my_pi_username"}'
```

Save the returned `secretKey` immediately — it's shown only once.

## Security notes

- API keys are **never stored plaintext**. Only SHA-256 hashes are kept in the
  database. Even if the DB is leaked, keys are safe (they are 192-bit random,
  so SHA-256 is not reversible by brute force).
- Webhook signatures use HMAC-SHA256. The signing secret is `SHA256(your_secret_key)`.
  See `docs/quickstart.md` for verification code.
- All inputs are validated with Zod before reaching business logic.
- Bodies larger than 64 KB are rejected.
- All timestamps are Unix milliseconds (integer), not floating-point seconds.

## Legal / compliance notice

Pi Network is currently in a testnet/enclosed-mainnet phase. Before accepting
real Pi payments from real users in your jurisdiction, consult a lawyer regarding:

- Money transmission licensing requirements
- KYC/AML obligations
- Consumer protection rules

PegPay is provided as infrastructure — compliance is the operator's responsibility.
