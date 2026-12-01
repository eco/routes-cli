#!/usr/bin/env node
// One JSON-configured mainnet test. No dotenv, automatic funding retry, or secret output.
// EE_SOLVER_URL=... EE_CLAIMANT=... ATA_TEST_PAIR=zro node scripts/test-ee-lz-ata.cjs preflight|prepare|run|verify|restore|resume RUN_DIRECTORY [--stage-balance|--end-test|TRANSACTION_LABEL]
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { Connection, PublicKey, Keypair, Transaction, SystemProgram } = require('@solana/web3.js');
const spl = require('@solana/spl-token');
const bs58 = require('bs58');
const v = require('viem');
const { base } = require('viem/chains');
const { privateKeyToAccount } = require('viem/accounts');
require('ts-node').register({
  transpileOnly: true,
  project: path.resolve(__dirname, '../tsconfig.json'),
});
const { portalAbi } = require('../src/commons/abis/portal.abi');
const [mode, directory, consent] = process.argv.slice(2);
process.on('uncaughtException', () => {
  console.error('Initialization failed; credential-bearing error details suppressed.');
  process.exit(1);
});
assert(
  ['preflight', 'prepare', 'run', 'verify', 'restore', 'resume'].includes(mode) && directory,
  'Usage: test-prod-lz-ata.cjs preflight|prepare|run|verify|restore|resume RUN_DIRECTORY [--stage-balance|--end-test|TRANSACTION_LABEL]'
);
const dir = path.resolve(directory);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const lockFile = path.join(dir, '.running');
fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
process.on('exit', () => fs.unlinkSync(lockFile));
const stateFile = path.join(dir, 'state.json');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : {};
const save = () => {
  fs.writeFileSync(
    stateFile + '.tmp',
    JSON.stringify(state, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2),
    { mode: 0o600 }
  );
  fs.renameSync(stateFile + '.tmp', stateFile);
};
const evidence = (name, data) =>
  fs.writeFileSync(
    path.join(dir, name + '.json'),
    JSON.stringify(data, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2),
    { mode: 0o600 }
  );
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
const zroSource = process.env.ATA_TEST_PAIR === 'zro';
const pair = JSON.parse(
  fs.readFileSync(
    path.resolve(
      __dirname,
      zroSource
        ? '../config/matrix-prod-lz-zro-solana.json'
        : '../config/matrix-prod-lz-missing-ata.json'
    )
  )
).pairs;
assert.equal(pair.length, 1);
const p = pair[0];
assert(
  p.amount === (zroSource ? '0.5' : '1') &&
    p.inputDecimals === (zroSource ? 18 : 6) &&
    p.sourceChainId === 8453 &&
    p.destinationChainId === 1399811149
);
assert.equal(
  p.inputToken.toLowerCase(),
  zroSource
    ? '0x6985884c4392d348587b19cb9eaaf157f13271cd'
    : '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
);
const sourceAmount = v.parseUnits(p.amount, p.inputDecimals);
if (state.pair) assert.deepEqual(state.pair, p, 'Run directory belongs to a different pair');
assert.equal(p.outputToken, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const svmKey = secret('svm-private-key');
const owner = Keypair.fromSecretKey(
  svmKey.startsWith('[') ? Uint8Array.from(JSON.parse(svmKey)) : bs58.decode(svmKey)
);
const account = privateKeyToAccount(secret('evm-private-key'));
const svm = new Connection(secret('svm-rpc-url'), 'finalized');
const transport = v.http('https://base-mainnet.g.alchemy.com/v2/' + secret('alchemy-api-key'));
const evm = v.createPublicClient({ chain: base, transport });
const wallet = v.createWalletClient({ chain: base, transport, account });
const mint = new PublicKey(p.outputToken);
const ata = spl.getAssociatedTokenAddressSync(mint, owner.publicKey);
if (state.owner) assert.equal(state.owner, owner.publicKey.toBase58());
if (state.funder) assert.equal(state.funder.toLowerCase(), account.address.toLowerCase());
Object.assign(state, {
  owner: owner.publicKey.toBase58(),
  funder: account.address,
  ata: ata.toBase58(),
  pair: p,
});
const tokenAccount = async address =>
  (await svm.getAccountInfo(address)) ? spl.getAccount(svm, address) : null;
async function signSvm(label, instructions) {
  assert(
    !state[label],
    `${label} already signed; verify its recorded signature instead of repeating`
  );
  const block = await svm.getLatestBlockhash('finalized');
  const tx = new Transaction({ ...block, feePayer: owner.publicKey }).add(...instructions);
  tx.sign(owner);
  state[label] = {
    signature: bs58.encode(tx.signature),
    ...block,
    signed: tx.serialize().toString('base64'),
  };
  save();
  await svm.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 0 });
  const confirmed = await svm.confirmTransaction(
    { ...block, signature: state[label].signature },
    'finalized'
  );
  assert.equal(confirmed.value.err, null);
  state[label].finalized = true;
  save();
  console.log(label, state[label].signature);
}
async function signEvm(label, tx) {
  assert(!state[label], `${label} already signed; never fund twice`);
  const request = await wallet.prepareTransactionRequest({ ...tx, account });
  const signed = await wallet.signTransaction(request);
  state[label] = { hash: v.keccak256(signed), signed };
  save();
  await evm.sendRawTransaction({ serializedTransaction: signed });
  const receipt = await evm.waitForTransactionReceipt({
    hash: state[label].hash,
    confirmations: 2,
  });
  evidence(label, receipt);
  assert.equal(receipt.status, 'success');
  state[label].confirmed = true;
  save();
  console.log(label, state[label].hash);
  return receipt;
}
// EE variant: quotes the ephemeral solver's v2 reverse endpoint directly and builds the same
// Portal.publishAndFund transaction eco-router's /v1/quotes would return.
const EE_SOLVER_URL = process.env.EE_SOLVER_URL;
const EE_CLAIMANT = process.env.EE_CLAIMANT;
assert(/^https:\/\/eco-solver-pr-\d+\.eph\.ecoinc\.xyz$/.test(EE_SOLVER_URL || ''), 'EE_SOLVER_URL must be an EE solver base URL');
assert(/^0x[0-9a-fA-F]{40}$/.test(EE_CLAIMANT || ''), 'EE_CLAIMANT must be the EE EVM claimant');
async function quote() {
  const response = await fetch(EE_SOLVER_URL + '/api/v2/quote/reverse', {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dAppID: 'eco-routes-cli',
      quoteID: 'par686-' + mode + '-' + Date.now(),
      intentExecutionTypes: ['SELF_PUBLISH'],
      quoteRequest: {
        sourceChainID: String(p.sourceChainId),
        destinationChainID: String(p.destinationChainId),
        sourceToken: p.inputToken,
        destinationToken: p.outputToken,
        sourceAmount: sourceAmount.toString(),
        funder: account.address,
        refundRecipient: account.address,
        recipient: state.owner,
      },
    }),
  });
  const raw = await response.json();
  evidence(mode + '-quote', raw);
  assert(response.ok && raw.quoteResponses?.length, `Quote refused: HTTP ${response.status}`);
  const r = raw.quoteResponses[0];
  assert.equal(r.fees[0].description, 'Source-swap + cross-chain delivery to chain 1399811149', 'Not the templated lane');
  assert.equal(r.sourceAmount, sourceAmount.toString());
  assert.equal(r.recipient, state.owner);
  assert.equal(r.destinationToken, p.outputToken);
  const d = r.intentData;
  const reward = {
    deadline: BigInt(d.reward.deadline),
    creator: d.reward.creator,
    prover: d.reward.prover,
    nativeAmount: BigInt(d.reward.nativeAmount),
    tokens: d.reward.tokens.map(t => ({ token: t.token, amount: BigInt(t.amount) })),
  };
  const q = {
    id: r.intentHash,
    intentHash: r.intentHash,
    source: { chainId: 8453, token: r.sourceToken, amount: r.sourceAmount },
    destination: {
      chainId: 1399811149,
      token: r.destinationToken,
      recipient: r.recipient,
      amountOut: r.destinationAmount,
      minAmountOut: r.minimumDestinationAmount,
    },
    execution: {
      transaction: {
        type: 'evm',
        chainId: 8453,
        to: raw.contracts.sourcePortal,
        value: '0',
        data: v.encodeFunctionData({
          abi: portalAbi,
          functionName: 'publishAndFund',
          args: [BigInt(d.destination), r.encodedRoute, reward, false],
        }),
      },
    },
    expiresAt: Number(r.quoteExpiry),
    solver: { id: EE_CLAIMANT },
  };
  const tx = q.execution.transaction;
  assert.equal(tx.to.toLowerCase(), '0xec000064576f9c95a8623bc0eff3db6d296ea6df');
  assert.equal(reward.creator.toLowerCase(), account.address.toLowerCase());
  assert.equal(reward.nativeAmount, 0n);
  assert.equal(reward.tokens.length, 1);
  assert.equal(reward.tokens[0].token.toLowerCase(), p.inputToken.toLowerCase());
  assert.equal(reward.tokens[0].amount, sourceAmount);
  assert(BigInt(q.destination.minAmountOut) > 0n);
  assert(q.expiresAt > Date.now() / 1000 + 30);
  console.log(
    JSON.stringify({
      intentHash: q.intentHash,
      input: q.source.amount,
      output: q.destination.amountOut,
      minimum: q.destination.minAmountOut,
      fee: r.fees[0].amount,
    })
  );
  return q;
}
async function main() {
  const current = await tokenAccount(ata);
  if (current) {
    assert(current.owner.equals(owner.publicKey) && current.mint.equals(mint) && !current.isFrozen);
    assert(!current.closeAuthority || current.closeAuthority.equals(owner.publicKey));
  }
  if (mode === 'preflight') {
    state.preflight = {
      sol: await svm.getBalance(owner.publicKey),
      baseEth: v.formatEther(await evm.getBalance({ address: account.address })),
      sourceTokenBalance: await evm.readContract({
        address: p.inputToken,
        abi: v.erc20Abi,
        functionName: 'balanceOf',
        args: [account.address],
      }),
      ataAmount: current?.amount ?? null,
    };
    save();
    console.log(
      JSON.stringify(state.preflight, (_, x) => (typeof x === 'bigint' ? x.toString() : x))
    );
    await quote();
  } else if (mode === 'prepare') {
    assert(
      !state.fund && !state.closeAta && !state.staging && !state.absentAtSlot,
      'Preparation already started; inspect recorded transaction and use restore, never prepare twice'
    );
    assert((await svm.getBalance(owner.publicKey)) > 10000000, 'Insufficient SOL reserve');
    assert(
      (await evm.getBalance({ address: account.address })) > 10000000000000n,
      'Insufficient Base gas reserve'
    );
    assert(
      (await evm.readContract({
        address: p.inputToken,
        abi: v.erc20Abi,
        functionName: 'balanceOf',
        args: [account.address],
      })) >= sourceAmount
    );
    await quote();
    state.originalAmount = String(current?.amount ?? 0n);
    if (current) {
      const instructions = [];
      if (current.amount > 0n) {
        assert.equal(
          consent,
          '--stage-balance',
          'Nonempty ATA: explicit permission to stage tokens required'
        );
        state.seed = 'ata-test-' + require('node:crypto').randomBytes(10).toString('hex');
        const staging = await PublicKey.createWithSeed(
          owner.publicKey,
          state.seed,
          spl.TOKEN_PROGRAM_ID
        );
        state.staging = staging.toBase58();
        save();
        instructions.push(
          SystemProgram.createAccountWithSeed({
            fromPubkey: owner.publicKey,
            basePubkey: owner.publicKey,
            seed: state.seed,
            newAccountPubkey: staging,
            lamports: await svm.getMinimumBalanceForRentExemption(spl.ACCOUNT_SIZE),
            space: spl.ACCOUNT_SIZE,
            programId: spl.TOKEN_PROGRAM_ID,
          }),
          spl.createInitializeAccount3Instruction(staging, mint, owner.publicKey),
          spl.createTransferCheckedInstruction(
            ata,
            mint,
            staging,
            owner.publicKey,
            current.amount,
            6
          )
        );
      }
      instructions.push(spl.createCloseAccountInstruction(ata, owner.publicKey, owner.publicKey));
      await signSvm('closeAta', instructions);
    }
    assert.equal(await svm.getAccountInfo(ata), null);
    state.absentAtSlot = await svm.getSlot('finalized');
    save();
    console.log('Recipient ATA absent at finalized slot', state.absentAtSlot);
  } else if (mode === 'run') {
    assert(
      state.absentAtSlot && !current && !state.fund && !state.ended,
      'Requires prepared, absent ATA, active test and no prior funding'
    );
    const q = await quote();
    state.quote = q;
    state.sourceStartBlock = String(await evm.getBlockNumber());
    save();
    const tx = q.execution.transaction;
    const allowance = await evm.readContract({
      address: p.inputToken,
      abi: v.erc20Abi,
      functionName: 'allowance',
      args: [account.address, tx.to],
    });
    if (allowance < sourceAmount)
      await signEvm('approve', {
        to: p.inputToken,
        data: v.encodeFunctionData({
          abi: v.erc20Abi,
          functionName: 'approve',
          args: [tx.to, sourceAmount],
        }),
      });
    assert(q.expiresAt > Date.now() / 1000 + 10, 'Quote expired before funding; stop');
    assert.equal(await svm.getAccountInfo(ata), null);
    const receipt = await signEvm('fund', { to: tx.to, data: tx.data, value: 0n });
    const published = v.parseEventLogs({
      abi: portalAbi,
      logs: receipt.logs,
      eventName: 'IntentPublished',
    });
    assert(
      published.some(e => e.args.intentHash.toLowerCase() === q.intentHash.toLowerCase()),
      'Published intent must match quote'
    );
  } else if (mode === 'verify') {
    assert(state.fund && state.quote, 'No funded test');
    const q = state.quote;
    if (zroSource && !state.destinationIntent?.vault) {
      const head = await evm.getBlockNumber();
      const parentEvents = [];
      for (let start = BigInt(state.sourceStartBlock); start <= head; start += 500n) {
        parentEvents.push(
          ...(await evm.getLogs({
            address: q.execution.transaction.to,
            event: v.parseAbiItem(
              'event IntentFulfilled(bytes32 indexed intentHash, bytes32 indexed claimant)'
            ),
            args: { intentHash: q.intentHash },
            fromBlock: start,
            toBlock: start + 499n < head ? start + 499n : head,
          }))
        );
      }
      if (!parentEvents.length) {
        console.log('PENDING: source swap not fulfilled');
        process.exitCode = 2;
        return;
      }
      const parent = await evm.getTransactionReceipt({ hash: parentEvents[0].transactionHash });
      assert.equal(parent.status, 'success');
      const children = v
        .parseEventLogs({
          abi: portalAbi,
          logs: parent.logs.filter(
            l => l.address.toLowerCase() === q.execution.transaction.to.toLowerCase()
          ),
          eventName: 'IntentPublished',
        })
        .filter(l => l.args.destination === 1399811149n);
      assert.equal(
        children.length,
        1,
        'Expected one Solana child published by this parent fulfillment'
      );
      const child = children[0].args;
      assert.equal(child.rewardTokens.length, 1);
      const childVault = await evm.readContract({
        address: q.execution.transaction.to,
        abi: portalAbi,
        functionName: 'intentVaultAddress',
        args: [
          child.destination,
          child.route,
          {
            deadline: child.rewardDeadline,
            creator: child.creator,
            prover: child.prover,
            nativeAmount: child.rewardNativeAmount,
            tokens: child.rewardTokens,
          },
        ],
      });
      const routeBytes = Buffer.from(child.route.slice(2), 'hex');
      state.destinationIntent = {
        intentHash: child.intentHash,
        portal: new PublicKey(routeBytes.subarray(40, 72)).toBase58(),
        rewardToken: child.rewardTokens[0].token,
        rewardAmount: child.rewardTokens[0].amount.toString(),
        vault: childVault,
        sourceSwapTx: parent.transactionHash,
      };
      evidence('source-swap', parent);
      save();
    }
    const destinationHash = state.destinationIntent?.intentHash ?? q.intentHash;
    const destinationPortal = state.destinationIntent?.portal ?? q.execution.intent.route.portal;
    const signatures = await svm.getSignaturesForAddress(ata, { limit: 30 }, 'finalized');
    const checks = {
      ataCreatedBySolver: false,
      deliveryVerified: false,
      withdrawalVerified: false,
    };
    for (const sig of signatures.filter(
      s =>
        s.slot >= state.absentAtSlot &&
        !s.err &&
        s.signature !== state.closeAta?.signature &&
        s.signature !== state.restore?.signature
    )) {
      const tx = await svm.getParsedTransaction(sig.signature, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 0,
      });
      if (!tx || tx.meta.err) continue;
      const ix = [
        ...tx.transaction.message.instructions,
        ...(tx.meta.innerInstructions ?? []).flatMap(i => i.instructions),
      ];
      const creation = ix.find(
        i =>
          i.programId.equals(spl.ASSOCIATED_TOKEN_PROGRAM_ID) &&
          i.parsed?.info?.account === state.ata &&
          i.parsed.info.wallet === state.owner &&
          i.parsed.info.mint === p.outputToken &&
          i.parsed.info.source !== state.owner
      );
      const ataIndex = tx.transaction.message.accountKeys.findIndex(k => k.pubkey.equals(ata));
      const newlyInitialized =
        !tx.meta.preTokenBalances?.some(b => b.accountIndex === ataIndex) &&
        ix.some(
          i =>
            i.programId.equals(spl.TOKEN_PROGRAM_ID) &&
            /^initializeAccount/.test(i.parsed?.type ?? '') &&
            i.parsed.info.account === state.ata
        );
      if (
        creation &&
        newlyInitialized &&
        !tx.transaction.message.accountKeys.some(k => k.signer && k.pubkey.equals(owner.publicKey))
      ) {
        checks.ataCreatedBySolver = true;
        checks.creationTx = sig.signature;
        checks.creationPayer = creation.parsed.info.source;
        evidence('ata-creation', tx);
      }
      const post = tx.meta.postTokenBalances?.find(
        b => b.accountIndex === ataIndex && b.owner === state.owner && b.mint === p.outputToken
      );
      const pre = tx.meta.preTokenBalances?.find(b => b.accountIndex === post?.accountIndex);
      const delivered =
        BigInt(post?.uiTokenAmount.amount ?? 0) - BigInt(pre?.uiTokenAmount.amount ?? 0);
      const marker = PublicKey.findProgramAddressSync(
        [Buffer.from('fulfill_marker'), Buffer.from(destinationHash.slice(2), 'hex')],
        new PublicKey(destinationPortal)
      )[0];
      const portalCalled = ix.some(i => i.programId.toBase58() === destinationPortal);
      const markerInfo = portalCalled ? await svm.getAccountInfo(marker) : null;
      if (
        delivered >= BigInt(q.destination.minAmountOut) &&
        portalCalled &&
        markerInfo?.owner.toBase58() === destinationPortal &&
        tx.transaction.message.accountKeys.some(k => k.pubkey.equals(marker))
      ) {
        checks.deliveryVerified = true;
        checks.fulfillTx = sig.signature;
        checks.delivered = delivered.toString();
        checks.fulfillmentPayer = tx.transaction.message.accountKeys[0].pubkey.toBase58();
        evidence('fulfillment', tx);
      }
    }
    const toBlock = await evm.getBlockNumber();
    const fromBlock = BigInt(state.sourceStartBlock);
    for (let start = fromBlock; start <= toBlock; start += 500n) {
      const logs = await evm.getLogs({
        address: q.execution.transaction.to,
        event: v.parseAbiItem(
          'event IntentWithdrawn(bytes32 intentHash, address indexed claimant)'
        ),
        fromBlock: start,
        toBlock: start + 499n < toBlock ? start + 499n : toBlock,
      });
      for (const log of logs.filter(
        l => l.args.intentHash?.toLowerCase() === destinationHash.toLowerCase()
      )) {
        const receipt = await evm.getTransactionReceipt({ hash: log.transactionHash });
        const transfers = v.parseEventLogs({
          abi: v.erc20Abi,
          logs: receipt.logs.filter(
            l =>
              l.address.toLowerCase() ===
              (state.destinationIntent?.rewardToken ?? p.inputToken).toLowerCase()
          ),
          eventName: 'Transfer',
        });
        const paid = transfers
          .filter(
            t =>
              t.args.to.toLowerCase() === q.solver.id.toLowerCase() &&
              t.args.from.toLowerCase() ===
                (state.destinationIntent?.vault ?? q.execution.vault).toLowerCase()
          )
          .reduce((n, t) => n + t.args.value, 0n);
        checks.withdrawalVerified =
          receipt.status === 'success' &&
          paid >= BigInt(state.destinationIntent?.rewardAmount ?? sourceAmount) &&
          log.args.claimant.toLowerCase() === q.solver.id.toLowerCase();
        checks.withdrawTx = log.transactionHash;
        checks.paid = paid.toString();
        checks.claimant = log.args.claimant;
        evidence('withdrawal', receipt);
      }
    }
    checks.ataCreatedBySolver =
      checks.ataCreatedBySolver &&
      checks.deliveryVerified &&
      checks.creationPayer === checks.fulfillmentPayer &&
      !state.ended;
    state.verification = checks;
    save();
    console.log(JSON.stringify(checks));
    if (!checks.ataCreatedBySolver || !checks.deliveryVerified || !checks.withdrawalVerified)
      process.exitCode = 2;
  } else if (mode === 'restore') {
    assert(state.staging, 'No staging account');
    if (state.restore) {
      const previous = state.restore;
      const status = (
        await svm.getSignatureStatuses([previous.signature], { searchTransactionHistory: true })
      ).value[0];
      const failed = status?.confirmationStatus === 'finalized' && status.err;
      const expired =
        !status && (await svm.getBlockHeight('finalized')) > previous.lastValidBlockHeight + 32;
      assert(
        failed || expired,
        'Recovery already landed or can still land; use resume restore and inspect balances'
      );
      (state.restoreHistory ??= []).push(previous);
      delete state.restore;
      save();
    }
    const verified = state.verification?.ataCreatedBySolver && state.verification?.deliveryVerified;
    assert(
      verified || consent === '--end-test',
      'Verify delivery first, or use --end-test to recover tokens and end the test'
    );
    const staging = new PublicKey(state.staging);
    const held = await spl.getAccount(svm, staging);
    assert(held.owner.equals(owner.publicKey) && held.mint.equals(mint));
    assert.equal(held.amount.toString(), state.originalAmount);
    if (!verified) state.ended = true;
    save();
    await signSvm('restore', [
      ...(!current
        ? [
            spl.createAssociatedTokenAccountIdempotentInstruction(
              owner.publicKey,
              ata,
              owner.publicKey,
              mint
            ),
          ]
        : []),
      spl.createTransferCheckedInstruction(staging, mint, ata, owner.publicKey, held.amount, 6),
      spl.createCloseAccountInstruction(staging, owner.publicKey, owner.publicKey),
    ]);
    assert.equal(await svm.getAccountInfo(staging), null);
    state.finalAtaAmount = String((await spl.getAccount(svm, ata)).amount);
    assert(
      BigInt(state.finalAtaAmount) >=
        BigInt(state.originalAmount) + BigInt(verified ? state.verification.delivered : '0')
    );
    save();
    console.log(
      'Original USDC restored; staging rent reclaimed. ATA amount:',
      state.finalAtaAmount
    );
  } else if (mode === 'resume') {
    assert(['closeAta', 'approve', 'fund', 'restore'].includes(consent));
    const recorded = state[consent];
    assert(recorded?.signed, 'No saved signed transaction');
    if (recorded.signature) {
      const status = (
        await svm.getSignatureStatuses([recorded.signature], { searchTransactionHistory: true })
      ).value[0];
      if (!status) {
        assert(
          (await svm.getBlockHeight('finalized')) <= recorded.lastValidBlockHeight,
          'Transaction expired; reconcile account state before rebuilding'
        );
        await svm.sendRawTransaction(Buffer.from(recorded.signed, 'base64'), {
          skipPreflight: false,
          maxRetries: 0,
        });
      }
      const confirmed = await svm.confirmTransaction(
        {
          signature: recorded.signature,
          blockhash: recorded.blockhash,
          lastValidBlockHeight: recorded.lastValidBlockHeight,
        },
        'finalized'
      );
      assert.equal(confirmed.value.err, null);
      recorded.finalized = true;
      if (consent === 'closeAta') {
        assert.equal(await svm.getAccountInfo(ata), null);
        state.absentAtSlot = await svm.getSlot('finalized');
      }
    } else {
      assert.equal(v.keccak256(recorded.signed), recorded.hash);
      const known = await evm.getTransaction({ hash: recorded.hash }).catch(e => {
        if (e.name === 'TransactionNotFoundError') return null;
        throw e;
      });
      if (!known) {
        assert(
          consent !== 'fund' || !state.ended,
          'Cannot broadcast funding after ending the test'
        );
        await evm.sendRawTransaction({ serializedTransaction: recorded.signed });
      }
      const receipt = await evm.waitForTransactionReceipt({
        hash: recorded.hash,
        confirmations: 2,
      });
      assert.equal(receipt.status, 'success');
      evidence(consent, receipt);
      recorded.confirmed = true;
    }
    save();
    console.log('Confirmed original transaction:', consent, recorded.signature ?? recorded.hash);
  }
}
main().catch(error => {
  // RPC/library errors can embed credential-bearing URLs or request headers.
  console.error(
    error instanceof assert.AssertionError
      ? error.message
      : `Stopped (${error.name}); inspect saved public transaction evidence before resuming.`
  );
  process.exitCode = 1;
});
