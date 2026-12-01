/**
 * PAR-783: quote the Solana-source chainer routes that failed for LayerZero (child
 * route over the old 2,048-byte Solana chainer template limit) against a solver
 * running the v3.1.0 chainer, at a USD notional large enough to force multi-pool
 * LiFi routes.
 *
 * Quote-only: no keys, no funds, nothing published.
 *
 * Usage:
 *   EE_SOLVER_URL=https://eco-solver-pr-<N>.eph.ecoinc.xyz node scripts/par783-ee-chainer-quotes.cjs
 * Env:
 *   EE_SOLVER_URL  solver base URL (required)
 *   DAPP_ID        partner identity (default layerzerolabs)
 *   USD_SIZES      comma list of USD notionals (default 1000)
 *   REPEATS        quotes per route and size (default 3)
 *   SOL_USD        SOL price override (default: Jupiter price API)
 *   USD_BY_CHAIN   JSON {destinationChainId: usd} overriding USD_SIZES per destination,
 *                  e.g. to stay within an EE executor's balance: '{"8453":5,"42161":8}'
 *   PAUSE_MS       pause between quotes (default 500; use ~8000 against an EE on the public Jupiter API)
 */
const fs = require('node:fs');
const path = require('node:path');

const EE_SOLVER_URL = process.env.EE_SOLVER_URL;
if (!EE_SOLVER_URL) throw new Error('EE_SOLVER_URL is required');
const DAPP_ID = process.env.DAPP_ID || 'layerzerolabs';
const USD_SIZES = (process.env.USD_SIZES || '1000').split(',').map(Number);
const REPEATS = Number(process.env.REPEATS || 3);
const PAUSE_MS = Number(process.env.PAUSE_MS || 500);
const USD_BY_CHAIN = JSON.parse(process.env.USD_BY_CHAIN || '{}');

const SOLANA = '1399811149';
const SOL_NATIVE = '11111111111111111111111111111111';
const SOL_WSOL_MINT = 'So11111111111111111111111111111111111111112';
const SOL_USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const EVM_NATIVE = '0x0000000000000000000000000000000000000000';
const SVM_QUOTE_ACTOR = '3vvcFp6rUuTrrYK7SSqQKeYYiwvZXWmMnmgLfXDKgAu6';
const EVM_QUOTE_ACTOR = '0x62b2Ac83E0C8666d9bE4e75B99C0E96c822d23E1';

const SOURCES = [
  { label: 'SOL', token: SOL_NATIVE, decimals: 9, priced: true },
  { label: 'USDT', token: SOL_USDT, decimals: 6, priced: false },
];

// PAR-783's failing destinations (LayerZero staging, 2026-10-27).
const DESTINATIONS = [
  { label: 'Base ETH', chainId: '8453', token: EVM_NATIVE },
  { label: 'Base WETH', chainId: '8453', token: '0x4200000000000000000000000000000000000006' },
  { label: 'Arbitrum ETH', chainId: '42161', token: EVM_NATIVE },
  { label: 'Arbitrum WETH', chainId: '42161', token: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' },
  { label: 'Ethereum ETH', chainId: '1', token: EVM_NATIVE },
  { label: 'Ethereum WETH', chainId: '1', token: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
  { label: 'Polygon WETH', chainId: '137', token: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619' },
  { label: 'HyperEVM HYPE', chainId: '999', token: EVM_NATIVE },
];

async function solUsd() {
  if (process.env.SOL_USD) return Number(process.env.SOL_USD);
  const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL_WSOL_MINT}`);
  if (!res.ok) throw new Error(`Jupiter price API ${res.status}; set SOL_USD`);
  const price = Number((await res.json())[SOL_WSOL_MINT]?.usdPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('No SOL price; set SOL_USD');
  return price;
}

function toUnits(amount, decimals) {
  const [whole, frac = ''] = amount.toFixed(decimals).split('.');
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')).toString();
}

async function quote(source, destination, sourceAmount, tag) {
  const started = Date.now();
  const quoteID = `par783-${tag}-${started}`;
  const res = await fetch(`${EE_SOLVER_URL}/api/v2/quote/reverse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dAppID: DAPP_ID,
      quoteID,
      intentExecutionTypes: ['SELF_PUBLISH'],
      quoteRequest: {
        sourceChainID: SOLANA,
        destinationChainID: destination.chainId,
        sourceToken: source.token,
        destinationToken: destination.token,
        sourceAmount,
        funder: SVM_QUOTE_ACTOR,
        refundRecipient: SVM_QUOTE_ACTOR,
        recipient: EVM_QUOTE_ACTOR,
      },
    }),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { quoteID, status: res.status, ms: Date.now() - started, body };
}

function summarize(body) {
  const entry = body?.data?.quoteResponses?.[0] ?? body?.data?.quoteResponse ?? body?.quoteResponses?.[0];
  if (!entry) return { error: body?.message ?? body?.error ?? body?.raw ?? JSON.stringify(body).slice(0, 200) };
  return {
    destinationAmount: entry.destinationAmount,
    fee: entry.fees?.[0]?.description ?? entry.feeDescription,
    estimatedFulfillTimeSec: entry.estimatedFulfillTimeSec,
  };
}

/** Which gate refused a quote: the PAR-783 template budget, executor funds, or something else. */
function classify(row) {
  if (row.status === 200) return 'quoted';
  const text = String(row.error ?? '');
  if (/chainerTemplateUnavailable|RouteTooLong|RenderedBytesExceeded|template renders|intent-chainer template/i.test(text)) return 'TEMPLATE_REFUSED';
  if (/ExecutorBalanceValidation|Insufficient balance/i.test(text)) return 'executor-balance';
  return 'other';
}

/**
 * Reads the solver's own logs (KUBE_CONTEXT + KUBE_NAMESPACE) and joins, per quote, the
 * chainer transport line (template bytes, staged/direct) through the shared trace_id.
 */
function chainerFacts(sinceSeconds) {
  const ctx = process.env.KUBE_CONTEXT;
  const ns = process.env.KUBE_NAMESPACE;
  if (!ctx || !ns) return new Map();
  const { execFileSync } = require('node:child_process');
  const out = execFileSync('kubectl', ['--context', ctx, '-n', ns, 'logs', 'deploy/eco-solver', `--since=${sinceSeconds}s`], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
  const transportByTrace = new Map();
  const traceByQuote = new Map();
  for (const line of out.split('\n')) {
    if (!line.startsWith('{')) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.msg === 'SVM chainer order uses the staged transport') {
      transportByTrace.set(d.trace_id, { templateBytes: d.templateBytes, transport: 'staged', prepareTxs: d.prepareTransactionCount });
    } else if (d.msg === 'Built SVM intent-chainer quote' && !transportByTrace.has(d.trace_id)) {
      transportByTrace.set(d.trace_id, { transport: 'built' });
    }
    if (d.quoteID && d.trace_id) traceByQuote.set(d.quoteID, d.trace_id);
  }
  const byQuote = new Map();
  for (const [quoteID, trace] of traceByQuote) {
    if (transportByTrace.has(trace)) byQuote.set(quoteID, transportByTrace.get(trace));
  }
  return byQuote;
}

async function main() {
  const price = await solUsd();
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(__dirname, 'results', `par783-ee-chainer-${runId}`);
  fs.mkdirSync(outDir, { recursive: true });
  const jsonl = path.join(outDir, 'results.jsonl');
  console.log(`EE ${EE_SOLVER_URL} dAppID=${DAPP_ID} SOL=$${price.toFixed(2)} sizes=${USD_SIZES} repeats=${REPEATS}`);

  const runStarted = Date.now();
  const rows = [];
  for (const sizeUsd of USD_SIZES) {
    for (const source of SOURCES) {
      for (const destination of DESTINATIONS) {
        // USD_BY_CHAIN caps a destination at what the executor can fill there.
        const usd = USD_BY_CHAIN[destination.chainId] ?? sizeUsd;
        const amount = source.priced ? usd / price : usd;
        const sourceAmount = toUnits(amount, source.decimals);
        const route = `${source.label} -> ${destination.label}`;
        for (let attempt = 1; attempt <= REPEATS; attempt++) {
          const tag = `${source.label}-${destination.chainId}-${usd}-${attempt}`.toLowerCase();
          let result;
          try {
            result = await quote(source, destination, sourceAmount, tag);
          } catch (error) {
            result = { status: 0, ms: 0, body: { error: String(error) } };
          }
          const row = { route, usd, attempt, quoteID: result.quoteID, sourceAmount, status: result.status, ms: result.ms, ...summarize(result.body) };
          row.outcome = classify(row);
          rows.push(row);
          fs.appendFileSync(jsonl, JSON.stringify({ ...row, body: result.body }) + '\n');
          console.log(`${row.outcome.padEnd(16)} ${route} $${usd} #${attempt} ${result.status} ${result.ms}ms ${row.fee ?? String(row.error ?? '').slice(0, 140)}`);
          await new Promise((r) => setTimeout(r, PAUSE_MS));
        }
      }
    }
  }

  const facts = chainerFacts(Math.ceil((Date.now() - runStarted) / 1000) + 60);
  for (const row of rows) Object.assign(row, facts.get(row.quoteID) ?? {});
  fs.writeFileSync(path.join(outDir, 'rows.json'), JSON.stringify(rows, null, 2));

  const byRoute = {};
  for (const row of rows) {
    const key = `${row.route} $${row.usd}`;
    byRoute[key] ??= { outcomes: {}, templateBytes: [], transport: new Set() };
    byRoute[key].outcomes[row.outcome] = (byRoute[key].outcomes[row.outcome] ?? 0) + 1;
    if (row.templateBytes) byRoute[key].templateBytes.push(row.templateBytes);
    if (row.transport) byRoute[key].transport.add(row.transport);
  }
  const summary = Object.entries(byRoute).map(([route, s]) => ({
    route,
    outcomes: Object.entries(s.outcomes).map(([k, v]) => `${k}:${v}`).join(' '),
    transport: [...s.transport].join('/') || '-',
    templateBytes: s.templateBytes.length ? `${Math.min(...s.templateBytes)}-${Math.max(...s.templateBytes)}` : '-',
  }));
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.table(summary);
  const refused = rows.filter((r) => r.outcome === 'TEMPLATE_REFUSED').length;
  const built = rows.filter((r) => r.transport).length;
  console.log(`${rows.length} quotes: ${refused} refused on the template budget, ${built} built a chainer template, ${rows.filter((r) => r.status === 200).length} returned 200. Results: ${outDir}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
