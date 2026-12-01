import { ConfigService } from '@/config/config.service';

function service(env: Record<string, unknown>): ConfigService {
  const nest = { get: jest.fn((key: string) => env[key]) };
  return new ConfigService(nest as never);
}

describe('ConfigService.getQuoteEndpoint', () => {
  it('sends API_KEY for solver-v2 quotes', () => {
    const endpoint = service({
      SOLVER_URL: 'https://solver.example.com',
      API_KEY: 'k1',
    }).getQuoteEndpoint();

    expect(endpoint).toMatchObject({
      url: 'https://solver.example.com/v2/quote/reverse',
      type: 'solver-v2',
      apiKey: 'k1',
    });
  });

  it('sends API_KEY for custom, gateway and production quotes', () => {
    expect(
      service({
        QUOTES_ENDPOINT_URL: 'https://quotes.example.com',
        API_KEY: 'k1',
      }).getQuoteEndpoint()
    ).toMatchObject({ type: 'custom', apiKey: 'k1' });
    expect(
      service({ API_GATEWAY_URL: 'https://gw.example.com', API_KEY: 'k1' }).getQuoteEndpoint()
    ).toMatchObject({ type: 'gateway', apiKey: 'k1' });
    expect(service({ API_KEY: 'k1' }).getQuoteEndpoint()).toMatchObject({
      type: 'production',
      apiKey: 'k1',
    });
  });

  it('falls back to QUOTES_API_KEY when API_KEY is unset', () => {
    expect(
      service({
        SOLVER_URL: 'https://solver.example.com',
        QUOTES_API_KEY: 'legacy',
      }).getQuoteEndpoint()
    ).toMatchObject({ apiKey: 'legacy' });
  });
});
