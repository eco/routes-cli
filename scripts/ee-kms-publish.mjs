#!/usr/bin/env node
/**
 * ee-kms-publish.mjs — two-phase intent publisher for PER-333 KMS revocation
 * testing against an EE solver (ported from src/blockchain/evm/evm.publisher.ts
 * + src/matrix/matrix.service.ts).
 *
 * Two phases so a KMS trip can land BETWEEN quote and publish:
 *   node scripts/ee-kms-publish.mjs quote   [--amount 0.1] [--src 8453] [--dst 10] [--deadline-sec N]
 *   node scripts/ee-kms-publish.mjs publish [--file scripts/ee-kms-intent.json]
 *   node scripts/ee-kms-publish.mjs status  [--file ...]   # IntentFulfilled on destination portal
 *
 * The quote comes from the EE solver, so route.salt carries the solver-targeted
 * magic prefix (ec00…) — the prod solver skips it (PAR-205 poaching fix).
 * Key material: EVM_PRIVATE_KEY from this repo's .env, never printed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  http,
  maxUint256,
  parseEventLogs,
  parseUnits,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import * as chains from 'viem/chains';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const DEFAULT_STATE_FILE = join(__dirname, 'ee-kms-intent.json');

const SOLVER = process.env.EE_SOLVER_URL ?? 'https://eco-solver-pr-287.eph.ecoinc.xyz';
const TOKENS = {
  8453: { USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 } },
  10: { USDC: { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 } },
  // Solana mainnet. Only valid as a DESTINATION here — publishing happens on the
  // EVM source chain, so the reward/publish path stays EVM while the route
  // delivers on Solana (exercises the svm:basic signing capability).
  1399811149: { USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 } },
};
/** Solana recipient for SVM-destination routes (the EE's SVM signer). */
const SVM_RECIPIENT = '2SzFtTTGjtVWkAnqjdRXGCLyBohNz6fnwsT7NBtAPB6c';

const PORTAL_ABI = [
  {
    inputs: [
      { internalType: 'uint64', name: 'destination', type: 'uint64' },
      { internalType: 'bytes', name: 'route', type: 'bytes' },
      {
        components: [
          { internalType: 'uint64', name: 'deadline', type: 'uint64' },
          { internalType: 'address', name: 'creator', type: 'address' },
          { internalType: 'address', name: 'prover', type: 'address' },
          { internalType: 'uint256', name: 'nativeAmount', type: 'uint256' },
          {
            components: [
              { internalType: 'address', name: 'token', type: 'address' },
              { internalType: 'uint256', name: 'amount', type: 'uint256' },
            ],
            internalType: 'struct TokenAmount[]',
            name: 'tokens',
            type: 'tuple[]',
          },
        ],
        internalType: 'struct Reward',
        name: 'reward',
        type: 'tuple',
      },
      { internalType: 'bool', name: 'allowPartial', type: 'bool' },
    ],
    name: 'publishAndFund',
    outputs: [
      { internalType: 'bytes32', name: 'intentHash', type: 'bytes32' },
      { internalType: 'address', name: 'vault', type: 'address' },
    ],
    stateMutability: 'payable',
    type: 'function',
  },
  {
    anonymous: false,
    inputs: [
      { indexed: true, internalType: 'bytes32', name: 'intentHash', type: 'bytes32' },
      { indexed: false, internalType: 'uint64', name: 'destination', type: 'uint64' },
      { indexed: false, internalType: 'bytes', name: 'route', type: 'bytes' },
      { indexed: true, internalType: 'address', name: 'creator', type: 'address' },
      { indexed: true, internalType: 'address', name: 'prover', type: 'address' },
      { indexed: false, internalType: 'uint64', name: 'rewardDeadline', type: 'uint64' },
      { indexed: false, internalType: 'uint256', name: 'rewardNativeAmount', type: 'uint256' },
      {
        components: [
          { internalType: 'address', name: 'token', type: 'address' },
          { internalType: 'uint256', name: 'amount', type: 'uint256' },
        ],
        indexed: false,
        internalType: 'struct TokenAmount[]',
        name: 'rewardTokens',
        type: 'tuple[]',
      },
    ],
    name: 'IntentPublished',
    type: 'event',
  },
  {
    anonymous: false,
    inputs: [
      { indexed: true, internalType: 'bytes32', name: 'intentHash', type: 'bytes32' },
      { indexed: true, internalType: 'bytes32', name: 'claimant', type: 'bytes32' },
    ],
    name: 'IntentFulfilled',
    type: 'event',
  },
];

function loadEnv() {
  const env = {};
  for (const line of readFileSync(join(REPO_ROOT, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return env;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

function ts() {
  return new Date().toISOString().slice(11, 19);
}

function clients(chainId, env) {
  const chain = Object.values(chains).find((c) => c.id === chainId);
  if (!chain) throw new Error(`unknown chain ${chainId}`);
  // Per-chain override or the chain's public default (mirrors src/blockchain/
  // rpc.service.ts). The generic EVM_RPC_URL is NOT chain-safe — do not use it.
  const publicDefaults = { 8453: 'https://mainnet.base.org', 10: 'https://mainnet.optimism.io' };
  const rpc = env[`EVM_RPC_URL_${chainId}`] ?? publicDefaults[chainId];
  const transport = http(rpc || undefined);
  return {
    chain,
    pub: createPublicClient({ chain, transport }),
    transport,
  };
}

async function cmdQuote() {
  const env = loadEnv();
  const src = Number(arg('src', '8453'));
  const dst = Number(arg('dst', '10'));
  const amount = arg('amount', '0.1');
  const deadlineSec = arg('deadline-sec', undefined); // optional short-deadline override (scenario 3)
  const srcTok = TOKENS[src]?.USDC;
  const dstTok = TOKENS[dst]?.USDC;
  if (!srcTok || !dstTok) throw new Error(`no USDC config for ${src}->${dst}`);

  const account = privateKeyToAccount(env.EVM_PRIVATE_KEY);
  const funder = account.address;
  // Destination recipient must be addressed in the destination VM's format.
  const recipient = arg('recipient', dst === 1399811149 ? SVM_RECIPIENT : funder);
  const body = {
    dAppID: 'ee-kms-sim',
    quoteID: `ee-kms-${Date.now()}`,
    intentExecutionTypes: ['SELF_PUBLISH'],
    quoteRequest: {
      sourceChainID: src,
      destinationChainID: dst,
      sourceToken: srcTok.address,
      destinationToken: dstTok.address,
      sourceAmount: parseUnits(amount, srcTok.decimals).toString(),
      funder,
      recipient,
      // Refunds return on the SOURCE chain, so this stays the EVM funder.
      refundRecipient: funder,
    },
  };

  console.log(`[${ts()}] requesting quote ${src}->${dst} ${amount} USDC from ${SOLVER}`);
  const res = await fetch(`${SOLVER}/api/v2/quote/reverse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  const q = data.quoteResponses?.[0];
  if (!q) throw new Error(`quote failed: ${JSON.stringify(data).slice(0, 500)}`);
  if (!data.contracts?.sourcePortal || !data.contracts?.prover) {
    throw new Error(`quote missing contracts block: ${JSON.stringify(data.contracts)}`);
  }

  const state = {
    solver: SOLVER,
    sourceChainId: src,
    destinationChainId: dst,
    quoteId: body.quoteID,
    funder,
    sourceToken: srcTok.address,
    // reward the funder locks = sourceAmount from the reverse quote
    rewardAmount: q.sourceAmount,
    destinationAmount: q.destinationAmount,
    encodedRoute: q.encodedRoute,
    deadline: deadlineSec ? Math.floor(Date.now() / 1000) + Number(deadlineSec) : q.deadline,
    quoteExpiry: q.quoteExpiry,
    sourcePortal: data.contracts.sourcePortal,
    prover: data.contracts.prover,
    fetchedAt: new Date().toISOString(),
  };
  const file = arg('file', DEFAULT_STATE_FILE);
  writeFileSync(file, JSON.stringify(state, null, 2));
  console.log(`[${ts()}] quote saved -> ${file}`);
  console.log(
    `[${ts()}] reward ${q.sourceAmount} -> delivers ${q.destinationAmount}; ` +
      `quoteExpiry ${new Date(q.quoteExpiry * 1000).toISOString()}; ` +
      `reward deadline ${new Date(state.deadline * 1000).toISOString()}`,
  );
  const saltHead = q.encodedRoute.slice(66, 66 + 32);
  console.log(`[${ts()}] route salt prefix: ${saltHead} (ec00… = solver-targeted, poach-safe)`);
}

async function cmdPublish() {
  const env = loadEnv();
  const file = arg('file', DEFAULT_STATE_FILE);
  const s = JSON.parse(readFileSync(file, 'utf8'));
  if (s.quoteExpiry && Date.now() / 1000 > s.quoteExpiry) {
    console.warn(`[${ts()}] WARNING: quote expired at ${new Date(s.quoteExpiry * 1000).toISOString()} — solver may reject fulfillment`);
  }

  const account = privateKeyToAccount(env.EVM_PRIVATE_KEY);
  const { chain, pub, transport } = clients(s.sourceChainId, env);
  const wallet = createWalletClient({ chain, transport, account });
  const rewardAmount = BigInt(s.rewardAmount);

  const balance = await pub.readContract({
    address: s.sourceToken, abi: erc20Abi, functionName: 'balanceOf', args: [account.address],
  });
  if (balance < rewardAmount) throw new Error(`insufficient USDC: have ${balance}, need ${rewardAmount}`);

  const allowance = await pub.readContract({
    address: s.sourceToken, abi: erc20Abi, functionName: 'allowance',
    args: [account.address, s.sourcePortal],
  });
  if (allowance < rewardAmount) {
    console.log(`[${ts()}] approving portal ${s.sourcePortal} for USDC...`);
    const approveTx = await wallet.writeContract({
      address: s.sourceToken, abi: erc20Abi, functionName: 'approve',
      args: [s.sourcePortal, maxUint256],
    });
    await pub.waitForTransactionReceipt({ hash: approveTx, timeout: 120_000 });
    console.log(`[${ts()}] approved (${approveTx})`);
  }

  const reward = {
    deadline: BigInt(s.deadline),
    creator: account.address,
    prover: s.prover,
    nativeAmount: 0n,
    tokens: [{ token: s.sourceToken, amount: rewardAmount }],
  };

  console.log(`[${ts()}] publishAndFund -> portal ${s.sourcePortal} (dest ${s.destinationChainId})`);
  const txHash = await wallet.writeContract({
    address: s.sourcePortal,
    abi: PORTAL_ABI,
    functionName: 'publishAndFund',
    args: [BigInt(s.destinationChainId), s.encodedRoute, reward, false],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
  if (receipt.status !== 'success') throw new Error(`publish tx reverted: ${txHash}`);

  const [ev] = parseEventLogs({
    abi: PORTAL_ABI, eventName: 'IntentPublished', strict: true, logs: receipt.logs,
  });
  s.intentHash = ev.args.intentHash;
  s.publishTx = txHash;
  s.publishedAt = new Date().toISOString();
  writeFileSync(file, JSON.stringify(s, null, 2));
  console.log(`[${ts()}] PUBLISHED intentHash=${s.intentHash}`);
  console.log(`[${ts()}] tx=${txHash}`);
}

async function cmdStatus() {
  const env = loadEnv();
  const file = arg('file', DEFAULT_STATE_FILE);
  const s = JSON.parse(readFileSync(file, 'utf8'));
  if (!s.intentHash) throw new Error('no intentHash in state file — publish first');
  const { pub } = clients(s.destinationChainId, env);
  // destination portal address == source portal (EC00…df, same on all EVM chains)
  const current = await pub.getBlockNumber();
  const events = await pub.getContractEvents({
    address: s.sourcePortal, abi: PORTAL_ABI, eventName: 'IntentFulfilled',
    fromBlock: current - 5_000n, args: { intentHash: s.intentHash },
  });
  if (events.length === 0) {
    console.log(`[${ts()}] NOT FULFILLED yet (intent ${s.intentHash})`);
  } else {
    const e = events[0];
    console.log(`[${ts()}] FULFILLED claimant=${e.args.claimant} tx=${e.transactionHash} block=${e.blockNumber}`);
  }
}

const cmd = process.argv[2];
const commands = { quote: cmdQuote, publish: cmdPublish, status: cmdStatus };
if (!commands[cmd]) {
  console.error('usage: ee-kms-publish.mjs <quote|publish|status> [--amount 0.1] [--src 8453] [--dst 10] [--deadline-sec N] [--file path]');
  process.exit(1);
}
commands[cmd]().catch((err) => {
  console.error(`[${ts()}] FAILED:`, err.message ?? err);
  process.exit(1);
});
