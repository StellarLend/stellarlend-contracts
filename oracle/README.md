# StellarLend Oracle Service

Off-chain oracle integration service that fetches price data from multiple external sources and updates the smart contract on Soroban.

## Features

- **Multi-Source Price Fetching**: Aggregates prices from CoinGecko and Binance
- **Price Validation**: Validates prices for staleness, deviation, and bounds
- **Weighted Median**: Calculates weighted median from multiple sources for accuracy
- **MAD Outlier Rejection**: Filters rogue/broken feed prices before aggregation using Median Absolute Deviation
- **Efficient Caching**: In-memory caching with configurable TTL to reduce API calls

## Prerequisites

- Node.js >= 18.0.0
- npm

## Installation

```bash
cd oracle
npm install
```

## Configuration

Copy the example environment file and configure:

```bash
cp .env.example .env
```

### Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `STELLAR_NETWORK` | Network: `testnet` or `mainnet` | Yes |
| `STELLAR_RPC_URL` | Soroban RPC endpoint | Yes |
| `CONTRACT_ID` | StellarLend contract address | Yes |
| `ADMIN_SECRET_KEY` | Secret key for signing transactions | Yes |
| `ADMIN_API_PORT` | Optional port for the admin API | No |
| `ADMIN_HOST` | Host address for the admin API (default: `127.0.0.1`) | No |
| `ADMIN_HMAC_SECRET` | HMAC-SHA256 secret for the admin API; required and at least 32 characters when the API is enabled | No |
| `METRICS_ENABLED` | Serve Prometheus metrics at `GET /metrics` on the admin server (default: `true`) | No |
| `COINGECKO_API_KEY` | CoinGecko Pro API key | No |
| `CACHE_TTL_SECONDS` | Cache TTL in seconds (default: 30) | No |
| `UPDATE_INTERVAL_MS` | Price update interval (default: 60000) | No |
| `MAX_PRICE_DEVIATION_PERCENT` | Max price deviation % (default: 10) | No |
| `MAD_Z_SCORE_THRESHOLD` | MAD outlier filter z-score (default: 3.5, 0 = disabled) | No |
| `LOG_LEVEL` | Logging: debug, info, warn, error | No |

## Usage

### Development

```bash
npm run dev
```

### Production

```bash
npm run build
npm start
```

### Docker

The multi-stage `Dockerfile` compiles the service and ships only `dist/` and
production dependencies, running as the non-root `node` user. From the
repository root:

```bash
docker build -t stellarlend-oracle oracle/
docker run -d --name stellarlend-oracle --env-file oracle/.env stellarlend-oracle
docker logs -f stellarlend-oracle
docker stop stellarlend-oracle   # logs "Received SIGTERM, shutting down..."
```

No configuration or secrets are baked into the image, and `.dockerignore` keeps
`.env*` files out of the build context. Supply everything at run time:

| Variable | In the container |
|----------|------------------|
| `CONTRACT_ID` | Required |
| `ADMIN_SECRET_KEY` | Required; never pass it as a build argument |
| `STELLAR_NETWORK` | Set explicitly; falls back to `testnet` |
| `STELLAR_RPC_URL` | Set explicitly; falls back to the public testnet RPC |
| `ADMIN_API_PORT` | Optional; enables the admin API |
| `ADMIN_HMAC_SECRET` | Required when `ADMIN_API_PORT` is set |
| `ADMIN_HOST` | Set to `0.0.0.0` to reach the admin API through a published port (default: `127.0.0.1`) |

The other [environment variables](#environment-variables) are optional.
`docker --env-file` passes values literally: do not quote them, and delete unused
`ADMIN_API_PORT=` / `ADMIN_HMAC_SECRET=` lines and the placeholder
`ASSET_ADDRESSES` from a copied `.env.example`, because they fail validation.

The image declares no `EXPOSE`, since the admin API is disabled by default. When
you enable it, publish the port yourself, preferably on loopback only:

```bash
docker run -d --name stellarlend-oracle --env-file oracle/.env \
  -e ADMIN_API_PORT=8080 -e ADMIN_HOST=0.0.0.0 \
  -p 127.0.0.1:8080:8080 stellarlend-oracle
```

There is no `HEALTHCHECK` because `GET /health` is only served when the admin API is
enabled; without it, use the container's running state and logs for monitoring.

### Admin API

The oracle service exposes its admin API when `ADMIN_API_PORT` is configured. The server binds to `ADMIN_HOST`.

`GET /health` is unauthenticated and returns an empty `200` response when the last update cycle completed within twice `UPDATE_INTERVAL_MS`; otherwise it returns an empty `503`. It does not expose configuration or provider details.

`GET /status` returns the oracle status, including provider and update-cycle details, with secret fields redacted. It uses the same authentication headers as `POST /reload-config`, signing an empty request body.

Requests to `GET /status` and `POST /reload-config` must include two headers:

| Header | Description |
|--------|-------------|
| `x-timestamp` | Current time in milliseconds since Unix epoch (e.g. `Date.now()`). Requests outside ±5 minutes of server time are rejected with `401`. |
| `x-signature` | Lowercase hex HMAC-SHA256 of the string `${timestamp}.${rawBody}` using `ADMIN_HMAC_SECRET`. |

The signed message format is `${x-timestamp}.${rawBody}`, matching the pattern used in `api/src/middleware/auth.ts`. For `/status`, `rawBody` is empty. The server keeps a bounded in-memory set of recently seen signatures and rejects replays with `409`.

The payload may include `validatorConfig` updates and/or asset-specific `bounds` to tighten min/max price ranges.
Set `ADMIN_API_PORT` to a value from 1 through 65535 and set `ADMIN_HMAC_SECRET` to a local secret with at least 32 characters. If the port is not set, the admin API remains disabled; a secret by itself does not enable it.

Example request (Node.js):

```typescript
import crypto from 'node:crypto';
import { signRequest } from './src/services/admin-server.js';

const secret = process.env.ADMIN_HMAC_SECRET!;
const body = JSON.stringify({ bounds: { XLM: { minPrice: 0.1, maxPrice: 1000000 } } });
const timestamp = Date.now();
const signature = signRequest(secret, timestamp, body);

await fetch('http://localhost:ADMIN_API_PORT/reload-config', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-timestamp': String(timestamp),
    'x-signature': signature,
  },
  body,
});
```

Example payload:

```json
{
  "bounds": {
    "XLM": { "minPrice": 0.1, "maxPrice": 1000000 }
  }
}
```

For `POST /reload-config`, sign the timestamp followed by the exact UTF-8 request body. Generate the lowercase hexadecimal HMAC-SHA256 signature and send it with `x-timestamp`:

```bash
ADMIN_HMAC_SECRET='replace-with-a-local-secret-at-least-32-characters'
BODY='{"bounds":{"XLM":{"minPrice":0.1,"maxPrice":1000000}}}'
TIMESTAMP=$(date +%s%3N)
SIGNATURE=$(printf '%s' "${TIMESTAMP}.${BODY}" | openssl dgst -sha256 -hmac "$ADMIN_HMAC_SECRET" -hex | awk '{print $2}')

curl -X POST "http://127.0.0.1:${ADMIN_API_PORT:-8080}/reload-config" \
  -H 'Content-Type: application/json' \
  -H "x-timestamp: $TIMESTAMP" \
  -H "x-signature: $SIGNATURE" \
  --data "$BODY"
```

This endpoint is intended for emergency tightening of bounds without restarting the service.

### Metrics endpoint

When `ADMIN_API_PORT` is set, the admin server exposes Prometheus metrics at `GET /metrics`. Set `METRICS_ENABLED=false` to stop collecting them and return 404.

| Metric | Type | Labels |
|--------|------|--------|
| `oracle_provider_requests_total` | counter | `provider`, `outcome` (`success`, `error`, `skipped`) |
| `oracle_provider_latency_seconds` | histogram | `provider` |
| `oracle_price_rejected_total` | counter | `asset`, `reason` |
| `oracle_submissions_total` | counter | `asset`, `outcome` (`confirmed`, `unchanged`, `timeout`, `rejected`, `failed`) |
| `oracle_submission_latency_seconds` | histogram | none |
| `oracle_last_success_timestamp` | gauge (Unix seconds) | `asset` |

- Provider requests count every retry. `skipped` means the provider was in cooldown and was not called, so alert on `error` and `skipped` together.
- `reason` is one of `price_zero`, `price_stale`, `price_deviation_too_high`, `price_below_min`, `price_above_max`, `source_unavailable`, `mad_outlier`, or `other`. A price rejected for several reasons counts once under each.
- Submissions count the final outcome after retries, while submission latency covers each on-chain attempt. `unchanged` means the price matched the last confirmed one, so nothing was sent.
- `oracle_last_success_timestamp` moves only on `confirmed`, and is absent until an asset's first confirmed submission. It can therefore age while a price stays `unchanged`.
- Assets and providers outside the configuration are reported as `other`, which keeps label values bounded.

**Authentication:** `/metrics` is unauthenticated only when the admin server is bound to a loopback address, which is the default (`ADMIN_HOST=127.0.0.1`). Prometheus cannot sign requests, and loopback limits access to processes on the same host. On any other interface, including `0.0.0.0` in a container, requests need an `x-timestamp` header (Unix milliseconds, within 5 minutes) and an `x-signature` header with the hex HMAC-SHA256 of `${timestamp}.GET /metrics`, keyed with `ADMIN_HMAC_SECRET`. To scrape remotely, run a local agent beside the oracle or a proxy that signs requests. A reverse proxy in front of a loopback-bound server must add its own access control.

### Testing

```bash
npm test                 # Run all tests
npm run test:coverage    # With coverage report
npm run test:watch       # Watch mode
```

## Live Smoke Check

The live smoke check makes real network calls to CoinGecko and Binance, so it
is not part of the test suite. It lives in `scripts/live-smoke.ts`, is excluded
from Vitest and the production TypeScript build, and refuses to run unless you
explicitly opt in:

```bash
ORACLE_LIVE_SMOKE=1 npm run live-smoke
ORACLE_LIVE_SMOKE=1 npm run live-smoke -- --assets XLM,BTC
```

Without `ORACLE_LIVE_SMOKE=1` it exits non-zero without making network calls.
With the opt-in it fetches each asset from CoinGecko and Binance, aggregates the
prices, prints a per-asset table, and exits non-zero if any provider or the
aggregation fails. `--assets` accepts a comma-separated list (default:
`XLM,BTC,ETH`).

## Supported Assets

| Asset | CoinGecko | Binance |
|-------|-----------|---------|
| XLM   | Yes       | Yes     |
| USDC  | Yes       | Yes     |
| BTC   | Yes       | Yes     |
| ETH   | Yes       | Yes     |
| SOL   | Yes       | Yes     |

## MAD Outlier Rejection

Before the weighted-median is computed, `filterOutliersByMAD` removes prices from
broken or malicious feeds using the **Median Absolute Deviation** method.

### Algorithm

For a set of scaled bigint prices `p₁ … pₙ`:

1. Compute the sample median `M`.
2. Compute `MAD = median(|pᵢ − M|)`.
3. Compute the modified z-score for each price:
   ```
   zᵢ = |pᵢ − M| / (1.4826 × MAD)
   ```
   The constant `1.4826` makes MAD a consistent estimator of σ under Gaussian noise.
4. Reject any price where `zᵢ > zMax`.

If filtering would leave fewer sources than `minSources`, the full unfiltered list is used as a safe fallback so the oracle never silently stalls.

### When filtering is skipped

- **≤ 2 prices** — not enough data to distinguish signal from noise; all prices are kept.
- **MAD = 0** — all prices are identical; nothing to reject.
- **zMax ≤ 0** — filtering is explicitly disabled.

### Configuration

| Parameter | Env var | Default | Effect |
|-----------|---------|---------|--------|
| `madZScoreThreshold` | `MAD_Z_SCORE_THRESHOLD` | `3.5` | Prices with modified z-score above this are rejected. Lower = stricter. |

A threshold of **3.5** is the value recommended by Iglewicz & Hoaglin (1993) for detecting outliers in small samples. For tighter protection lower it to `2.5`; set to `0` to disable entirely.

### Example

With prices `[100, 101, 102, 5000]` and `zMax = 3.5`:

- Median = 101.5, MAD = 1, modified z-score of 5000 ≈ 3290 → **rejected**.
- Output: `[100, 101, 102]`

## Price Sources

### CoinGecko (Primary)
- Popular crypto price API
- Priority: 1, Weight: 60%

### Binance (Secondary)
- Public market data API
- Priority: 2, Weight: 40%
- Exposes 24-hour quote volume (`quoteVolume` from `/api/v3/ticker/24hr`), which is used as the
  aggregation weight when available (see **Volume-Weighted Median** below).

## Volume-Weighted Median

The aggregator uses a weighted-median algorithm to combine prices from multiple sources.
The weight assigned to each price point follows this priority:

| Priority | Condition | Weight used |
|----------|-----------|-------------|
| 1 | `volume24h` is present and `> 0` | `Number(volume24h)` – 24 h quote volume in USD |
| 2 | `volume24h` is absent or zero | Static `provider.weight` from `ProviderConfig` |

**Why volume?**  
Liquid pairs (high volume) are harder to manipulate and track true market prices more
accurately. By weighting prices by 24 h volume, thin or illiquid pairs automatically
contribute less to the aggregated price during volatility, without any manual tuning.

**Mixing sources:**  
When some providers supply volume and others do not, both weight types can coexist in
the same aggregation round. Volume weights are typically many orders of magnitude larger
than static weights (e.g. `2_000_000` vs `0.4`), so any provider that supplies a
meaningful volume will effectively dominate the median. Providers without volume data
retain their relative influence through their static `weight` setting.

## Programmatic Usage

```typescript
import { OracleService, loadConfig } from 'stellarlend-oracle';

const config = loadConfig();
const service = new OracleService(config);

// Start automatic updates
await service.start(['XLM', 'USDC', 'BTC']);

// Or fetch manually
const price = await service.fetchPrice('XLM');

// Stop service
service.stop();
```

## Project Structure

```
oracle/
├── src/
│   ├── index.ts              # Main entry point
│   ├── config.ts             # Configuration
│   ├── providers/            # Price providers
│   │   ├── coingecko.ts      # CoinGecko API
│   │   └── binance.ts        # Binance API
│   ├── services/             # Core services
│   │   ├── price-validator.ts
│   │   ├── price-aggregator.ts
│   │   ├── cache.ts
│   │   └── contract-updater.ts
│   ├── types/                # TypeScript types
│   └── utils/                # Utilities
├── scripts/                  # Opt-in live smoke check (not tests/build)
├── tests/                    # Test suites (no real network calls)
└── package.json
```

## Logging Policy

To prevent operational metadata leakage in shared log aggregators, the oracle service never emits the raw admin public key to any log sink.

### Admin key redaction

- **One-time startup line**: On initialization, `ContractUpdater` logs `adminKeyPrefix` — a short SHA-256 prefix of the admin public key in the form `sha256:<first-8-hex-chars>` (e.g. `sha256:a1b2c3d4`). This is enough for an operator to confirm which key is active without exposing the full key.
- **Retry and error paths**: No logger call in the retry loop or error handler references the raw public key. Only the asset name, attempt number, and error message are included.
- **Helper function**: `hashPublicKey(pubkey: string): string` in `src/utils/logger.ts` is the single, tested point of contact for producing safe key identifiers. Use it for any future log site that needs to reference a Stellar public key.

### Rationale

A full Stellar G-address appearing in every retry log allows anyone with read access to a shared log aggregator to trivially correlate oracle failure windows with the deployer identity. The SHA-256 prefix retains enough entropy for operator correlation while making such correlation impossible without the original key.

## Cheers!

## Network Resiliency & Backoff Strategy

To mitigate thundering-herd issues during transient Soroban RPC node congestion, the oracle instance employs an **Linear/Exponential Backoff with Full Jitter** strategy on transaction retries.

Instead of a fixed interval, the wait time before any retry sequence is evaluated dynamically using the following equation:

$$delay = \text{jitter}(\min(\text{backoffCapMs}, \text{backoffBaseMs} \times 2^{\text{attempt}}))$$

### Config Knobs
These default settings can be overridden in your workspace environment configuration layout:
* `backoffBaseMs`: The initial delay seed multiplier (Default: `1000ms`).
* `backoffCapMs`: The maximum delay timeout ceiling across all cumulative attempts (Default: `10000ms`).

## Rate-Limit (429) Handling & Cooldown Semantics

To prevent spamming external endpoints when rate limited, the oracle service implements robust **Retry-After** header parsing and active provider cooldowns.

### Algorithm & Behavior

When a price provider returns an HTTP `429 Too Many Requests` status:
1. **Header Inspection**: The provider inspects the `Retry-After` header returned by the server.
2. **Retry-After Parsing**:
   - **Numeric duration (seconds)**: parsed as a non-negative integer and converted to milliseconds (e.g. `Retry-After: 30` -> 30,000ms cooldown).
   - **HTTP-Date (GMT Date-String)**: parsed into a timestamp using standard date parsing (e.g. `Retry-After: Fri, 31 Dec 1999 23:59:59 GMT`), setting the cooldown to expire at that specific time.
   - **Missing/Invalid Header**: Falls back to a standard **60-second** (60,000ms) cooldown to protect the API endpoint from immediate retries.
3. **Suspension State**: The provider's internal state sets `cooldownUntil` to the calculated timestamp, rendering `isCooledDown` true.
4. **Fetch Skipping**: While a cooldown is active, any direct calls to `fetchPrice` or `fetchPrices` on the provider are skipped and reject immediately without firing any HTTP requests.
5. **Aggregator Fallback**: The `PriceAggregator` surfaces this cooldown, automatically skipping any cooled-down provider and immediately falling back to alternative healthy providers (e.g., Binance) to carry the price aggregation load seamlessly.

