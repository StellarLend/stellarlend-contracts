/**
 * Live smoke check (explicit opt-in only).
 *
 * This is intentionally not a test: it makes real network calls to the
 * CoinGecko and Binance APIs, so it lives under scripts/ and is excluded
 * from the Vitest suite and the production TypeScript build.
 *
 * Usage:
 *   ORACLE_LIVE_SMOKE=1 npm run live-smoke
 *   ORACLE_LIVE_SMOKE=1 npm run live-smoke -- --assets XLM,BTC
 */

const DEFAULT_ASSETS = ["XLM", "BTC", "ETH"];

function parseAssets(argv: string[]): string[] {
  let assets = DEFAULT_ASSETS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let value: string | undefined;

    if (arg === "--assets") {
      value = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--assets=")) {
      value = arg.slice("--assets=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: ORACLE_LIVE_SMOKE=1 npm run live-smoke [-- --assets XLM,BTC]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }

    if (!value) {
      throw new Error(
        "--assets requires a comma-separated list, e.g. --assets XLM,BTC",
      );
    }

    assets = [
      ...new Set(
        value
          .split(",")
          .map((asset) => asset.trim().toUpperCase())
          .filter(Boolean),
      ),
    ];
    if (assets.length === 0) {
      throw new Error(
        "--assets requires at least one asset, e.g. --assets XLM,BTC",
      );
    }
  }

  return assets;
}

function formatUsd(price: number): string {
  return `$${price.toLocaleString(undefined, {
    minimumFractionDigits: price < 1 ? 4 : 2,
    maximumFractionDigits: price < 1 ? 6 : 2,
  })}`;
}

async function main(): Promise<void> {
  if (process.env.ORACLE_LIVE_SMOKE !== "1") {
    console.error(
      "Refusing to run live smoke check: set ORACLE_LIVE_SMOKE=1 to opt in to real network calls.",
    );
    console.error(
      "Example: ORACLE_LIVE_SMOKE=1 npm run live-smoke -- --assets XLM,BTC",
    );
    process.exitCode = 1;
    return;
  }

  const assets = parseAssets(process.argv.slice(2));

  const dotenv = (await import("dotenv")).default;
  dotenv.config();

  const { createCoinGeckoProvider } =
    await import("../src/providers/coingecko.js");
  const { createBinanceProvider } = await import("../src/providers/binance.js");
  const { createValidator } =
    await import("../src/services/price-validator.js");
  const { createPriceCache } = await import("../src/services/cache.js");
  const { createAggregator } =
    await import("../src/services/price-aggregator.js");

  const providers = [
    createCoinGeckoProvider(process.env.COINGECKO_API_KEY),
    createBinanceProvider(),
  ];

  console.log("\nStellarLend Oracle - Live Smoke Check\n");

  let failed = false;
  const rows: Array<Record<string, string>> = [];
  const providerPrices = new Map<string, Map<string, string>>();

  for (const provider of providers) {
    const prices = new Map<string, string>();
    providerPrices.set(provider.name, prices);

    for (const asset of assets) {
      try {
        const result = await provider.fetchPrice(asset);
        prices.set(asset, formatUsd(result.price));
      } catch (err) {
        failed = true;
        prices.set(asset, "ERROR");
        console.error(
          `${provider.name} failed for ${asset}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  const aggregator = createAggregator(
    providers,
    createValidator(),
    createPriceCache(60),
    {
      minSources: 1,
    },
  );

  let aggregated = new Map();
  try {
    aggregated = await aggregator.getPrices(assets);
  } catch (err) {
    failed = true;
    console.error(
      `Aggregation failed: ${err instanceof Error ? err.message : err}`,
    );
  }

  for (const asset of assets) {
    const data = aggregated.get(asset);
    if (!data) {
      failed = true;
    }

    rows.push({
      Asset: asset,
      CoinGecko: providerPrices.get("coingecko")?.get(asset) ?? "ERROR",
      Binance: providerPrices.get("binance")?.get(asset) ?? "ERROR",
      Aggregated: data ? formatUsd(Number(data.price) / 1_000_000) : "ERROR",
      Confidence: data ? `${data.confidence.toFixed(0)}%` : "-",
      Sources: data ? String(data.sources.length) : "-",
    });
  }

  console.table(rows);

  if (failed) {
    console.error(
      "Live smoke check failed: at least one provider or aggregation failed.",
    );
    process.exitCode = 1;
    return;
  }

  console.log("Live smoke check passed.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
