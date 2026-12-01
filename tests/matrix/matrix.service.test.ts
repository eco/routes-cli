import { mkdir, writeFile } from 'node:fs/promises';

import { Keypair } from '@solana/web3.js';
import { privateKeyToAccount } from 'viem/accounts';

import { MatrixService } from '@/matrix/matrix.service';
import { QuoteHttpError } from '@/quote/quote.service';
import { ChainType } from '@/shared/types';

jest.mock('node:fs/promises', () => ({ mkdir: jest.fn(), writeFile: jest.fn() }));

const EVM_ACTOR = '0x000000000000000000000000000000000000dEaD';
const SVM_ACTOR = '3vvcFp6rUuTrrYK7SSqQKeYYiwvZXWmMnmgLfXDKgAu6';
const EVM_KEY = `0x${'11'.repeat(32)}`;
const EVM_ADDRESS = privateKeyToAccount(EVM_KEY as `0x${string}`).address;
const INTENT_HASH = `0x${'22'.repeat(32)}`;
const SVM_KEYPAIR = Keypair.fromSeed(new Uint8Array(32).fill(7));
const SVM_KEY = JSON.stringify(Array.from(SVM_KEYPAIR.secretKey));
const SVM_ADDRESS = SVM_KEYPAIR.publicKey.toBase58();

function makeService(
  getQuote: jest.Mock,
  keys: Partial<Record<ChainType, string>> = {}
): {
  service: MatrixService;
  publisherFactory: { create: jest.Mock };
  statusService: { getStatus: jest.Mock };
  withdrawalVerifier: { verify: jest.Mock };
  deliveryVerifier: { verify: jest.Mock };
  gasService: { getTxTimestamp: jest.Mock; getSettlementGas: jest.Mock };
  yellowLifecycle: { waitForDeliveredChild: jest.Mock; getSnapshot: jest.Mock };
  normalizer: { denormalize: jest.Mock };
} {
  const chainsById = new Map([
    [8453n, { id: 8453n, name: 'Base', type: ChainType.EVM }],
    [42161n, { id: 42161n, name: 'Arbitrum', type: ChainType.EVM }],
    [
      1399811149n,
      {
        id: 1399811149n,
        name: 'Solana',
        type: ChainType.SVM,
        nativeCurrency: { name: 'Solana', symbol: 'SOL', decimals: 9 },
      },
    ],
  ]);
  const chains = {
    findChainById: jest.fn((id: bigint) => chainsById.get(id)),
    getChainById: jest.fn((id: bigint) => chainsById.get(id)),
  };
  const config = {
    getKeyForChainType: jest.fn((type: ChainType) => keys[type]),
  };
  const publisherFactory = { create: jest.fn() };
  const statusService = { getStatus: jest.fn() };
  const withdrawalVerifier = { verify: jest.fn() };
  const deliveryVerifier = { verify: jest.fn() };
  const gasService = { getTxTimestamp: jest.fn(), getSettlementGas: jest.fn() };
  const yellowLifecycle = { waitForDeliveredChild: jest.fn(), getSnapshot: jest.fn() };
  const normalizer = { denormalize: jest.fn(value => value) };
  const display = { log: jest.fn() };
  const service = new MatrixService(
    chains as never,
    config as never,
    normalizer as never,
    publisherFactory as never,
    { getQuote } as never,
    {} as never,
    statusService as never,
    gasService as never,
    withdrawalVerifier as never,
    deliveryVerifier as never,
    yellowLifecycle as never,
    display as never
  );
  return {
    service,
    publisherFactory,
    statusService,
    withdrawalVerifier,
    deliveryVerifier,
    gasService,
    yellowLifecycle,
    normalizer,
  };
}

describe('MatrixService quote-only mode', () => {
  beforeEach(() => jest.clearAllMocks());

  it('quotes a cross-VM route with public actors and never publishes or polls', async () => {
    const getQuote = jest.fn().mockResolvedValue({
      encodedRoute: '0x01',
      sourcePortal: '0x0000000000000000000000000000000000000001',
      prover: '0x0000000000000000000000000000000000000002',
      deadline: 1,
      destinationAmount: '100',
      destinationPortalAddress: '11111111111111111111111111111111',
      receivedAt: 1,
      elapsedMs: 42,
      quoteId: 'quote-1',
      solverId: 'yellow',
    });
    const { service, publisherFactory, statusService } = makeService(getQuote);

    const report = await service.run({
      configPath: 'tests/fixtures/matrix-a2a-quote.json',
      quoteOnly: true,
    });

    expect(getQuote).toHaveBeenCalledWith(
      expect.objectContaining({ funder: EVM_ACTOR, recipient: SVM_ACTOR })
    );
    expect(publisherFactory.create).not.toHaveBeenCalled();
    expect(statusService.getStatus).not.toHaveBeenCalled();
    expect(report.rows[0]).toMatchObject({
      id: 'SS-2',
      phase: 'QUOTED',
      destinationChainId: 1399811149,
      quoteLatencyMs: 42,
      quoteId: 'quote-1',
      solverId: 'yellow',
    });
    expect(mkdir).toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalled();
  });

  it('persists the direct solver HTTP message on quote failure', async () => {
    const getQuote = jest
      .fn()
      .mockRejectedValue(
        new QuoteHttpError(
          400,
          { message: 'Source-swap routes from this chain are temporarily unavailable.' },
          19
        )
      );
    const { service } = makeService(getQuote);

    const report = await service.run({
      configPath: 'tests/fixtures/matrix-a2a-quote.json',
      quoteOnly: true,
    });

    expect(report.rows[0]).toMatchObject({
      phase: 'QUOTE_FAILED',
      quoteHttpStatus: 400,
      quoteLatencyMs: 19,
      quoteResponseBody: {
        message: 'Source-swap routes from this chain are temporarily unavailable.',
      },
    });
  });
});

describe('MatrixService settlement recipients', () => {
  beforeEach(() => jest.clearAllMocks());

  it('derives each recipient from the destination VM key', async () => {
    const getQuote = jest.fn().mockRejectedValue(new Error('stop after quote'));
    const { service } = makeService(getQuote, {
      [ChainType.EVM]: EVM_KEY,
      [ChainType.SVM]: SVM_KEY,
    });

    await service.run({
      configPath: 'tests/fixtures/matrix-a2a-settlement-recipients.json',
    });

    expect(getQuote).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        funder: EVM_ADDRESS,
        recipient: SVM_ADDRESS,
      })
    );
    expect(getQuote).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        funder: SVM_ADDRESS,
        recipient: EVM_ADDRESS,
      })
    );
    expect(getQuote).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        funder: EVM_ADDRESS,
        recipient: EVM_ADDRESS,
      })
    );
  });

  it('fails before quoting when the destination VM key is missing', async () => {
    const getQuote = jest.fn();
    const { service, publisherFactory } = makeService(getQuote, {
      [ChainType.EVM]: EVM_KEY,
    });

    const report = await service.run({
      configPath: 'tests/fixtures/matrix-a2a-quote.json',
    });

    expect(getQuote).not.toHaveBeenCalled();
    expect(publisherFactory.create).not.toHaveBeenCalled();
    expect(report.rows[0]).toMatchObject({
      phase: 'PUBLISH_FAILED',
      error: `No recipient key configured for ${ChainType.SVM}`,
    });
  });
});

describe('MatrixService withdrawal verification inputs', () => {
  it('passes the publish hash but does not treat a cross-chain source withdrawal as terminal', async () => {
    const { service, withdrawalVerifier } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
    });
    withdrawalVerifier.verify.mockResolvedValue({
      withdrawnAmount: 600_000_000_000_000n,
      claimant: '0x00000000000000000000000000000000000000b2',
    });
    const pair = {
      id: 'native-evm',
      label: 'ETH Base -> USDC Arbitrum',
      sourceChainId: 8453,
      destinationChainId: 42161,
      inputToken: '0x0000000000000000000000000000000000000000',
      outputToken: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      amount: '0.0006',
      inputDecimals: 18,
    };
    const row = {
      intentHash: INTENT_HASH,
      publishTxHash: '0xpublish',
      sourcePortal: `0x${'aa'.repeat(32)}`,
      withdrawalVerified: false,
      sourceWithdrawalVerified: false,
    };
    const chain = {
      id: 8453n,
      type: ChainType.EVM,
    };
    const status = { fulfilled: true, fulfillmentTxHash: '0xsettlement' };

    await (
      service as unknown as {
        verifyWithdrawal: (...args: unknown[]) => Promise<void>;
      }
    ).verifyWithdrawal(pair, row, chain, status, {}, '[1/1]');

    expect(withdrawalVerifier.verify).toHaveBeenCalledWith(
      chain,
      INTENT_HASH,
      '0xsettlement',
      pair.inputToken,
      '0xpublish',
      600_000_000_000_000n,
      row.sourcePortal
    );
    expect(row).toMatchObject({ withdrawalVerified: false });
  });

  it('marks an atomic local swap successful only after minimum output reaches the recipient', async () => {
    const { service, deliveryVerifier } = makeService(jest.fn());
    deliveryVerifier.verify.mockResolvedValue({
      deliveredAmount: 836_134n,
      recipient: SVM_ACTOR,
    });
    const pair = {
      id: 'local-native',
      label: 'USDC Solana -> native SOL',
      sourceChainId: 1399811149,
      destinationChainId: 1399811149,
      inputToken: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      outputToken: '11111111111111111111111111111111',
      amount: '0.1',
      path: 'any-to-any' as const,
    };
    const row = {
      recipient: SVM_ACTOR,
      fulfillmentTxHash: 'svm-settlement',
      minimumDestinationAmount: '794559',
      withdrawalVerified: true,
      deliveryVerified: false,
    };
    const chain = {
      id: 1399811149n,
      type: ChainType.SVM,
      nativeCurrency: { name: 'Solana', symbol: 'SOL', decimals: 9 },
    };

    await (
      service as unknown as {
        verifyLocalDelivery: (...args: unknown[]) => Promise<void>;
      }
    ).verifyLocalDelivery(pair, row, chain, '[1/1]');

    expect(deliveryVerifier.verify).toHaveBeenCalledWith(
      chain,
      'svm-settlement',
      pair.outputToken,
      SVM_ACTOR
    );
    expect(row).toMatchObject({
      phase: 'SUCCEEDED',
      deliveryVerified: true,
      deliveredAmount: '836134',
      deliveredAmountHuman: '0.000836134',
    });
  });

  it('fails an atomic local swap when recipient delivery is below the quote minimum', async () => {
    const { service, deliveryVerifier } = makeService(jest.fn());
    deliveryVerifier.verify.mockResolvedValue({
      deliveredAmount: 794_558n,
      recipient: SVM_ACTOR,
    });
    const pair = {
      label: 'USDC Solana -> native SOL',
      sourceChainId: 1399811149,
      destinationChainId: 1399811149,
      inputToken: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      outputToken: '11111111111111111111111111111111',
      amount: '0.1',
    };
    const row = {
      recipient: SVM_ACTOR,
      fulfillmentTxHash: 'svm-settlement',
      minimumDestinationAmount: '794559',
      withdrawalVerified: true,
      deliveryVerified: false,
    };
    const chain = {
      id: 1399811149n,
      type: ChainType.SVM,
      nativeCurrency: { name: 'Solana', symbol: 'SOL', decimals: 9 },
    };

    await (
      service as unknown as {
        verifyLocalDelivery: (...args: unknown[]) => Promise<void>;
      }
    ).verifyLocalDelivery(pair, row, chain, '[1/1]');

    expect(row).toMatchObject({
      phase: 'DELIVERY_MISMATCH',
      deliveryVerified: false,
      error: 'delivered amount 794558 below quote minimum 794559',
    });
  });

  it('polls both withdrawal and recipient delivery before completing a local swap', async () => {
    const { service, statusService, withdrawalVerifier, deliveryVerifier, gasService } =
      makeService(jest.fn(), { [ChainType.SVM]: SVM_KEY });
    statusService.getStatus.mockResolvedValue({
      fulfilled: true,
      fulfillmentTxHash: 'svm-settlement',
    });
    gasService.getTxTimestamp.mockResolvedValue(undefined);
    gasService.getSettlementGas.mockResolvedValue({
      raw: '285000',
      native: '0.000285',
      symbol: 'SOL',
    });
    withdrawalVerifier.verify.mockResolvedValue({
      withdrawnAmount: 100_000n,
      claimant: SVM_ACTOR,
      claimedMarkerPresent: true,
    });
    deliveryVerifier.verify.mockResolvedValue({
      deliveredAmount: 794_558n,
      recipient: SVM_ADDRESS,
    });
    const pair = {
      label: 'USDC Solana -> native SOL',
      sourceChainId: 1399811149,
      destinationChainId: 1399811149,
      inputToken: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      outputToken: '11111111111111111111111111111111',
      amount: '0.1',
    };
    const row = {
      intentHash: INTENT_HASH,
      recipient: SVM_ADDRESS,
      minimumDestinationAmount: '794559',
      fulfilled: false,
      proven: false,
      withdrawn: false,
      withdrawalVerified: false,
      deliveryVerified: false,
    };

    await (
      service as unknown as {
        pollPair: (...args: unknown[]) => Promise<void>;
      }
    ).pollPair(pair, row, {}, 1, 0, 1);

    expect(withdrawalVerifier.verify).toHaveBeenCalled();
    expect(deliveryVerifier.verify).toHaveBeenCalled();
    expect(row).toMatchObject({
      fulfilled: true,
      withdrawalVerified: true,
      deliveryVerified: false,
      phase: 'DELIVERY_MISMATCH',
      error: 'delivered amount 794558 below quote minimum 794559',
    });
  });

  it('stops polling when Yellow records a permanent parent source-leg failure', async () => {
    const { service, statusService, yellowLifecycle } = makeService(jest.fn());
    statusService.getStatus.mockResolvedValue({ fulfilled: false });
    yellowLifecycle.getSnapshot.mockResolvedValue({
      parent: {
        status: 'FAILED',
        lastError: {
          errorCode: 'EVM_REVERT_EMPTY',
          message: 'EVM transaction reverted without available revert data.',
        },
      },
    });

    const outcome = await (
      service as unknown as {
        pollUntilFulfilledOrFailed: (...args: unknown[]) => Promise<unknown>;
      }
    ).pollUntilFulfilledOrFailed(
      INTENT_HASH,
      'quote-failed-parent',
      { id: 8453n, type: ChainType.EVM },
      1,
      undefined,
      1
    );

    expect(outcome).toEqual({
      sourceFailure: 'EVM_REVERT_EMPTY: EVM transaction reverted without available revert data.',
    });
  });

  it('marks success only after the promoted child reward reaches the kernel', async () => {
    const { service, yellowLifecycle, withdrawalVerifier, normalizer } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
    });
    const kernel = '0x00000000000000000000000000000000000000b2';
    const childIntentHash = `0x${'33'.repeat(32)}`;
    normalizer.denormalize.mockReturnValue('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      promotedChild: {
        bucket: {
          index: 0,
          intentHash: childIntentHash,
          rewardAmount: '1000000',
          expectedDestinationOutput: '5000000',
        },
        intent: {
          intentHash: childIntentHash,
          reward: {
            nativeAmount: '0',
            tokens: [
              {
                token: `0x${'00'.repeat(12)}833589fcd6edb6e08f4c7c32d4f71b54bda02913`,
                amount: '1000000',
              },
            ],
          },
          fulfilledEvent: { txHash: 'svm-fulfillment' },
          provenEvent: { txHash: '0xproof' },
          withdrawnEvent: { txHash: '0xwithdrawal' },
        },
      },
    });
    withdrawalVerifier.verify.mockResolvedValue({
      withdrawnAmount: 1_000_000n,
      claimant: kernel,
    });

    const report = await service.reconcile('tests/fixtures/matrix-a2a-reconcile-report.json');

    expect(withdrawalVerifier.verify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 8453n, type: ChainType.EVM }),
      childIntentHash,
      '0xwithdrawal',
      '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      undefined,
      1_000_000n,
      undefined
    );
    expect(report.rows[0]).toMatchObject({
      phase: 'SUCCEEDED',
      childIntentHash,
      deliveryVerified: true,
      proven: true,
      withdrawn: true,
      withdrawalVerified: true,
      claimant: kernel,
      expectedClaimant: kernel,
    });
  });

  it('accepts the LocalProver claimant for a flash-settled local burn leg', async () => {
    const { service, yellowLifecycle, withdrawalVerifier, normalizer } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
    });
    const localProver = '0xeC00008537c1F26E739486BCFCC818d81234d5aD';
    const childIntentHash = `0x${'5f'.repeat(32)}`;
    normalizer.denormalize.mockReturnValue('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      promotedChild: {
        bucket: { index: 0, intentHash: childIntentHash, rewardAmount: '1000000' },
        intent: {
          intentHash: childIntentHash,
          status: 'WITHDRAWN',
          flags: ['STITCHED_LOCAL_INTENT'],
          route: { source: '8453', destination: '8453' },
          reward: {
            nativeAmount: '0',
            tokens: [
              {
                token: `0x${'00'.repeat(12)}833589fcd6edb6e08f4c7c32d4f71b54bda02913`,
                amount: '1000000',
              },
            ],
          },
          burnEvent: { txHash: '0x1e5006fc', chainId: '8453' },
          fulfilledEvent: { txHash: 'BX45Ux1Zmint', chainId: '1399811149' },
          withdrawnEvent: { txHash: '0x1e5006fc', chainId: '8453' },
        },
      },
    });
    withdrawalVerifier.verify.mockResolvedValue({
      withdrawnAmount: 1_000_000n,
      claimant: localProver,
    });

    const report = await service.reconcile('tests/fixtures/matrix-a2a-reconcile-report.json');

    expect(withdrawalVerifier.verify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 8453n, type: ChainType.EVM }),
      childIntentHash,
      '0x1e5006fc',
      '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      undefined,
      1_000_000n,
      undefined
    );
    expect(report.rows[0]).toMatchObject({
      phase: 'SUCCEEDED',
      childIntentHash,
      proven: true,
      withdrawn: true,
      withdrawalVerified: true,
      claimant: localProver,
      claimantRole: 'local-prover',
    });
    expect(report.rows[0].expectedClaimant).toBeUndefined();
    expect(report.aggregate.succeeded).toBe(1);
  });

  const stitchedDestinationLeg = {
    intentHash: `0x${'34'.repeat(32)}`,
    status: 'WITHDRAWN',
    flags: ['STITCHED_DESTINATION_SWAP'],
    route: {
      source: '1399811149',
      destination: '1399811149',
      portal: `0x${'ee'.repeat(32)}`,
      tokens: [{ token: 'So11111111111111111111111111111111111111112', amount: '1900000000' }],
    },
    reward: { nativeAmount: '0', tokens: [{ token: `0x${'11'.repeat(32)}`, amount: '985000' }] },
    fulfilledEvent: { txHash: 'CfulfilAndWithdrawSig', chainId: '1399811149' },
    withdrawnEvent: { txHash: 'CfulfilAndWithdrawSig', chainId: '1399811149' },
  };
  const stitchedBurnLeg = {
    intentHash: `0x${'c1'.repeat(32)}`,
    status: 'WITHDRAWN',
    flags: ['STITCHED_LOCAL_INTENT'],
    route: { source: '8453', destination: '8453' },
    reward: {
      nativeAmount: '0',
      tokens: [
        {
          token: `0x${'00'.repeat(12)}4200000000000000000000000000000000000006`,
          amount: '400000000000000',
        },
      ],
    },
    burnEvent: { txHash: '0xf04af6b0', chainId: '8453' },
    fulfilledEvent: { txHash: 'CfulfilAndWithdrawSig', chainId: '1399811149' },
    withdrawnEvent: { txHash: '0xf04af6b0', chainId: '8453' },
  };

  it('verifies both stitched legs: burn leg on the source chain, leg C on Solana', async () => {
    const { service, yellowLifecycle, withdrawalVerifier, normalizer } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
      [ChainType.SVM]: SVM_KEY,
    });
    const localProver = '0xeC00008537c1F26E739486BCFCC818d81234d5aD';
    const solanaProver = '3GbfLLfRChvu9zxq6qi1vcaath2MfWxamUyG7xN3bY2s';
    normalizer.denormalize
      .mockReturnValueOnce('0x4200000000000000000000000000000000000006')
      .mockReturnValueOnce('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      promotedChild: {
        bucket: {
          index: 0,
          intentHash: stitchedBurnLeg.intentHash,
          rewardAmount: '400000000000000',
        },
        intent: stitchedBurnLeg,
        destinationLeg: stitchedDestinationLeg,
      },
    });
    withdrawalVerifier.verify
      .mockResolvedValueOnce({ withdrawnAmount: 400_000_000_000_000n, claimant: localProver })
      .mockResolvedValueOnce({
        withdrawnAmount: 985_000n,
        claimant: solanaProver,
        claimedMarkerPresent: true,
      });

    const report = await service.reconcile('tests/fixtures/matrix-a2a-reconcile-report.json');

    expect(withdrawalVerifier.verify).toHaveBeenCalledTimes(2);
    expect(withdrawalVerifier.verify).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 8453n, type: ChainType.EVM }),
      stitchedBurnLeg.intentHash,
      '0xf04af6b0',
      '0x4200000000000000000000000000000000000006',
      undefined,
      400_000_000_000_000n,
      undefined
    );
    expect(withdrawalVerifier.verify).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 1399811149n, type: ChainType.SVM }),
      stitchedDestinationLeg.intentHash,
      'CfulfilAndWithdrawSig',
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      undefined,
      985_000n,
      `0x${'ee'.repeat(32)}`
    );
    expect(report.rows[0]).toMatchObject({
      phase: 'SUCCEEDED',
      childIntentHash: stitchedBurnLeg.intentHash,
      burnTxHash: '0xf04af6b0',
      destinationIntentHash: stitchedDestinationLeg.intentHash,
      destinationClaimant: solanaProver,
      claimant: localProver,
      claimantRole: 'local-prover',
      withdrawalVerified: true,
    });
    expect(report.aggregate.succeeded).toBe(1);
  });

  it('verifies delivery from leg C withdrawal tx when C never recorded a fulfilledEvent', async () => {
    const { service, yellowLifecycle, withdrawalVerifier, deliveryVerifier, normalizer } =
      makeService(jest.fn(), { [ChainType.EVM]: EVM_KEY, [ChainType.SVM]: SVM_KEY });
    const WITHDRAW_ONLY_SIG =
      '5ZiBCDGeCSjKbUXJYtMDL8y2UAbDHudznayXEQbviRumCMbtsPBRQU3BeMGEpSoAN2aUo4srydiMLEDTr5QKqhq4';
    const solanaProver = '3GbfLLfRChvu9zxq6qi1vcaath2MfWxamUyG7xN3bY2s';
    const { fulfilledEvent: _absent, ...withdrawOnlyC } = {
      ...stitchedDestinationLeg,
      withdrawnEvent: { txHash: WITHDRAW_ONLY_SIG, chainId: '1399811149' },
    };
    normalizer.denormalize
      .mockReturnValueOnce('0x4200000000000000000000000000000000000006')
      .mockReturnValueOnce('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      minimumDestinationAmount: '1800000000',
      promotedChild: {
        bucket: {
          index: 0,
          intentHash: stitchedBurnLeg.intentHash,
          rewardAmount: '400000000000000',
        },
        intent: { ...stitchedBurnLeg, fulfilledEvent: withdrawOnlyC.withdrawnEvent },
        destinationLeg: withdrawOnlyC,
      },
    });
    deliveryVerifier.verify.mockResolvedValue({
      deliveredAmount: 1_900_000_000n,
      recipient: SVM_ACTOR,
    });
    withdrawalVerifier.verify
      .mockResolvedValueOnce({
        withdrawnAmount: 400_000_000_000_000n,
        claimant: '0xeC00008537c1F26E739486BCFCC818d81234d5aD',
      })
      .mockResolvedValueOnce({
        withdrawnAmount: 985_000n,
        claimant: solanaProver,
        claimedMarkerPresent: true,
      });

    const report = await service.reconcile(
      'tests/fixtures/matrix-a2a-reconcile-report-undelivered.json'
    );

    expect(deliveryVerifier.verify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1399811149n, type: ChainType.SVM }),
      WITHDRAW_ONLY_SIG,
      '11111111111111111111111111111111',
      SVM_ACTOR
    );
    expect(withdrawalVerifier.verify).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 1399811149n, type: ChainType.SVM }),
      stitchedDestinationLeg.intentHash,
      WITHDRAW_ONLY_SIG,
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      undefined,
      985_000n,
      `0x${'ee'.repeat(32)}`
    );
    expect(report.rows[0]).toMatchObject({
      phase: 'SUCCEEDED',
      deliveryVerified: true,
      fulfillmentTxHash: WITHDRAW_ONLY_SIG,
      deliveredAmount: '1900000000',
      burnTxHash: '0xf04af6b0',
      destinationIntentHash: stitchedDestinationLeg.intentHash,
      destinationClaimant: solanaProver,
      withdrawalVerified: true,
    });
    expect(report.aggregate.delivered).toBe(1);
    expect(report.aggregate.succeeded).toBe(1);
  });

  it('keeps a stitched row pending until leg C is withdrawn on the destination chain', async () => {
    const { service, yellowLifecycle, withdrawalVerifier, normalizer } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
      [ChainType.SVM]: SVM_KEY,
    });
    normalizer.denormalize.mockReturnValue('0x4200000000000000000000000000000000000006');
    const { fulfilledEvent: _f, withdrawnEvent: _w, ...fundedLegC } = stitchedDestinationLeg;
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      promotedChild: {
        bucket: {
          index: 0,
          intentHash: stitchedBurnLeg.intentHash,
          rewardAmount: '400000000000000',
        },
        intent: { ...stitchedBurnLeg, fulfilledEvent: undefined },
        destinationLeg: { ...fundedLegC, status: 'FUNDED' },
      },
    });
    withdrawalVerifier.verify.mockResolvedValue({
      withdrawnAmount: 400_000_000_000_000n,
      claimant: '0xeC00008537c1F26E739486BCFCC818d81234d5aD',
    });

    const report = await service.reconcile('tests/fixtures/matrix-a2a-reconcile-report.json');

    expect(withdrawalVerifier.verify).toHaveBeenCalledTimes(1);
    expect(report.rows[0]).toMatchObject({
      phase: 'WITHDRAWAL_PENDING',
      childIntentHash: stitchedBurnLeg.intentHash,
      burnTxHash: '0xf04af6b0',
      destinationIntentHash: stitchedDestinationLeg.intentHash,
      withdrawalVerified: false,
    });
    expect(report.rows[0].destinationClaimant).toBeUndefined();
    expect(report.aggregate.succeeded).toBe(0);
  });

  it('still rejects a foreign claimant on a cross-chain child', async () => {
    const { service, yellowLifecycle, withdrawalVerifier, normalizer } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
    });
    const childIntentHash = `0x${'66'.repeat(32)}`;
    normalizer.denormalize.mockReturnValue('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      promotedChild: {
        bucket: { index: 0, intentHash: childIntentHash, rewardAmount: '1000000' },
        intent: {
          intentHash: childIntentHash,
          status: 'WITHDRAWN',
          route: { source: '8453', destination: '1399811149' },
          reward: {
            nativeAmount: '0',
            tokens: [
              {
                token: `0x${'00'.repeat(12)}833589fcd6edb6e08f4c7c32d4f71b54bda02913`,
                amount: '1000000',
              },
            ],
          },
          fulfilledEvent: { txHash: 'svm-fulfillment', chainId: '1399811149' },
          provenEvent: { txHash: '0xproof' },
          withdrawnEvent: { txHash: '0xwithdrawal', chainId: '8453' },
        },
      },
    });
    withdrawalVerifier.verify.mockResolvedValue({
      withdrawnAmount: 1_000_000n,
      claimant: '0xeC00008537c1F26E739486BCFCC818d81234d5aD',
    });

    const report = await service.reconcile('tests/fixtures/matrix-a2a-reconcile-report.json');

    expect(report.rows[0]).toMatchObject({
      phase: 'WITHDRAWAL_MISMATCH',
      childIntentHash,
      withdrawalVerified: false,
      error:
        'claimant 0xeC00008537c1F26E739486BCFCC818d81234d5aD != ' +
        'expectedClaimant 0x00000000000000000000000000000000000000b2',
    });
    expect(report.rows[0].claimantRole).toBeUndefined();
    expect(report.aggregate.succeeded).toBe(0);
  });

  it('keeps a delivered child pending withdrawal until its withdrawnEvent lands', async () => {
    const { service, yellowLifecycle, withdrawalVerifier } = makeService(jest.fn(), {
      [ChainType.EVM]: EVM_KEY,
    });
    const childIntentHash = `0x${'44'.repeat(32)}`;
    yellowLifecycle.getSnapshot.mockResolvedValue({
      quoteID: 'quote-reconcile',
      parentIntentHash: INTENT_HASH,
      promotedChild: {
        bucket: { index: 0, intentHash: childIntentHash, rewardAmount: '1000000' },
        intent: {
          intentHash: childIntentHash,
          status: 'PROVEN',
          fulfilledEvent: { txHash: 'svm-fulfillment' },
          provenEvent: { txHash: '0xproof' },
        },
      },
    });

    const report = await service.reconcile('tests/fixtures/matrix-a2a-reconcile-report.json');

    expect(withdrawalVerifier.verify).not.toHaveBeenCalled();
    expect(report.rows[0]).toMatchObject({
      phase: 'WITHDRAWAL_PENDING',
      childIntentHash,
      proven: true,
      withdrawn: false,
      withdrawalVerified: false,
    });
    expect(report.aggregate.succeeded).toBe(0);
  });
});
