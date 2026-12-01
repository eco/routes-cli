#!/usr/bin/env node
// JSON-driven production test; uses the API's exact funding transaction.
// node scripts/test-prod-lz-zro.cjs quote|fund|verify RUN_DIRECTORY
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const v = require('viem');
const { base } = require('viem/chains');
const { privateKeyToAccount } = require('viem/accounts');
require('ts-node').register({
  transpileOnly: true,
  project: path.resolve(__dirname, '../tsconfig.json'),
});
const { portalAbi } = require('../src/commons/abis/portal.abi');
const [mode, location] = process.argv.slice(2);
const encode = x =>
  JSON.stringify(x, (_, value) => (typeof value === 'bigint' ? value.toString() : value), 2);
const secret = name =>
  execFileSync(
    '/usr/bin/security',
    [
      'find-generic-password',
      '-s',
      'eco.secrets',
      '-a',
      name,
      '-w',
      path.join(process.env.HOME, 'Library/Keychains/login.keychain-db'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
    .toString()
    .replace(/\n$/, '');
async function main() {
  assert(
    ['quote', 'fund', 'verify'].includes(mode) && location,
    'Usage: quote|fund|verify RUN_DIRECTORY'
  );
  const dir = path.resolve(location);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, '.running');
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  process.on('exit', () => fs.unlinkSync(lock));
  const file = path.join(dir, 'zro-state.json');
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
  const save = () => {
    fs.writeFileSync(file + '.tmp', encode(state), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  };
  const evidence = (name, data) =>
    fs.writeFileSync(path.join(dir, name + '.json'), encode(data), { mode: 0o600 });
  const config = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../config/matrix-prod-lz-zro-base.json'))
  );
  assert.equal(config.pairs.length, 1);
  const p = config.pairs[0];
  assert(
    p.sourceChainId === 8453 &&
      p.destinationChainId === 8453 &&
      p.amount === '0.5' &&
      p.inputDecimals === 18
  );
  assert.equal(p.inputToken.toLowerCase(), '0x6985884c4392d348587b19cb9eaaf157f13271cd');
  assert.equal(p.outputToken.toLowerCase(), '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
  const account = privateKeyToAccount(secret('evm-private-key'));
  const transport = v.http('https://base-mainnet.g.alchemy.com/v2/' + secret('alchemy-api-key'));
  const client = v.createPublicClient({ chain: base, transport });
  const wallet = v.createWalletClient({ chain: base, transport, account });
  const amount = v.parseUnits(p.amount, p.inputDecimals);
  const equal = (a, b) => a.toLowerCase() === b.toLowerCase();
  if (state.funder) assert(equal(state.funder, account.address));
  state.funder = account.address;
  state.pair = p;
  const readBalance = (token, address) =>
    client.readContract({
      address: token,
      abi: v.erc20Abi,
      functionName: 'balanceOf',
      args: [address],
    });
  async function quote() {
    const response = await fetch('https://api.eco.com/v1/quotes', {
      method: 'POST',
      signal: AbortSignal.timeout(60000),
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': secret('layerzero-api-key-prod'),
      },
      body: JSON.stringify({
        type: 'exact-in',
        source: {
          chainId: 8453,
          token: p.inputToken,
          amount: amount.toString(),
          funder: account.address,
        },
        destination: { chainId: 8453, token: p.outputToken, recipient: account.address },
        refundRecipient: account.address,
        dappId: 'eco-routes-cli',
      }),
    });
    const q = await response.json();
    evidence(mode + '-quote', q);
    assert(response.ok, `Quote failed: HTTP ${response.status}, ${q.code}`);
    assert(q.source.chainId === 8453 && q.destination.chainId === 8453);
    assert(equal(q.source.token, p.inputToken) && equal(q.destination.token, p.outputToken));
    assert(
      equal(q.source.funder, account.address) && equal(q.destination.recipient, account.address)
    );
    assert.equal(BigInt(q.source.amount), amount);
    assert(BigInt(q.destination.minAmountOut) > 0n);
    const tx = q.execution.transaction;
    assert(tx.type === 'evm' && tx.chainId === 8453 && BigInt(tx.value) === 0n);
    assert(equal(tx.to, '0xEC000064576f9C95a8623Bc0eff3db6d296ea6df'));
    const decoded = v.decodeFunctionData({ abi: portalAbi, data: tx.data });
    assert.equal(decoded.functionName, 'publishAndFund');
    assert.equal(decoded.args[0], 8453n);
    const reward = decoded.args[2];
    assert(equal(reward.creator, account.address) && reward.nativeAmount === 0n);
    assert(
      reward.tokens.length === 1 &&
        equal(reward.tokens[0].token, p.inputToken) &&
        reward.tokens[0].amount === amount
    );
    assert.equal(decoded.args[3], false);
    assert(q.expiresAt > Date.now() / 1000 + 30);
    console.log(
      encode({
        quoteId: q.id,
        solver: q.solver.id,
        inputZro: p.amount,
        expectedUsdc: v.formatUnits(BigInt(q.destination.amountOut), 6),
        minimumUsdc: v.formatUnits(BigInt(q.destination.minAmountOut), 6),
      })
    );
    return q;
  }
  async function send(label, tx) {
    assert(!state[label], `${label} already signed. Inspect the recorded hash; never fund twice.`);
    const request = await wallet.prepareTransactionRequest({ ...tx, account });
    const signed = await wallet.signTransaction(request);
    state[label] = { hash: v.keccak256(signed), signed };
    save();
    await client.sendRawTransaction({ serializedTransaction: signed });
    const receipt = await client.waitForTransactionReceipt({
      hash: state[label].hash,
      confirmations: 2,
    });
    evidence(label + '-receipt', receipt);
    assert.equal(receipt.status, 'success');
    state[label].confirmed = true;
    save();
    console.log(label, receipt.transactionHash);
    return receipt;
  }
  if (mode === 'quote') {
    console.log(
      encode({
        zroBalance: v.formatUnits(await readBalance(p.inputToken, account.address), 18),
        ethBalance: v.formatEther(await client.getBalance({ address: account.address })),
      })
    );
    await quote();
    save();
  } else if (mode === 'fund') {
    assert(!state.fund, 'Already signed a funding transaction; use verify');
    assert((await readBalance(p.inputToken, account.address)) >= amount, 'Insufficient ZRO');
    assert(
      (await client.getBalance({ address: account.address })) > 10000000000000n,
      'Insufficient Base gas reserve'
    );
    const q = await quote();
    const tx = q.execution.transaction;
    const allowance = await client.readContract({
      address: p.inputToken,
      abi: v.erc20Abi,
      functionName: 'allowance',
      args: [account.address, tx.to],
    });
    if (allowance < amount)
      await send('approve', {
        to: p.inputToken,
        data: v.encodeFunctionData({
          abi: v.erc20Abi,
          functionName: 'approve',
          args: [tx.to, amount],
        }),
      });
    state.quote = q;
    state.fromBlock = String(await client.getBlockNumber());
    state.usdcBefore = String(await readBalance(p.outputToken, account.address));
    save();
    assert(q.expiresAt > Date.now() / 1000 + 10, 'Quote expired before funding');
    await client.call({ account: account.address, to: tx.to, data: tx.data, value: 0n });
    const receipt = await send('fund', { to: tx.to, data: tx.data, value: 0n });
    const logs = v.parseEventLogs({
      abi: portalAbi,
      logs: receipt.logs.filter(l => equal(l.address, tx.to)),
      eventName: 'IntentPublished',
    });
    assert(
      logs.some(l => equal(l.args.intentHash, q.intentHash)),
      'Published hash differs from quote'
    );
    console.log('intent', q.intentHash);
  } else {
    assert(state.fund && state.quote, 'No funding recorded');
    const q = state.quote;
    const funding = await client.getTransactionReceipt({ hash: state.fund.hash });
    assert.equal(funding.status, 'success');
    const end = await client.getBlockNumber();
    const found = [];
    for (let start = BigInt(state.fromBlock); start <= end; start += 500n) {
      found.push(
        ...(await client.getLogs({
          address: q.execution.intent.route.portal,
          event: v.parseAbiItem(
            'event IntentFulfilled(bytes32 indexed intentHash, bytes32 indexed claimant)'
          ),
          args: { intentHash: q.intentHash },
          fromBlock: start,
          toBlock: start + 499n < end ? start + 499n : end,
        }))
      );
    }
    if (!found.length) {
      console.log('PENDING: no fulfillment event yet');
      process.exitCode = 2;
      return;
    }
    const receipt = await client.getTransactionReceipt({ hash: found[0].transactionHash });
    assert.equal(receipt.status, 'success');
    assert(end >= receipt.blockNumber + 1n, 'Wait for a second confirmation');
    evidence('fulfillment-receipt', receipt);
    const transfers = v.parseEventLogs({
      abi: v.erc20Abi,
      logs: receipt.logs.filter(l => equal(l.address, p.outputToken)),
      eventName: 'Transfer',
    });
    const delivered = transfers.reduce(
      (n, l) =>
        n +
        (equal(l.args.to, account.address) ? l.args.value : 0n) -
        (equal(l.args.from, account.address) ? l.args.value : 0n),
      0n
    );
    assert(delivered >= BigInt(q.destination.minAmountOut), 'Delivered USDC below quote minimum');
    const withdrawals = v.parseEventLogs({
      abi: portalAbi,
      logs: receipt.logs.filter(l => equal(l.address, q.execution.transaction.to)),
      eventName: 'IntentWithdrawn',
    });
    assert(
      withdrawals.some(l => equal(l.args.intentHash, q.intentHash)),
      'Local settlement missing withdrawal'
    );
    const vaultZro = await readBalance(p.inputToken, q.execution.vault);
    assert.equal(vaultZro, 0n, 'ZRO remains in the input vault');
    const feeToSolver = transfers
      .filter(l => equal(l.args.to, q.solver.id))
      .reduce((n, l) => n + l.args.value, 0n);
    state.result = {
      success: true,
      quoteId: q.id,
      intentHash: q.intentHash,
      sourceTx: state.fund.hash,
      destinationTx: receipt.transactionHash,
      inputZro: p.amount,
      deliveredUsdc: v.formatUnits(delivered, 6),
      minimumUsdc: v.formatUnits(BigInt(q.destination.minAmountOut), 6),
      feeToSolverUsdc: v.formatUnits(feeToSolver, 6),
      vaultZro: '0',
      solver: q.solver.id,
    };
    save();
    evidence('result', state.result);
    console.log(encode(state.result));
  }
}
main().catch(error => {
  console.error(
    error instanceof assert.AssertionError
      ? error.message
      : `Stopped (${error.name}); inspect public receipts. Credential-bearing error details suppressed.`
  );
  process.exitCode = 1;
});
