import { QuoteHttpError, QuoteService } from '@/quote/quote.service';

const REQUEST = {
  source: 8453n,
  destination: 42161n,
  amount: 300_000_000_000_000n,
  funder: '0x000000000000000000000000000000000000dEaD',
  recipient: '0x000000000000000000000000000000000000dEaD',
  routeToken: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  rewardToken: '0x0000000000000000000000000000000000000000',
};

function service(endpoint: { url: string; type: string; apiKey?: string }): QuoteService {
  const config = {
    getQuoteEndpoint: jest.fn(() => endpoint),
    getDappId: jest.fn(() => 'a2a-production-matrix'),
    isDebug: jest.fn(() => false),
  };
  const display = { log: jest.fn() };
  return new QuoteService(config as never, display as never);
}

describe('QuoteService diagnostics', () => {
  afterEach(() => jest.restoreAllMocks());

  it('preserves HTTP status, response body, and latency on quote failure', async () => {
    const body = {
      message: 'Source-swap routes from this chain are temporarily unavailable.',
      statusCode: 400,
    };
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: jest.fn().mockResolvedValue(body),
    } as unknown as Response);

    const result = service({
      url: 'https://solver-yellow.eco.com/api/v2/quote/reverse',
      type: 'solver-v2',
    }).getQuote(REQUEST);

    await expect(result).rejects.toMatchObject({
      name: 'QuoteHttpError',
      status: 400,
      body,
    });
    await expect(result).rejects.toHaveProperty('elapsedMs', expect.any(Number));
    await expect(result).rejects.toBeInstanceOf(QuoteHttpError);
  });

  it('returns latency and solver identity for a gateway quote', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue({
        data: [
          {
            quoteID: 'quote-1',
            solverID: 'yellow',
            quoteData: {
              contracts: {
                sourcePortal: '0x0000000000000000000000000000000000000001',
                destinationPortal: '0x0000000000000000000000000000000000000002',
                prover: '0x0000000000000000000000000000000000000003',
              },
              quoteResponse: {
                encodedRoute: '0x01',
                deadline: 1,
                destinationAmount: '1',
                minimumDestinationAmount: '0',
                destinationChainID: 42161,
              },
            },
          },
        ],
      }),
    } as unknown as Response);

    const quote = await service({ url: 'https://api.eco.com/quotes', type: 'gateway' }).getQuote(
      REQUEST
    );

    expect(quote.solverId).toBe('yellow');
    expect(quote.quoteId).toBe('quote-1');
    expect(quote.minimumDestinationAmount).toBe('0');
    expect(quote.elapsedMs).toEqual(expect.any(Number));
  });

  it('uses the source funder as refund recipient for a cross-VM quote', async () => {
    const destinationRecipient = '3vvcFp6rUuTrrYK7SSqQKeYYiwvZXWmMnmgLfXDKgAu6';
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: jest.fn().mockResolvedValue({ message: 'stop after request' }),
    } as unknown as Response);

    await expect(
      service({
        url: 'https://solver-yellow.eco.com/api/v2/quote/reverse',
        type: 'solver-v2',
      }).getQuote({ ...REQUEST, recipient: destinationRecipient })
    ).rejects.toBeInstanceOf(QuoteHttpError);

    const request = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(request.body)) as {
      quoteRequest: { funder: string; refundRecipient: string; recipient: string };
    };
    expect(body.quoteRequest).toMatchObject({
      funder: REQUEST.funder,
      refundRecipient: REQUEST.funder,
      recipient: destinationRecipient,
    });
  });

  it('maps the collapsed v1 request and preserves the response', async () => {
    const raw = {
      id: 'quote:v1-test',
      source: { chainId: 8453, amount: REQUEST.amount.toString() },
      destination: { chainId: 42161, amount: '290000000', minAmountOut: '287100000' },
      solver: { id: '0x0000000000000000000000000000000000000004' },
      expiresAt: 1_800_000_000,
      execution: {
        encodedRoute: '0x01',
        intent: {
          route: {
            deadline: 1_800_000_100,
            portal: '0x0000000000000000000000000000000000000001',
          },
          reward: {
            deadline: 1_800_000_200,
            prover: '0x0000000000000000000000000000000000000003',
          },
        },
      },
    };
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(raw),
    } as unknown as Response);

    const quote = await service({
      url: 'https://api.stag.eco.com/v1/quotes',
      type: 'v1',
      apiKey: 'test-only',
    }).getQuote({ ...REQUEST, slippageBps: 100 });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      swapType: 'exact-in',
      source: {
        chainId: 8453,
        token: REQUEST.rewardToken,
        amount: REQUEST.amount.toString(),
      },
      destination: {
        chainId: 42161,
        token: REQUEST.routeToken,
        recipient: REQUEST.recipient,
      },
      funder: REQUEST.funder,
      refundRecipient: REQUEST.funder,
      slippage: 0.01,
      dappId: 'a2a-production-matrix',
    });
    expect(init.headers).toMatchObject({ 'x-api-key': 'test-only' });
    expect(quote).toMatchObject({
      quoteId: 'quote:v1-test',
      solverId: raw.solver.id,
      destinationAmount: '290000000',
      minimumDestinationAmount: '287100000',
      deadline: 1_800_000_200,
      rawResponse: raw,
    });
  });
});
