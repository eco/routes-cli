import { Injectable, OnModuleDestroy } from '@nestjs/common';

import { Db, MongoClient } from 'mongodb';

export interface YellowBucket {
  index: number;
  intentHash: string;
  rewardAmount: string;
  destinationAmount?: string;
  /** Always present on a quote-time bucket; derived (and possibly absent) for a chainer child. */
  expectedDestinationOutput?: string;
}

export interface YellowLifecycleEvent {
  txHash?: string;
  chainId?: string;
  claimant?: string;
  rewardAmount?: string;
  blockNumber?: string;
  timestamp?: Date | string;
}

export interface YellowIntent {
  intentHash: string;
  quoteID?: string;
  status?: string;
  sourceChainId?: string | number;
  destination?: string | number;
  flags?: string[];
  /** Link written on every child (bucket rung or chainer child) to its LOCAL parent intent. */
  parentIntent?: { parentLocalIntentHash: string; bucketIndex?: number };
  route?: {
    source?: string | number;
    destination?: string | number;
    portal?: string;
    tokens?: Array<{ token: string; amount: string }>;
  };
  reward?: {
    nativeAmount?: string;
    tokens?: Array<{ token: string; amount: string }>;
  };
  /** Funded top-up C: the most the sponsor may deposit into the vault in the fill tx. */
  fulfillmentMetadata?: { fundedTopUp?: { gapCeilingUnits?: string } };
  fundedEvent?: YellowLifecycleEvent;
  selectedEvent?: YellowLifecycleEvent;
  /** SVM chainer funding evidence: the solver's own `chain` tx filled the child vault. */
  chainedEvent?: YellowLifecycleEvent;
  fulfilledEvent?: YellowLifecycleEvent;
  /** A stitched burn leg's own local fulfilment, kept when `fulfilledEvent` becomes the mint. */
  burnEvent?: YellowLifecycleEvent;
  provenEvent?: YellowLifecycleEvent;
  withdrawnEvent?: YellowLifecycleEvent;
  lastError?: unknown;
}

/** `intent-hooks` document: the post-hooks the solver runs after an intent's fulfilment. */
interface YellowIntentHooks {
  intentHash: string;
  hooks?: Array<{
    type: string;
    status?: string;
    processedAt?: Date | string;
    params?: { associatedIntentHash?: unknown };
    result?: { receiveMessageTxHash?: unknown; cctpDestinationChainId?: unknown };
  }>;
}

export interface PromotedChild {
  bucket: YellowBucket;
  intent: YellowIntent;
  /** Stitched leg C: the destination intent whose own flash fulfilment pays the recipient. */
  destinationLeg?: YellowIntent;
}

export interface YellowLifecycleSnapshot {
  quoteID: string;
  parentIntentHash: string;
  parent: YellowIntent | null;
  promotedChild: PromotedChild | null;
  minimumDestinationAmount?: string;
  destinationAmount?: string;
  finalDestinationChainID?: number;
}

interface YellowQuote {
  quoteID: string;
  intentHash: string;
  destinationAmount?: string;
  minimumDestinationAmount?: string;
  finalDestinationChainID?: number;
  sourceChainID?: number;
  destinationChainID?: number;
  anyToAny?: { buckets: YellowBucket[] };
  /** SVM chainer lane: the child has no hash at quote time, only the order it will come from. */
  chainer?: { orderCommitment: string; localIntentHash: string };
}

const INTENT_PROJECTION = {
  _id: 0,
  intentHash: 1,
  quoteID: 1,
  status: 1,
  sourceChainId: 1,
  destination: 1,
  flags: 1,
  parentIntent: 1,
  route: 1,
  reward: 1,
  fulfillmentMetadata: 1,
  fundedEvent: 1,
  selectedEvent: 1,
  chainedEvent: 1,
  fulfilledEvent: 1,
  provenEvent: 1,
  withdrawnEvent: 1,
  lastError: 1,
};

const STITCHED_DESTINATION_SWAP_FLAG = 'STITCHED_DESTINATION_SWAP';
const STITCHED_LOCAL_INTENT_FLAG = 'STITCHED_LOCAL_INTENT';
const CCTP_HOOK_TYPE = 'CCTP';
const RELATION_HOOK_TYPE = 'RELATION';
const COMPLETED_HOOK_STATUS = 'COMPLETED';

export function selectPromotedChild(
  buckets: YellowBucket[],
  intents: YellowIntent[]
): PromotedChild | null {
  for (const intent of intents) {
    if (!intent.fundedEvent && !intent.selectedEvent) continue;
    const bucket = buckets.find(candidate => candidate.intentHash === intent.intentHash);
    if (bucket) return { bucket, intent };
  }
  return null;
}

/**
 * A stitched chainer quote persists its static leg C at quote time as a CANDIDATE
 * linked to the same parent. It is never the child that delivers to the recipient.
 */
function isStaticChainerLeg(intent: YellowIntent): boolean {
  return (
    intent.status === 'CANDIDATE' || (intent.flags ?? []).includes(STITCHED_DESTINATION_SWAP_FLAG)
  );
}

function hasFundingEvidence(intent: YellowIntent): boolean {
  return Boolean(intent.fundedEvent || intent.selectedEvent || intent.chainedEvent);
}

function isChildOf(parentIntentHash: string, intent: YellowIntent): boolean {
  const link = intent.parentIntent?.parentLocalIntentHash;
  return typeof link === 'string' && link.toLowerCase() === parentIntentHash.toLowerCase();
}

/** Chainer children and plain intents have no quote-time bucket; derive the shape from the intent. */
function intentBucket(intent: YellowIntent): YellowBucket {
  const destinationAmount = intent.route?.tokens?.[0]?.amount;
  return {
    index: 0,
    intentHash: intent.intentHash,
    rewardAmount: intent.reward?.tokens?.[0]?.amount ?? intent.reward?.nativeAmount ?? '0',
    destinationAmount,
    expectedDestinationOutput: destinationAmount,
  };
}

/**
 * A chainer child only exists in `intents` once the solver adopted it from the
 * parent's chain tx, so its presence (linked by parentLocalIntentHash) is the
 * promotion signal the bucketed lane reads from funded/selected events.
 */
export function selectChainerChild(
  parentIntentHash: string,
  intents: YellowIntent[]
): PromotedChild | null {
  const children = intents.filter(
    intent => isChildOf(parentIntentHash, intent) && !isStaticChainerLeg(intent)
  );
  const intent =
    children.find(child => settlementEvent(child)) ??
    children.find(hasFundingEvidence) ??
    children[0];
  if (!intent) return null;
  return { bucket: intentBucket(intent), intent };
}

/** A plain cross-chain quote has no child: the parent itself delivers on the destination chain. */
function isPlainCrossChainQuote(quote: YellowQuote, parent: YellowIntent | null): boolean {
  const source = quote.sourceChainID ?? parent?.route?.source;
  const destination = quote.destinationChainID ?? parent?.route?.destination;
  return (
    source !== undefined && destination !== undefined && String(source) !== String(destination)
  );
}

export function selectPlainIntent(parent: YellowIntent | null): PromotedChild | null {
  const fulfilledEvent = parent && settlementEvent(parent);
  if (!parent || !fulfilledEvent) return null;
  return { bucket: intentBucket(parent), intent: { ...parent, fulfilledEvent } };
}

/**
 * A stitched burn leg settles on its own chain (route destination == source); the
 * user's delivery is the CCTP mint the solver's post-hook relays on the real destination.
 */
export function isLocalBurnLeg(intent: YellowIntent): boolean {
  const source = intent.route?.source ?? intent.sourceChainId;
  const destination = intent.route?.destination;
  if (source !== undefined && destination !== undefined && String(source) === String(destination)) {
    return true;
  }
  return (intent.flags ?? []).includes(STITCHED_LOCAL_INTENT_FLAG);
}

/**
 * The tx that settled the leg. A flash-settled local leg is fulfilled and withdrawn in one
 * transaction and, under the solver's withdrawal-first replay, may record only `withdrawnEvent`.
 */
export function settlementEvent(intent: YellowIntent): YellowLifecycleEvent | undefined {
  if (intent.fulfilledEvent) return intent.fulfilledEvent;
  return isLocalBurnLeg(intent) ? intent.withdrawnEvent : undefined;
}

function isStitchedDestinationLeg(intent: YellowIntent): boolean {
  return (intent.flags ?? []).includes(STITCHED_DESTINATION_SWAP_FLAG);
}

/** Static leg C of a stitched quote, persisted at quote time under the same parent. */
export function selectDestinationLeg(
  parentIntentHash: string,
  intents: YellowIntent[]
): YellowIntent | null {
  return (
    intents.find(
      intent => isChildOf(parentIntentHash, intent) && isStitchedDestinationLeg(intent)
    ) ?? null
  );
}

/**
 * With a leg C the CCTP mint only funds C's vault; the recipient is paid by C's own
 * flash fulfilment on the destination chain. B keeps its reward and withdrawal for the
 * source-side check, its local fulfilment moves to `burnEvent`, and C rides along.
 */
export function withDestinationLegDelivery(
  burnLeg: PromotedChild,
  destinationLeg: YellowIntent
): PromotedChild {
  const { fulfilledEvent: _own, ...rest } = burnLeg.intent;
  const destinationAmount = destinationLeg.route?.tokens?.[0]?.amount;
  return {
    bucket: { ...burnLeg.bucket, destinationAmount, expectedDestinationOutput: destinationAmount },
    intent: {
      ...rest,
      burnEvent: settlementEvent(burnLeg.intent),
      fulfilledEvent: settlementEvent(destinationLeg),
    },
    destinationLeg,
  };
}

/**
 * A local leg fulfilled through the flash path is fulfilled and withdrawn in ONE
 * transaction, so its Portal claimant is the chain's LocalProver rather than the kernel.
 */
export function isFlashSettledLeg(intent: YellowIntent): boolean {
  if (isLocalBurnLeg(intent)) return true;
  const settlementTx = intent.burnEvent?.txHash ?? settlementEvent(intent)?.txHash;
  const withdrawalTx = intent.withdrawnEvent?.txHash;
  return (
    typeof settlementTx === 'string' &&
    typeof withdrawalTx === 'string' &&
    settlementTx.toLowerCase() === withdrawalTx.toLowerCase()
  );
}

/**
 * Swap the burn leg's local fulfilment for the destination mint recorded on its
 * CCTP hook (`hooks[].result.receiveMessageTxHash` / `cctpDestinationChainId`), or
 * leave it unfulfilled while the relay is pending. Without a CCTP hook the intent
 * is not a stitched leg and is returned unchanged.
 */
export function withCctpMintDelivery(
  delivering: PromotedChild,
  hooks: YellowIntentHooks | null
): PromotedChild {
  const mint = hooks?.hooks?.find(hook => hook.type === CCTP_HOOK_TYPE);
  if (!mint) return delivering;
  const { fulfilledEvent: _own, ...rest } = delivering.intent;
  const intent: YellowIntent = { ...rest, burnEvent: settlementEvent(delivering.intent) };
  const txHash = mint.result?.receiveMessageTxHash;
  if (mint.status !== COMPLETED_HOOK_STATUS || typeof txHash !== 'string') {
    return { bucket: delivering.bucket, intent };
  }
  const chainId = mint.result?.cctpDestinationChainId;
  return {
    bucket: delivering.bucket,
    intent: {
      ...intent,
      fulfilledEvent: {
        txHash,
        chainId: chainId === undefined ? undefined : String(chainId),
        timestamp: mint.processedAt,
      },
    },
  };
}

function hashVariants(hash: string): string[] {
  return [...new Set([hash, hash.toLowerCase()])];
}

@Injectable()
export class YellowLifecycleService implements OnModuleDestroy {
  private client?: MongoClient;

  async getSnapshot(quoteID: string): Promise<YellowLifecycleSnapshot> {
    const db = await this.getDb();
    const quote = await db.collection<YellowQuote>('quotes').findOne(
      { quoteID },
      {
        projection: {
          _id: 0,
          quoteID: 1,
          intentHash: 1,
          destinationAmount: 1,
          minimumDestinationAmount: 1,
          finalDestinationChainID: 1,
          sourceChainID: 1,
          destinationChainID: 1,
          'anyToAny.buckets.index': 1,
          'anyToAny.buckets.intentHash': 1,
          'anyToAny.buckets.rewardAmount': 1,
          'anyToAny.buckets.destinationAmount': 1,
          'anyToAny.buckets.expectedDestinationOutput': 1,
          'chainer.orderCommitment': 1,
          'chainer.localIntentHash': 1,
        },
      }
    );

    if (!quote) throw new Error(`Yellow quote not found: ${quoteID}`);
    if (!quote.intentHash) throw new Error(`Yellow quote ${quoteID} has no parent intent hash`);

    const intents = db.collection<YellowIntent>('intents');
    if (quote.anyToAny?.buckets.length) {
      const bucketHashes = quote.anyToAny.buckets.map(bucket => bucket.intentHash);
      const [parent, children] = await Promise.all([
        intents.findOne({ intentHash: quote.intentHash }, { projection: INTENT_PROJECTION }),
        intents
          .find({ intentHash: { $in: bucketHashes } }, { projection: INTENT_PROJECTION })
          .toArray(),
      ]);

      return {
        quoteID,
        parentIntentHash: quote.intentHash,
        parent,
        promotedChild: selectPromotedChild(quote.anyToAny.buckets, children),
        minimumDestinationAmount: quote.minimumDestinationAmount,
        destinationAmount: quote.destinationAmount,
        finalDestinationChainID: quote.finalDestinationChainID,
      };
    }

    const [parent, children] = await Promise.all([
      intents.findOne({ intentHash: quote.intentHash }, { projection: INTENT_PROJECTION }),
      intents
        .find(
          { 'parentIntent.parentLocalIntentHash': { $in: hashVariants(quote.intentHash) } },
          { projection: INTENT_PROJECTION }
        )
        .toArray(),
    ]);
    return {
      quoteID,
      parentIntentHash: quote.intentHash,
      parent,
      promotedChild: await this.resolveDeliveringIntent(db, quote, parent, children),
      minimumDestinationAmount: quote.minimumDestinationAmount,
      destinationAmount: quote.destinationAmount,
      finalDestinationChainID: quote.finalDestinationChainID,
    };
  }

  async waitForDeliveredChild(
    quoteID: string,
    timeoutMs: number,
    intervalMs = 2_000
  ): Promise<YellowLifecycleSnapshot> {
    const deadline = Date.now() + timeoutMs;
    let snapshot = await this.getSnapshot(quoteID);
    while (Date.now() < deadline) {
      if (snapshot.promotedChild?.intent.fulfilledEvent) return snapshot;
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      snapshot = await this.getSnapshot(quoteID);
    }
    return snapshot;
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.close();
  }

  /** Detection order: adopted chainer child, chainer still pending, plain parent, unknown. */
  private async resolveDeliveringIntent(
    db: Db,
    quote: YellowQuote,
    parent: YellowIntent | null,
    children: YellowIntent[]
  ): Promise<PromotedChild | null> {
    const chainerChild = selectChainerChild(quote.intentHash, children);
    if (chainerChild) {
      return this.withStitchedDelivery(db, chainerChild, quote.intentHash, children);
    }
    if (quote.chainer || (await this.hasChainerCommitment(db, quote.intentHash))) return null;
    if ((parent && settlementEvent(parent)) || isPlainCrossChainQuote(quote, parent)) {
      const plain = selectPlainIntent(parent);
      return plain && this.withStitchedDelivery(db, plain, quote.intentHash, children);
    }
    throw new Error(
      `Yellow quote ${quote.quoteID} is neither a bucketed Any-to-Any, a Chainer, ` +
        'nor a cross-chain intent quote'
    );
  }

  /** A local leg is a stitched burn leg: it delivers through leg C when one exists, else via the CCTP mint. */
  private async withStitchedDelivery(
    db: Db,
    delivering: PromotedChild,
    parentIntentHash: string,
    siblings: YellowIntent[]
  ): Promise<PromotedChild> {
    if (!isLocalBurnLeg(delivering.intent)) return delivering;
    const hooks = await db
      .collection<YellowIntentHooks>('intent-hooks')
      .findOne(
        { intentHash: { $in: hashVariants(delivering.intent.intentHash) } },
        { projection: { _id: 0, intentHash: 1, hooks: 1 } }
      );
    const destinationLeg =
      selectDestinationLeg(parentIntentHash, siblings) ?? (await this.findRelatedLeg(db, hooks));
    if (destinationLeg) return withDestinationLegDelivery(delivering, destinationLeg);
    return withCctpMintDelivery(delivering, hooks);
  }

  /** Fallback when leg C lost its parent link: the burn leg's RELATION hook names it. */
  private async findRelatedLeg(
    db: Db,
    hooks: YellowIntentHooks | null
  ): Promise<YellowIntent | null> {
    const relation = hooks?.hooks?.find(hook => hook.type === RELATION_HOOK_TYPE);
    const intentHash = relation?.params?.associatedIntentHash;
    if (typeof intentHash !== 'string') return null;
    return db
      .collection<YellowIntent>('intents')
      .findOne(
        { intentHash: { $in: hashVariants(intentHash) } },
        { projection: INTENT_PROJECTION }
      );
  }

  /** EVM chainer quotes record their commitment off the quote, in `chainer-child-legs`. */
  private async hasChainerCommitment(db: Db, localIntentHash: string): Promise<boolean> {
    const commitment = await db
      .collection('chainer-child-legs')
      .findOne(
        { localIntentHash: { $in: hashVariants(localIntentHash) } },
        { projection: { _id: 1 } }
      );
    return commitment !== null;
  }

  /**
   * The fill tx of a quote's funded top-up delivery vault C (flag `STITCHED_FUNDED_TOP_UP`), polled
   * until it lands or the timeout passes. Undefined when the quote has no C.
   */
  async waitForFundedTopUpDeliveryTx(
    quoteID: string,
    timeoutMs: number
  ): Promise<string | undefined> {
    if (!process.env.YELLOW_MONGODB_URI) return undefined;
    const intents = (await this.getDb()).collection<YellowIntent>('intents');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const c = await intents.findOne(
        { quoteID, flags: 'STITCHED_FUNDED_TOP_UP' },
        { projection: INTENT_PROJECTION }
      );
      if (!c) return undefined;
      const txHash = c.fulfilledEvent?.txHash;
      if (typeof txHash === 'string') return txHash;
      if (Date.now() > deadline) return undefined;
      await new Promise(resolve => setTimeout(resolve, 5_000));
    }
  }

  private async getDb(): Promise<Db> {
    const uri = process.env.YELLOW_MONGODB_URI;
    if (!uri) throw new Error('YELLOW_MONGODB_URI is required for settlement lifecycle checks');
    if (!this.client) {
      this.client = new MongoClient(uri);
      await this.client.connect();
    }
    return this.client.db(process.env.YELLOW_MONGODB_DB ?? 'ecosolver');
  }
}
