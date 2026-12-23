# StellarLend REST API

REST API for StellarLend core lending operations (deposit, borrow, repay, withdraw) with Stellar Horizon and Soroban RPC integration.

## Features

- REST endpoints for deposit, borrow, repay, withdraw operations
- Request validation and error handling
- Transaction submission and monitoring
- Rate limiting and security middleware
- 95%+ test coverage

## Quick Start

```bash
cd api
npm install
cp .env.example .env
# Edit .env with your configuration
npm run dev
```

## Configuration

Required environment variables in `.env`:

```env
PORT=3000
STELLAR_NETWORK=testnet
HORIZON_URL=https://horizon-testnet.stellar.org
SOROBAN_RPC_URL=https://soroban-testnet.stellar.org
CONTRACT_ID=<your_deployed_contract_id>
JWT_SECRET=<your_secret_key>
STELLAR_API_HOOK_SECRET=<your_hook_secret>
CORS_ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
TRUST_PROXY=false
```

`CONTRACT_ID` is the single source of truth for the lending contract and `SOROBAN_RPC_URL` for the RPC endpoint; `CONTRACT_ID` is validated as a Stellar contract StrKey when non-empty. `LENDING_CONTRACT_ID` is deprecated: if it is set, the API logs a deprecation warning and only falls back to it when `CONTRACT_ID` is empty.

`TRUST_PROXY` is false by default, preserving direct peer IP behavior. When the API runs behind a trusted load balancer or ingress, set it to `1` for one proxy hop (or to the exact number of trusted hops). Boolean `true` is also accepted. Only enable this in a deployment where untrusted clients cannot bypass the proxy, because forwarded addresses are security-sensitive.

`CORS_ALLOWED_ORIGINS` is a comma-separated list of browser origins. Entries are trimmed and empty entries are ignored. In production, the default is an empty list, so cross-origin access is denied unless origins are explicitly configured. In development, the default is `*`.

Circuit breaker tuning (optional, environment variables):

```env
# Rolling window size in ms used to compute failure rate (default 60000)
CB_WINDOW_MS=60000
# Failure rate (fraction) above which the circuit opens (default 0.5)
CB_FAILURE_THRESHOLD=0.5
# Minimum number of requests in window before evaluating failure rate (default 5)
CB_MIN_REQUESTS=5
# Time to keep circuit OPEN in ms before transitioning to HALF_OPEN (default 30000)
CB_OPEN_MS=30000
# Number of successful trial requests in HALF_OPEN to close circuit (default 2)
CB_HALF_OPEN_TRIAL=2
```

## API Endpoints

### Health Check
`GET /api/health` - Check service status

### Deep Health Check
- `GET /api/health/healthz` - Deep liveness and readiness check. Returns structured status and diagnostic info:

  - `rpc` (boolean): whether Soroban RPC responded to health probe
  - `contract` (boolean): whether the configured lending contract is reachable (invocation)
  - `ledger` (number|null): latest ledger sequence observed from Horizon when available

  Returns HTTP `200` when both `rpc` and `contract` are true, otherwise `503`.

SLO: The service aims for 99.9% availability for `/api/health/healthz` (RPC + contract reachable). Use a short scrape interval (e.g. 10s) and alert on consecutive failures for 1 minute.
The health endpoint now includes Soroban RPC circuit breaker metrics under `services.sorobanBreaker`:

```json
{
  "status": "healthy|unhealthy",
  "timestamp": "...",
  "services": {
    "horizon": true,
    "sorobanRpc": true,
    "sorobanBreaker": {
      "state": "CLOSED|OPEN|HALF_OPEN",
      "windowMs": 60000,
      "total": 10,
      "failures": 3,
      "failureRate": 0.3
    }
  }
}
```

### Token Generation
`POST /api/lending/token` - Generate a JWT bearer token for an authenticated Stellar address

Request body:
```json
{
  "address": "G...",
  "network": "testnet"
}
```
Response:
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

Tokens can also be generated directly in backend code using `generateToken(address, network)` from `middleware/authorization`.

## Lending Write Operations (Authentication Required)

All lending write routes (`/deposit`, `/borrow`, `/repay`, `/withdraw`) require:
1. `Authorization: Bearer <token>` header with a valid JWT token.
2. Address binding: `userAddress` in the request body must match the authenticated `address` in the token.

Requests without a valid token return HTTP `401 Unauthorized`. Requests where the authenticated address does not match `userAddress` in the body return HTTP `403 Forbidden`.

### Deposit Collateral
`POST /api/lending/deposit`
Headers: `Authorization: Bearer <token>`
```json
{
  "userAddress": "G...",
  "amount": "10000000"
}
```
Returns `{ "xdr": "...", "networkPassphrase": "..." }` for client-side signing.

### Borrow Assets
`POST /api/lending/borrow`
Headers: `Authorization: Bearer <token>`
```json
{
  "userAddress": "G...",
  "amount": "5000000"
}
```
Returns `{ "xdr": "...", "networkPassphrase": "..." }` for client-side signing.

### Repay Debt
`POST /api/lending/repay`
Headers: `Authorization: Bearer <token>`
```json
{
  "userAddress": "G...",
  "amount": "5500000"
}
```
Returns `{ "xdr": "...", "networkPassphrase": "..." }` for client-side signing.

### Withdraw Collateral
`POST /api/lending/withdraw`
Headers: `Authorization: Bearer <token>`
```json
{
  "userAddress": "G...",
  "amount": "2000000"
}
```
Returns `{ "xdr": "...", "networkPassphrase": "..." }` for client-side signing.

### Submit Signed Transaction
`POST /api/lending/submit` (requires `Authorization: Bearer <jwt>`)
```json
{
  "xdr": "<client-signed-transaction-xdr>"
}
```
Verifies that the transaction's source account matches the authenticated JWT address, submits the signed XDR to Stellar, and monitors confirmation.

All amounts in stroops (1 XLM = 10,000,000 stroops)

## Request Validation

Lending routes validate request bodies before calling Stellar or Soroban services:

- `userAddress` must be a valid Stellar account or contract address.
- `assetAddress` is optional, but when provided must be a valid Stellar account or contract address.
- `amount` must be a base-10 integer string, greater than zero, and within the signed i128 range (`-170141183460469231731687303715884105728` through `170141183460469231731687303715884105727`).
- Unknown fields (such as `userSecret`) are rejected. Secrets must never be sent over HTTP.

Validation failures return HTTP `400` with the shared error shape:

```json
{
  "success": false,
  "error": "userAddress: Must be a valid Stellar account or contract address"
}
```

## Testing

```bash
npm test              # Run all tests
npm test -- --coverage  # With coverage report
```

Test coverage: 95%+ (branches, functions, lines, statements)

## Wallet authentication (signed challenge)

The API uses a two-step signed-challenge flow so that tokens prove ed25519 key ownership. The old unauthenticated `POST /token` endpoint has been removed.

### Step 1 — Request a challenge

```
POST /api/lending/auth/challenge
{ "address": "G...", "network": "testnet" }
→ { "nonce": "...", "message": "stellarlend-auth:G...:testnet:...:...", "expiresAt": 1234567890000 }
```

### Step 2 — Sign the message

Sign the returned `message` string with the ed25519 key for `address` using your Stellar wallet or keypair. Challenges expire after **5 minutes** and are single-use.

### Step 3 — Exchange for a JWT

```
POST /api/lending/auth/token
{ "address": "G...", "network": "testnet", "nonce": "...", "signedChallenge": "<hex-sig>" }
→ { "token": "<JWT>" }
```

Use the token as `Authorization: Bearer <token>` on all subsequent requests. JWT claims include `sub`, `address`, `network`, and `auth_method: "signed_challenge"`.

### Error codes (HTTP 401)

| Code | Meaning |
|------|---------|
| `CHALLENGE_NOT_FOUND` | Nonce unknown or already consumed |
| `CHALLENGE_EXPIRED` | Challenge TTL (5 min) elapsed |
| `CHALLENGE_ADDRESS_MISMATCH` | Nonce was issued for a different address |
| `CHALLENGE_NETWORK_MISMATCH` | Nonce was issued for a different network — testnet signatures are rejected on mainnet |
| `CHALLENGE_INVALID_SIGNATURE` | ed25519 verification failed |

## Indexer write hook authentication

The API now protects internal indexer write hooks using HMAC-SHA256 and a shared secret. Every request to `/api/lending/hooks/*` must include the following headers:

- `X-Hook-Timestamp`: the request timestamp in milliseconds since epoch
- `X-Hook-Signature`: hex-encoded HMAC-SHA256 over the string `timestamp + '.' + requestBody`

The middleware rejects requests when:

- the hook secret is not configured
- either header is missing or malformed
- the timestamp is outside a 5-minute window
- the signature does not match the computed HMAC

### Secret rotation

1. Generate a new strong secret and set it as `STELLAR_API_HOOK_SECRET` in the API deployment.
2. Update the hook sender(s) to sign requests with the new secret.
3. Deploy the sender and API together or with an overlap window.
4. Validate that hook requests are accepted and monitor for authentication failures.
5. Remove the previous secret from all systems once the new secret is active.

## Production Build

```bash
npm run build
npm start
```

## Docker

Build the production image from the repository root:

```bash
docker build -t stellarlend-api api/
```

Run the container with the required production environment variables (`NODE_ENV=production` is set by default in the image, which requires a strong `JWT_SECRET` and a non-empty `CONTRACT_ID`):

```bash
docker run --rm \
  -p 3000:3000 \
  -e JWT_SECRET="<your_strong_jwt_secret>" \
  -e CONTRACT_ID="<your_deployed_contract_id>" \
  stellarlend-api
```

### Required & Common Environment Variables

| Variable | Required in Production | Default | Description |
| --- | --- | --- | --- |
| `JWT_SECRET` | Yes | — | Strong signing secret for JWT authentication (insecure defaults are rejected when `NODE_ENV=production`) |
| `CONTRACT_ID` | Yes | — | Deployed StellarLend Soroban contract ID |
| `PORT` | No | `3000` | HTTP server port (exposed by the container and used by `HEALTHCHECK`) |
| `STELLAR_NETWORK` | No | `testnet` | Stellar network (`testnet`, `public`, or `futurenet`) |
| `HORIZON_URL` | No | `https://horizon-testnet.stellar.org` | Stellar Horizon server URL |
| `SOROBAN_RPC_URL` | No | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint URL |
| `STELLAR_API_HOOK_SECRET` | No | — | Shared HMAC-SHA256 secret for `/api/lending/hooks/*` |
| `CORS_ALLOWED_ORIGINS` | No | `""` (deny all) | Comma-separated list of allowed browser origins |
| `TRUST_PROXY` | No | `false` | Trusted reverse-proxy hop count or boolean |

Verify the running container:

```bash
curl http://localhost:3000/api/health
```

The image runs as the non-root `node` user, includes a Docker `HEALTHCHECK` against `GET /api/health`, and excludes `.env*`, `coverage`, `node_modules`, `dist`, and test files via `.dockerignore`.

## Project Structure

```
api/src/
├── __tests__/      # Test files
├── config/         # Configuration
├── controllers/    # Request handlers
├── middleware/     # Validation, auth, errors
├── routes/         # API routes
├── services/       # Stellar integration
├── types/          # TypeScript types
└── utils/          # Logger, errors
```

## License

MIT
