import {
  isFlashSettledLeg,
  isLocalBurnLeg,
  selectChainerChild,
  selectPromotedChild,
  settlementEvent,
  YellowIntent,
  YellowLifecycleService,
} from '@/matrix/yellow-lifecycle.service';

const CHILD_0 = `0x${'10'.repeat(32)}`;
const CHILD_1 = `0x${'20'.repeat(32)}`;

describe('selectPromotedChild', () => {
  const buckets = [
    { index: 0, intentHash: CHILD_0, rewardAmount: '100', expectedDestinationOutput: '80' },
    { index: 1, intentHash: CHILD_1, rewardAmount: '110', expectedDestinationOutput: '88' },
  ];

  it('returns the bucket child promoted by an EVM funded event', () => {
    const result = selectPromotedChild(buckets, [
      { intentHash: CHILD_0, status: 'CANDIDATE' },
      {
        intentHash: CHILD_1,
        status: 'FULFILLED',
        fundedEvent: { txHash: '0xfund' },
        fulfilledEvent: { txHash: '0xfulfill', chainId: '1399811149' },
      },
    ]);

    expect(result?.bucket).toEqual(buckets[1]);
    expect(result?.intent.intentHash).toBe(CHILD_1);
    expect(result?.intent.status).toBe('FULFILLED');
  });

  it('returns the bucket child promoted by an SVM selected event', () => {
    const result = selectPromotedChild(buckets, [
      {
        intentHash: CHILD_0,
        status: 'FUNDED',
        selectedEvent: { txHash: 'svm-fund', rewardAmount: '100' },
      },
      { intentHash: CHILD_1, status: 'CANDIDATE' },
    ]);

    expect(result?.intent.intentHash).toBe(CHILD_0);
    expect(result?.bucket.index).toBe(0);
  });

  it('returns null before any bucket is promoted', () => {
    expect(
      selectPromotedChild(buckets, [
        { intentHash: CHILD_0, status: 'CANDIDATE' },
        { intentHash: CHILD_1, status: 'CANDIDATE' },
      ])
    ).toBeNull();
  });
});

const PARENT = `0x${'aa'.repeat(32)}`;
const CHILD = `0x${'bb'.repeat(32)}`;
const LEG_C = `0x${'cc'.repeat(32)}`;

const parentIntent: YellowIntent = {
  intentHash: PARENT,
  status: 'FULFILLED',
  route: { source: '1399811149', destination: '1399811149' },
  fulfilledEvent: { txHash: 'parent-fulfill' },
};

const adoptedChild: YellowIntent = {
  intentHash: CHILD,
  status: 'FUNDED',
  flags: ['ANY_TO_ANY'],
  parentIntent: { parentLocalIntentHash: PARENT },
  route: {
    source: '1399811149',
    destination: '8453',
    tokens: [{ token: '0xusdc', amount: '985000' }],
  },
  reward: { nativeAmount: '0', tokens: [{ token: 'usdc-mint', amount: '1000000' }] },
  chainedEvent: { txHash: 'chain-sig', chainId: '1399811149' },
  fulfilledEvent: { txHash: '0xfulfill', chainId: '8453' },
};

const staticLegC: YellowIntent = {
  intentHash: LEG_C,
  status: 'CANDIDATE',
  flags: ['ANY_TO_ANY', 'STITCHED_DESTINATION_SWAP'],
  parentIntent: { parentLocalIntentHash: PARENT },
};

describe('isLocalBurnLeg', () => {
  it('detects a leg whose route destination is its own source chain', () => {
    expect(
      isLocalBurnLeg({ intentHash: CHILD, route: { source: '8453', destination: '8453' } })
    ).toBe(true);
    expect(
      isLocalBurnLeg({ intentHash: CHILD, sourceChainId: 8453, route: { destination: '8453' } })
    ).toBe(true);
  });

  it('detects the solver-built stitched local intent by flag', () => {
    expect(isLocalBurnLeg({ intentHash: CHILD, flags: ['STITCHED_LOCAL_INTENT'] })).toBe(true);
  });

  it('rejects a real cross-chain child', () => {
    expect(isLocalBurnLeg(adoptedChild)).toBe(false);
  });
});

describe('settlementEvent', () => {
  it('prefers fulfilledEvent when recorded', () => {
    expect(settlementEvent(adoptedChild)).toBe(adoptedChild.fulfilledEvent);
  });

  it('falls back to withdrawnEvent only for a local leg (withdrawal-first replay)', () => {
    const local: YellowIntent = {
      intentHash: LEG_C,
      route: { source: '1399811149', destination: '1399811149' },
      withdrawnEvent: { txHash: '5ZiBCD', chainId: '1399811149' },
    };
    expect(settlementEvent(local)).toEqual({ txHash: '5ZiBCD', chainId: '1399811149' });
    expect(
      settlementEvent({ ...local, route: { source: '8453', destination: '1399811149' } })
    ).toBeUndefined();
  });
});

describe('isFlashSettledLeg', () => {
  it('is true for any local leg', () => {
    expect(isFlashSettledLeg({ intentHash: CHILD, flags: ['STITCHED_LOCAL_INTENT'] })).toBe(true);
  });

  it('is true when the settlement tx (burn or fulfil) is also the withdrawal tx', () => {
    expect(
      isFlashSettledLeg({
        intentHash: CHILD,
        route: { source: '8453', destination: '10' },
        burnEvent: { txHash: '0xABC' },
        fulfilledEvent: { txHash: 'mint-signature' },
        withdrawnEvent: { txHash: '0xabc' },
      })
    ).toBe(true);
    expect(
      isFlashSettledLeg({
        intentHash: CHILD,
        route: { source: '8453', destination: '10' },
        fulfilledEvent: { txHash: '0xsame' },
        withdrawnEvent: { txHash: '0xsame' },
      })
    ).toBe(true);
  });

  it('is false for a cross-chain child withdrawn in its own transaction', () => {
    expect(
      isFlashSettledLeg({
        ...adoptedChild,
        provenEvent: { txHash: '0xproof' },
        withdrawnEvent: { txHash: '0xwithdrawal' },
      })
    ).toBe(false);
    expect(isFlashSettledLeg(adoptedChild)).toBe(false);
  });
});

describe('selectChainerChild', () => {
  it('locates the adopted child by parentLocalIntentHash, ignoring case', () => {
    const result = selectChainerChild(PARENT.toUpperCase().replace('0X', '0x'), [
      parentIntent,
      adoptedChild,
      { intentHash: CHILD_0, parentIntent: { parentLocalIntentHash: CHILD_1 } },
    ]);

    expect(result?.intent).toBe(adoptedChild);
    expect(result?.bucket).toEqual({
      index: 0,
      intentHash: CHILD,
      rewardAmount: '1000000',
      destinationAmount: '985000',
      expectedDestinationOutput: '985000',
    });
  });

  it('never promotes the static stitched leg C', () => {
    expect(selectChainerChild(PARENT, [parentIntent, staticLegC])).toBeNull();
    expect(selectChainerChild(PARENT, [staticLegC, adoptedChild])?.intent.intentHash).toBe(CHILD);
  });

  it('prefers the child with lifecycle evidence when several are linked', () => {
    const pending: YellowIntent = {
      intentHash: CHILD_0,
      status: 'PENDING',
      parentIntent: { parentLocalIntentHash: PARENT },
    };
    const funded: YellowIntent = {
      ...pending,
      intentHash: CHILD_1,
      fundedEvent: { txHash: '0xf' },
    };

    expect(selectChainerChild(PARENT, [pending, funded])?.intent.intentHash).toBe(CHILD_1);
    expect(selectChainerChild(PARENT, [pending, funded, adoptedChild])?.intent.intentHash).toBe(
      CHILD
    );
    expect(selectChainerChild(PARENT, [pending])?.intent.intentHash).toBe(CHILD_0);
  });

  it('returns null when no adopted child is linked yet', () => {
    expect(selectChainerChild(PARENT, [parentIntent])).toBeNull();
  });
});

type Doc = object;

function valueAt(doc: Doc, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], doc);
}

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([path, expected]) => {
    const actual = valueAt(doc, path);
    if (expected && typeof expected === 'object' && '$in' in expected) {
      return (expected as { $in: unknown[] }).$in.includes(actual);
    }
    return actual === expected;
  });
}

interface FakeQuery {
  collection: string;
  filter: Doc;
}

function fakeDb(collections: Record<string, Doc[]>): { db: unknown; queries: FakeQuery[] } {
  const queries: FakeQuery[] = [];
  const db = {
    collection(name: string) {
      const docs = collections[name] ?? [];
      return {
        findOne: (filter: Doc): Promise<Doc | null> => {
          queries.push({ collection: name, filter });
          return Promise.resolve(docs.find(doc => matches(doc, filter)) ?? null);
        },
        find: (filter: Doc) => ({
          toArray: (): Promise<Doc[]> => {
            queries.push({ collection: name, filter });
            return Promise.resolve(docs.filter(doc => matches(doc, filter)));
          },
        }),
      };
    },
  };
  return { db, queries };
}

function serviceWith(db: unknown): YellowLifecycleService {
  const service = new YellowLifecycleService();
  (service as unknown as { getDb: () => Promise<unknown> }).getDb = () => Promise.resolve(db);
  return service;
}

describe('YellowLifecycleService.getSnapshot', () => {
  const chainerQuote = {
    quoteID: 'quote-chainer',
    intentHash: PARENT,
    destinationAmount: '990000',
    minimumDestinationAmount: '980000',
    finalDestinationChainID: 8453,
    chainer: { orderCommitment: '0xorder', localIntentHash: PARENT },
  };

  it('exposes the adopted chainer child through the promotedChild shape', async () => {
    const { db, queries } = fakeDb({
      quotes: [chainerQuote],
      intents: [parentIntent, staticLegC, adoptedChild],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot).toEqual({
      quoteID: 'quote-chainer',
      parentIntentHash: PARENT,
      parent: parentIntent,
      promotedChild: {
        bucket: {
          index: 0,
          intentHash: CHILD,
          rewardAmount: '1000000',
          destinationAmount: '985000',
          expectedDestinationOutput: '985000',
        },
        intent: adoptedChild,
      },
      minimumDestinationAmount: '980000',
      destinationAmount: '990000',
      finalDestinationChainID: 8453,
    });
    expect(queries).toContainEqual({
      collection: 'intents',
      filter: { 'parentIntent.parentLocalIntentHash': { $in: [PARENT] } },
    });
    expect(queries.map(query => query.collection)).not.toContain('chainer-child-legs');
    expect(queries.map(query => query.collection)).not.toContain('intent-hooks');
  });

  const burnLegChild: YellowIntent = {
    intentHash: CHILD,
    status: 'WITHDRAWN',
    flags: ['ANY_TO_ANY', 'STITCHED_LOCAL_INTENT'],
    parentIntent: { parentLocalIntentHash: PARENT },
    route: {
      source: '8453',
      destination: '8453',
      tokens: [{ token: '0xusdc', amount: '985000' }],
    },
    reward: { nativeAmount: '0', tokens: [{ token: '0xweth', amount: '400000000000000' }] },
    fulfilledEvent: { txHash: '0x1e5006fc', chainId: '8453', blockNumber: '100' },
    provenEvent: { txHash: '0x1e5006fc' },
    withdrawnEvent: { txHash: '0xwithdraw', chainId: '8453' },
  };
  const MINT_SIGNATURE =
    'BX45Ux1ZQVk2x3dNBDgkpdgXVdsWcGPqFBjj3NPK2BR3JuscJRx7YXgoXh2FonQqa8nUT3mHVyfKHnzmStNtH2j';
  const completedCctpHook = {
    intentHash: CHILD,
    hooks: [
      {
        type: 'CCTP',
        params: {
          destinationDomain: 5,
          mintRecipient: `0x${'ab'.repeat(32)}`,
          mintRecipientOwner: `0x${'cd'.repeat(32)}`,
        },
        status: 'COMPLETED',
        processedAt: new Date('2026-09-24T00:00:00Z'),
        result: {
          messageHash: '0xmsg',
          attestation: '0xatt',
          receiveMessageTxHash: MINT_SIGNATURE,
          cctpDestinationChainId: 1399811149,
          alreadyProcessed: false,
        },
      },
    ],
  };

  it('delivers a stitched burn-leg child through its completed CCTP mint', async () => {
    const stitchedQuote = { ...chainerQuote, finalDestinationChainID: 1399811149 };
    const { db, queries } = fakeDb({
      quotes: [stitchedQuote],
      intents: [parentIntent, burnLegChild],
      'intent-hooks': [completedCctpHook],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    const { fulfilledEvent: burnEvent, ...burnLegRest } = burnLegChild;
    expect(snapshot.promotedChild).toEqual({
      bucket: {
        index: 0,
        intentHash: CHILD,
        rewardAmount: '400000000000000',
        destinationAmount: '985000',
        expectedDestinationOutput: '985000',
      },
      intent: {
        ...burnLegRest,
        burnEvent,
        fulfilledEvent: {
          txHash: MINT_SIGNATURE,
          chainId: '1399811149',
          timestamp: new Date('2026-09-24T00:00:00Z'),
        },
      },
    });
    expect(snapshot.promotedChild?.intent.withdrawnEvent?.txHash).toBe('0xwithdraw');
    expect(queries).toContainEqual({
      collection: 'intent-hooks',
      filter: { intentHash: { $in: [CHILD] } },
    });
  });

  const destinationLegC: YellowIntent = {
    intentHash: LEG_C,
    status: 'WITHDRAWN',
    flags: ['STITCHED_DESTINATION_SWAP'],
    parentIntent: { parentLocalIntentHash: PARENT },
    route: {
      source: '1399811149',
      destination: '1399811149',
      portal: `0x${'ee'.repeat(32)}`,
      tokens: [{ token: 'So11111111111111111111111111111111111111112', amount: '1900000000' }],
    },
    reward: { nativeAmount: '0', tokens: [{ token: 'usdc-mint', amount: '985000' }] },
    fundedEvent: { txHash: MINT_SIGNATURE, chainId: '1399811149' },
    fulfilledEvent: { txHash: 'CfulfilAndWithdrawSig', chainId: '1399811149' },
    withdrawnEvent: { txHash: 'CfulfilAndWithdrawSig', chainId: '1399811149' },
  };
  const relationHook = {
    type: 'RELATION',
    params: { associatedIntentHash: LEG_C, sourceChainId: 8453 },
    status: 'COMPLETED',
  };

  it('delivers through leg C when the stitched corridor has a destination leg', async () => {
    const { db } = fakeDb({
      quotes: [{ ...chainerQuote, finalDestinationChainID: 1399811149 }],
      intents: [parentIntent, destinationLegC, burnLegChild],
      'intent-hooks': [{ ...completedCctpHook, hooks: [...completedCctpHook.hooks, relationHook] }],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    const { fulfilledEvent: burnEvent, ...burnLegRest } = burnLegChild;
    expect(snapshot.promotedChild).toEqual({
      bucket: {
        index: 0,
        intentHash: CHILD,
        rewardAmount: '400000000000000',
        destinationAmount: '1900000000',
        expectedDestinationOutput: '1900000000',
      },
      intent: { ...burnLegRest, burnEvent, fulfilledEvent: destinationLegC.fulfilledEvent },
      destinationLeg: destinationLegC,
    });
    expect(snapshot.promotedChild?.intent.withdrawnEvent?.txHash).toBe('0xwithdraw');
  });

  it('uses leg C withdrawnEvent as the delivery tx when fulfilledEvent was never recorded', async () => {
    const WITHDRAW_ONLY_SIG =
      '5ZiBCDGeCSjKbUXJYtMDL8y2UAbDHudznayXEQbviRumCMbtsPBRQU3BeMGEpSoAN2aUo4srydiMLEDTr5QKqhq4';
    const { fulfilledEvent: _absent, ...withdrawOnlyC } = {
      ...destinationLegC,
      withdrawnEvent: { txHash: WITHDRAW_ONLY_SIG, chainId: '1399811149' },
    };
    const { db } = fakeDb({
      quotes: [chainerQuote],
      intents: [parentIntent, burnLegChild, withdrawOnlyC],
      'intent-hooks': [completedCctpHook],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild?.intent.fulfilledEvent).toEqual({
      txHash: WITHDRAW_ONLY_SIG,
      chainId: '1399811149',
    });
    expect(snapshot.promotedChild?.destinationLeg).toEqual(withdrawOnlyC);
    expect(snapshot.promotedChild?.intent.burnEvent?.txHash).toBe('0x1e5006fc');
  });

  it('treats a withdrawn-only local plain parent as delivered by its withdrawal tx', async () => {
    const localQuote = { ...plainQuote, sourceChainID: 1399811149, destinationChainID: 1399811149 };
    const withdrawnOnly: YellowIntent = {
      intentHash: PARENT,
      status: 'WITHDRAWN',
      route: {
        source: '1399811149',
        destination: '1399811149',
        tokens: [{ token: 'wsol', amount: '7' }],
      },
      reward: { nativeAmount: '0', tokens: [{ token: 'usdc-mint', amount: '9' }] },
      withdrawnEvent: { txHash: 'localFlashSig', chainId: '1399811149' },
    };
    const { db } = fakeDb({ quotes: [localQuote], intents: [withdrawnOnly] });

    const snapshot = await serviceWith(db).getSnapshot('quote-plain');

    expect(snapshot.promotedChild?.intent).toEqual({
      ...withdrawnOnly,
      fulfilledEvent: withdrawnOnly.withdrawnEvent,
    });
  });

  it('keeps a stitched corridor pending while leg C is still a candidate', async () => {
    const { db } = fakeDb({
      quotes: [chainerQuote],
      intents: [parentIntent, burnLegChild, staticLegC],
      'intent-hooks': [completedCctpHook],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild?.intent.intentHash).toBe(CHILD);
    expect(snapshot.promotedChild?.intent.fulfilledEvent).toBeUndefined();
    expect(snapshot.promotedChild?.intent.burnEvent?.txHash).toBe('0x1e5006fc');
    expect(snapshot.promotedChild?.destinationLeg).toEqual(staticLegC);
  });

  it('finds leg C through the burn leg RELATION hook when its parent link is missing', async () => {
    const { parentIntent: _link, ...unlinkedC } = destinationLegC;
    const { db, queries } = fakeDb({
      quotes: [chainerQuote],
      intents: [parentIntent, burnLegChild, unlinkedC],
      'intent-hooks': [{ ...completedCctpHook, hooks: [...completedCctpHook.hooks, relationHook] }],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild?.destinationLeg).toEqual(unlinkedC);
    expect(snapshot.promotedChild?.intent.fulfilledEvent?.txHash).toBe('CfulfilAndWithdrawSig');
    expect(queries).toContainEqual({
      collection: 'intents',
      filter: { intentHash: { $in: [LEG_C] } },
    });
  });

  it('keeps a burn-leg child pending while its CCTP hook has not completed', async () => {
    const pendingHook = {
      intentHash: CHILD,
      hooks: [{ type: 'CCTP', params: {}, status: 'PROCESSING' }],
    };
    const { db } = fakeDb({
      quotes: [chainerQuote],
      intents: [parentIntent, burnLegChild],
      'intent-hooks': [pendingHook],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild?.intent.intentHash).toBe(CHILD);
    expect(snapshot.promotedChild?.intent.fulfilledEvent).toBeUndefined();
    expect(snapshot.promotedChild?.intent.burnEvent?.txHash).toBe('0x1e5006fc');
    expect(snapshot.promotedChild?.intent.withdrawnEvent?.txHash).toBe('0xwithdraw');
  });

  it('leaves a local child without any CCTP hook untouched', async () => {
    const { db } = fakeDb({
      quotes: [chainerQuote],
      intents: [parentIntent, burnLegChild],
      'intent-hooks': [{ intentHash: CHILD, hooks: [{ type: 'RELATION', status: 'PENDING' }] }],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild?.intent).toEqual(burnLegChild);
  });

  it('finds a lowercase-stored child link for a mixed-case parent hash', async () => {
    const mixedCase = `0x${'Aa'.repeat(32)}`;
    const { db } = fakeDb({
      quotes: [{ ...chainerQuote, intentHash: mixedCase }],
      intents: [{ ...adoptedChild, parentIntent: { parentLocalIntentHash: PARENT } }],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.parentIntentHash).toBe(mixedCase);
    expect(snapshot.promotedChild?.intent.intentHash).toBe(CHILD);
  });

  it('returns a pending snapshot while the chainer child is not adopted yet', async () => {
    const { db } = fakeDb({ quotes: [chainerQuote], intents: [parentIntent, staticLegC] });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild).toBeNull();
    expect(snapshot.parent).toEqual(parentIntent);
    expect(snapshot.parentIntentHash).toBe(PARENT);
  });

  it('treats an EVM quote with an off-quote child-leg commitment as chainer pending', async () => {
    const { chainer: _chainer, ...evmQuote } = chainerQuote;
    const { db, queries } = fakeDb({
      quotes: [evmQuote],
      intents: [parentIntent],
      'chainer-child-legs': [{ localIntentHash: PARENT, sourceChainId: '8453' }],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-chainer');

    expect(snapshot.promotedChild).toBeNull();
    expect(queries).toContainEqual({
      collection: 'chainer-child-legs',
      filter: { localIntentHash: { $in: [PARENT] } },
    });
  });

  const plainQuote = {
    quoteID: 'quote-plain',
    intentHash: PARENT,
    sourceChainID: 8453,
    destinationChainID: 10,
    finalDestinationChainID: 10,
    destinationAmount: '500000000000000',
    minimumDestinationAmount: '490000000000000',
  };
  const plainFulfilledParent: YellowIntent = {
    intentHash: PARENT,
    status: 'FULFILLED',
    route: {
      source: '8453',
      destination: '10',
      tokens: [{ token: '0xweth', amount: '495000000000000' }],
    },
    reward: { nativeAmount: '0', tokens: [{ token: '0xusdc', amount: '1000000' }] },
    fulfilledEvent: { txHash: '0x3dcc', chainId: '10' },
    provenEvent: { txHash: '0xproof' },
  };

  it('treats a withdrawn plain cross-chain parent as the delivered intent', async () => {
    const withdrawn: YellowIntent = {
      ...plainFulfilledParent,
      status: 'WITHDRAWN',
      withdrawnEvent: { txHash: '0x6691', chainId: '8453' },
    };
    const { db, queries } = fakeDb({ quotes: [plainQuote], intents: [withdrawn] });

    const snapshot = await serviceWith(db).getSnapshot('quote-plain');

    expect(snapshot.parent).toEqual(withdrawn);
    expect(snapshot.promotedChild).toEqual({
      bucket: {
        index: 0,
        intentHash: PARENT,
        rewardAmount: '1000000',
        destinationAmount: '495000000000000',
        expectedDestinationOutput: '495000000000000',
      },
      intent: withdrawn,
    });
    expect(snapshot.promotedChild?.intent.fulfilledEvent?.txHash).toBe('0x3dcc');
    expect(snapshot.promotedChild?.intent.withdrawnEvent?.txHash).toBe('0x6691');
    expect(queries.map(query => query.collection)).toContain('chainer-child-legs');
  });

  it('keeps a fulfilled but unwithdrawn plain parent delivered with withdrawal pending', async () => {
    const { db } = fakeDb({ quotes: [plainQuote], intents: [plainFulfilledParent] });

    const snapshot = await serviceWith(db).getSnapshot('quote-plain');

    expect(snapshot.promotedChild?.intent).toEqual(plainFulfilledParent);
    expect(snapshot.promotedChild?.intent.fulfilledEvent).toBeDefined();
    expect(snapshot.promotedChild?.intent.withdrawnEvent).toBeUndefined();
  });

  it('returns a pending snapshot for a plain cross-chain parent that is not fulfilled yet', async () => {
    const funded: YellowIntent = {
      intentHash: PARENT,
      status: 'FUNDED',
      route: { source: '8453' },
    };
    const { db } = fakeDb({ quotes: [plainQuote], intents: [funded] });

    const snapshot = await serviceWith(db).getSnapshot('quote-plain');

    expect(snapshot.parent).toEqual(funded);
    expect(snapshot.promotedChild).toBeNull();
  });

  it('never falls back to the plain parent while a chainer child is still pending', async () => {
    const fulfilledLocalParent: YellowIntent = { ...parentIntent, status: 'FULFILLED' };
    const { chainer: _chainer, ...evmQuote } = chainerQuote;
    const withSubdoc = fakeDb({ quotes: [chainerQuote], intents: [fulfilledLocalParent] });
    const withLegs = fakeDb({
      quotes: [evmQuote],
      intents: [fulfilledLocalParent],
      'chainer-child-legs': [{ localIntentHash: PARENT }],
    });

    expect(
      (await serviceWith(withSubdoc.db).getSnapshot('quote-chainer')).promotedChild
    ).toBeNull();
    expect((await serviceWith(withLegs.db).getSnapshot('quote-chainer')).promotedChild).toBeNull();
  });

  it('rejects an unfulfilled local quote that is neither bucketed nor chainer', async () => {
    const localQuote = { ...plainQuote, sourceChainID: 8453, destinationChainID: 8453 };
    const unfulfilled: YellowIntent = {
      intentHash: PARENT,
      status: 'FUNDED',
      route: { source: '8453', destination: '8453' },
    };
    const { db } = fakeDb({ quotes: [localQuote], intents: [unfulfilled] });

    await expect(serviceWith(db).getSnapshot('quote-plain')).rejects.toThrow(
      'Yellow quote quote-plain is neither a bucketed Any-to-Any, a Chainer, nor a cross-chain intent quote'
    );
  });

  it('keeps the bucketed Any-to-Any path reading candidates from the quote', async () => {
    const buckets = [
      { index: 0, intentHash: CHILD_0, rewardAmount: '100', expectedDestinationOutput: '80' },
      { index: 1, intentHash: CHILD_1, rewardAmount: '110', expectedDestinationOutput: '88' },
    ];
    const promoted: YellowIntent = {
      intentHash: CHILD_1,
      status: 'FULFILLED',
      parentIntent: { parentLocalIntentHash: PARENT, bucketIndex: 1 },
      fundedEvent: { txHash: '0xfund' },
      fulfilledEvent: { txHash: '0xfulfill' },
    };
    const { db, queries } = fakeDb({
      quotes: [
        {
          quoteID: 'quote-bucketed',
          intentHash: PARENT,
          minimumDestinationAmount: '80',
          anyToAny: { buckets },
        },
      ],
      intents: [
        parentIntent,
        {
          intentHash: CHILD_0,
          status: 'CANDIDATE',
          parentIntent: { parentLocalIntentHash: PARENT },
        },
        promoted,
        adoptedChild,
      ],
    });

    const snapshot = await serviceWith(db).getSnapshot('quote-bucketed');

    expect(snapshot).toEqual({
      quoteID: 'quote-bucketed',
      parentIntentHash: PARENT,
      parent: parentIntent,
      promotedChild: { bucket: buckets[1], intent: promoted },
      minimumDestinationAmount: '80',
      destinationAmount: undefined,
      finalDestinationChainID: undefined,
    });
    expect(queries).toContainEqual({
      collection: 'intents',
      filter: { intentHash: { $in: [CHILD_0, CHILD_1] } },
    });
    expect(queries.map(query => query.collection)).not.toContain('chainer-child-legs');
    expect(queries.some(query => 'parentIntent.parentLocalIntentHash' in query.filter)).toBe(false);
  });
});
