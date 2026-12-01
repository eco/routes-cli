/**
 * Fires a quote for every route in yellow's live LayerZero (layerzerolabs) pricing
 * snapshot through the real production quotes-service abstraction
 * (https://quotes.eco.com/api/v3/quotes/exactIn/swap), rate-limited to 2 req/sec,
 * and persists every request/response to disk (crash-safe, append-as-you-go).
 *
 * Read-only: quote requests only, no funds moved, no publishing.
 *
 * Usage: node scripts/layerzero-full-route-matrix.js
 * Env (reads from routes-cli-matrix/.env): YELLOW_SOLVER_DB_URI, SVM_RPC_URL,
 * ALCHEMY_API_KEY (optional, improves Ethereum/Polygon RPC reliability).
 */
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { MongoClient } = require('mongodb');
const { createPublicClient, http, getAddress } = require('viem');
const { mainnet, base, arbitrum, polygon, hyperEvm } = require('viem/chains');
const { Connection, PublicKey } = require('@solana/web3.js');

const QUOTES_URL = 'https://quotes.eco.com/api/v3/quotes/exactIn/swap';
const DAPP_ID = 'layerzerolabs';
const RATE_LIMIT_MS = 500; // 2 req/sec, prod rate limit
const TEST_AMOUNT_USD = 10;

const EVM_QUOTE_ACTOR = '0x62b2Ac83E0C8666d9bE4e75B99C0E96c822d23E1';
const SVM_QUOTE_ACTOR = '3vvcFp6rUuTrrYK7SSqQKeYYiwvZXWmMnmgLfXDKgAu6';
const SOLANA_CHAIN_ID = 1399811149;
const NATIVE_EVM = '0x0000000000000000000000000000000000000000';

const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const OUT_DIR = path.join(__dirname, 'results', `layerzero-full-matrix-${RUN_ID}`);
fs.mkdirSync(OUT_DIR, { recursive: true });
const JSONL_PATH = path.join(OUT_DIR, 'results.jsonl');
const SUMMARY_PATH = path.join(OUT_DIR, 'summary.json');
const CSV_PATH = path.join(OUT_DIR, 'summary.csv');

function evmClientFor(chainId) {
  const chainMap = {
    1: { chain: mainnet, rpc: process.env.ALCHEMY_API_KEY ? `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : mainnet.rpcUrls.default.http[0] },
    8453: { chain: base, rpc: 'https://mainnet.base.org' },
    42161: { chain: arbitrum, rpc: arbitrum.rpcUrls.default.http[0] },
    137: { chain: polygon, rpc: process.env.ALCHEMY_API_KEY ? `https://polygon-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : polygon.rpcUrls.default.http[0] },
    999: { chain: hyperEvm, rpc: hyperEvm.rpcUrls.default.http[0] },
  };
  const entry = chainMap[chainId];
  if (!entry) throw new Error(`No RPC configured for EVM chain ${chainId}`);
  return createPublicClient({ chain: entry.chain, transport: http(entry.rpc) });
}

const solanaConnection = new Connection(process.env.SVM_RPC_URL || 'https://api.mainnet-beta.solana.com', 'confirmed');

const decimalsCache = new Map();

async function getDecimals(chainId, token) {
  const key = `${chainId}:${token.toLowerCase()}`;
  if (decimalsCache.has(key)) return decimalsCache.get(key);

  let decimals;
  if (chainId === SOLANA_CHAIN_ID) {
    const info = await solanaConnection.getParsedAccountInfo(new PublicKey(token));
    decimals = info.value?.data?.parsed?.info?.decimals;
    if (decimals === undefined) throw new Error(`Could not resolve SPL decimals for ${token}`);
  } else if (token.toLowerCase() === NATIVE_EVM) {
    decimals = 18;
  } else {
    const client = evmClientFor(chainId);
    decimals = await client.readContract({
      address: getAddress(token),
      abi: [{ name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }],
      functionName: 'decimals',
    });
  }
  decimalsCache.set(key, decimals);
  return decimals;
}

function toAmount(humanAmount, decimals) {
  // TEST_AMOUNT_USD is always a small integer; safe to scale as a bigint string.
  return (BigInt(humanAmount) * 10n ** BigInt(decimals)).toString();
}

function actorFor(chainId) {
  return chainId === SOLANA_CHAIN_ID ? SVM_QUOTE_ACTOR : EVM_QUOTE_ACTOR;
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const mongoUri = process.env.YELLOW_SOLVER_DB_URI;
  if (!mongoUri) throw new Error('YELLOW_SOLVER_DB_URI is required');
  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db(process.env.SOLVER_DB_NAME || 'ecosolver');
  const doc = await db.collection('pricing_engine_snapshot').findOne({ _id: 'current' });
  await client.close();

  const routes = doc?.message?.layerzerolabs?.routes;
  if (!routes?.length) throw new Error('No layerzerolabs routes found in snapshot');

  console.log(`Loaded ${routes.length} LayerZero routes. Output: ${OUT_DIR}`);

  const results = [];
  let ok = 0;
  let failed = 0;

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    const tag = `[${i + 1}/${routes.length}]`;
    // The pricing-engine snapshot stores a human-readable placeholder
    // ("native (no contract)") instead of a real address for some
    // native-destination routes. Substitute the real EVM native-token
    // sentinel so these fire a valid request instead of guaranteed-invalid
    // garbage; the DB-stored value is still recorded in the result for
    // traceability.
    const sourceToken = route.sourceToken === 'native (no contract)' ? NATIVE_EVM : route.sourceToken;
    const destinationToken =
      route.destinationToken === 'native (no contract)' ? NATIVE_EVM : route.destinationToken;
    const record = {
      index: i,
      sourceChainId: route.sourceChainId,
      sourceToken: route.sourceToken,
      destinationChainId: route.destinationChainId,
      destinationToken: route.destinationToken,
      seededFee: route.fee?.tokens,
      enabled: route.enabled,
    };

    try {
      const decimals = await getDecimals(route.sourceChainId, sourceToken);
      const amount = toAmount(TEST_AMOUNT_USD, decimals);
      const funder = actorFor(route.sourceChainId);
      const recipient = actorFor(route.destinationChainId);

      const body = {
        dAppID: DAPP_ID,
        quoteRequest: {
          sourceChainID: route.sourceChainId,
          sourceToken,
          destinationChainID: route.destinationChainId,
          destinationToken,
          sourceAmount: amount,
          funder,
          refundRecipient: funder,
          recipient,
          slippageBps: 50,
        },
        slippageBps: 50,
      };

      const start = Date.now();
      const res = await fetch(QUOTES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const latencyMs = Date.now() - start;
      const json = await res.json();

      if (!res.ok) {
        record.success = false;
        record.httpStatus = res.status;
        record.error = json;
        failed++;
        console.log(`${tag} FAIL ${route.sourceChainId}->${route.destinationChainId} ${res.status} ${JSON.stringify(json).slice(0, 150)}`);
      } else {
        const q = json?.data?.[0]?.quoteData?.quoteResponse;
        const fee = q?.fees?.[0];
        record.success = true;
        record.httpStatus = res.status;
        record.latencyMs = latencyMs;
        record.testAmountUsd = TEST_AMOUNT_USD;
        record.sourceDecimals = decimals;
        record.sourceAmountRaw = amount;
        record.destinationAmountRaw = q?.destinationAmount;
        record.feeAmountRaw = fee?.amount;
        record.feeTokenSymbol = fee?.token?.symbol;
        record.feeTokenDecimals = fee?.token?.decimals;
        record.solverID = json?.data?.[0]?.solverID;
        ok++;
        console.log(`${tag} OK ${route.sourceChainId}->${route.destinationChainId} fee=${fee?.amount} ${fee?.token?.symbol} (${latencyMs}ms)`);
      }
    } catch (error) {
      record.success = false;
      record.error = error instanceof Error ? error.message : String(error);
      failed++;
      console.log(`${tag} ERROR ${route.sourceChainId}->${route.destinationChainId} ${record.error}`);
    }

    record.timestamp = new Date().toISOString();
    results.push(record);
    fs.appendFileSync(JSONL_PATH, JSON.stringify(record) + '\n');

    if (i < routes.length - 1) await sleep(RATE_LIMIT_MS);
  }

  fs.writeFileSync(SUMMARY_PATH, JSON.stringify({ total: routes.length, ok, failed, results }, null, 2));

  const csvHeader = 'index,sourceChainId,sourceToken,destinationChainId,destinationToken,seededFlatFee,seededScalarBps,success,testAmountUsd,feeAmountRaw,feeTokenSymbol,feeTokenDecimals,destinationAmountRaw,latencyMs,httpStatus,error\n';
  const csvRows = results.map(r => [
    r.index, r.sourceChainId, r.sourceToken, r.destinationChainId, r.destinationToken,
    r.seededFee?.flatFee ?? '', r.seededFee?.scalarBps ?? '',
    r.success, r.testAmountUsd ?? '', r.feeAmountRaw ?? '', r.feeTokenSymbol ?? '',
    r.feeTokenDecimals ?? '', r.destinationAmountRaw ?? '', r.latencyMs ?? '', r.httpStatus ?? '',
    r.error ? JSON.stringify(r.error).replace(/"/g, "'").replace(/,/g, ';') : '',
  ].join(',')).join('\n');
  fs.writeFileSync(CSV_PATH, csvHeader + csvRows + '\n');

  console.log(`\nDone. ok=${ok} failed=${failed} total=${routes.length}`);
  console.log(`JSONL: ${JSONL_PATH}`);
  console.log(`Summary JSON: ${SUMMARY_PATH}`);
  console.log(`Summary CSV: ${CSV_PATH}`);
}

main().catch(error => {
  console.error('FATAL', error);
  process.exit(1);
});
