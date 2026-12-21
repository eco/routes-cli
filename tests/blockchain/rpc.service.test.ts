import { ConfigService as NestConfigService } from '@nestjs/config';

import { ChainRegistryService } from '@/blockchain/chain-registry.service';
import { RAW_CHAIN_CONFIGS } from '@/blockchain/chains.config';
import { ChainsService } from '@/blockchain/chains.service';
import { EvmPublisher } from '@/blockchain/evm/evm.publisher';
import { PublisherFactory } from '@/blockchain/publisher-factory.service';
import { RpcService } from '@/blockchain/rpc.service';
import { ConfigService } from '@/config/config.service';
import { EnvSchema } from '@/config/validation/env.schema';
import { ChainConfig, ChainType } from '@/shared/types';

jest.mock('@/blockchain/evm/evm.publisher');

const hyperEvm = RAW_CHAIN_CONFIGS.find(chain => chain.id === 999n)! as ChainConfig;

function service(env: Record<string, string> = {}): RpcService {
  return new RpcService(new ConfigService(new NestConfigService(EnvSchema.parse(env))));
}

describe('RPC selection never silently uses public endpoints', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = {};
    jest.clearAllMocks();
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it.each(RAW_CHAIN_CONFIGS)('requires an operator endpoint for $name', raw => {
    expect(() => service().getUrl(raw as ChainConfig)).toThrow(/RPC.*configured/i);
  });

  it.each(RAW_CHAIN_CONFIGS)('rejects the catalog public endpoint for $name', raw => {
    const variable = raw.type === ChainType.EVM ? `EVM_RPC_URL_${raw.id}` : `${raw.type}_RPC_URL`;
    process.env[variable] = raw.rpcUrl;
    expect(() => service({ [variable]: raw.rpcUrl }).getUrl(raw as ChainConfig)).toThrow(
      /public RPC/i
    );
  });

  it('allows a keyed World Chain endpoint on the shared public-provider host', () => {
    const chain = RAW_CHAIN_CONFIGS.find(raw => raw.id === 480n)! as ChainConfig;
    process.env.EVM_RPC_URL_480 =
      'https://worldchain-mainnet.g.alchemy.com/v2/synthetic-private-key';
    expect(service().getUrl(chain)).toBe(process.env.EVM_RPC_URL_480);
  });

  it.each(['/public', '/v2/demo', '/v2/DEMO', '/v2/%64emo', '/v2/public', '/v2/%ZZ'])(
    'rejects a World Chain public or malformed provider path: %s',
    path => {
      const chain = RAW_CHAIN_CONFIGS.find(raw => raw.id === 480n)! as ChainConfig;
      process.env.EVM_RPC_URL_480 = `https://worldchain-mainnet.g.alchemy.com${path}`;
      expect(() => service().getUrl(chain)).toThrow(/public RPC/i);
    }
  );

  it('uses the configured HyperEVM endpoint instead of the catalog public default', () => {
    process.env.EVM_RPC_URL_999 = 'https://hyperevm.private.example/rpc';
    expect(service().getUrl(hyperEvm)).toBe('https://hyperevm.private.example/rpc');
  });

  it('blocks HyperEVM publisher construction before a network client exists', () => {
    const factory = new PublisherFactory(
      {} as ChainRegistryService,
      service(),
      {} as ChainsService
    );
    expect(() => factory.create(hyperEvm)).toThrow(/No RPC configured for HyperEVM/);
    expect(EvmPublisher).not.toHaveBeenCalled();
  });

  it('constructs the publisher with the operator endpoint', () => {
    process.env.EVM_RPC_URL_999 = 'https://hyperevm.private.example/rpc';
    const registry = {} as ChainRegistryService;
    const chains = {} as ChainsService;
    new PublisherFactory(registry, service(), chains).create(hyperEvm);
    expect(EvmPublisher).toHaveBeenCalledTimes(1);
    expect(EvmPublisher).toHaveBeenCalledWith(
      'https://hyperevm.private.example/rpc',
      registry,
      chains
    );
  });

  it.each([
    [ChainType.EVM, 'EVM_RPC_URL'],
    [ChainType.SVM, 'SVM_RPC_URL'],
    [ChainType.TVM, 'TVM_RPC_URL'],
  ])('uses an explicit private primary for %s', (type, variable) => {
    expect(
      service({ [variable]: 'https://dedicated.example/rpc' }).getUrl({ ...hyperEvm, type })
    ).toBe('https://dedicated.example/rpc');
  });

  it('prefers the per-chain endpoint over the EVM-wide endpoint', () => {
    process.env.EVM_RPC_URL_999 = 'https://hyperevm.private.example/rpc';
    expect(service({ EVM_RPC_URL: 'https://evm.private.example/rpc' }).getUrl(hyperEvm)).toBe(
      'https://hyperevm.private.example/rpc'
    );
  });

  it('rejects an empty per-chain value without falling back to the catalog', () => {
    process.env.EVM_RPC_URL_999 = '   ';
    expect(() => service().getUrl(hyperEvm)).toThrow(/RPC.*configured/i);
  });

  it('rejects known public RPCs even when explicitly configured', () => {
    process.env.EVM_RPC_URL_999 = hyperEvm.rpcUrl;
    expect(() => service().getUrl(hyperEvm)).toThrow(/public RPC/i);
  });

  it('rejects a public host with a trailing DNS dot or query', () => {
    const publicUrl = new URL(hyperEvm.rpcUrl);
    publicUrl.hostname += '.';
    publicUrl.search = '?key=synthetic-secret';
    process.env.EVM_RPC_URL_999 = publicUrl.toString();
    expect(() => service().getUrl(hyperEvm)).toThrow(/public RPC/i);
  });

  it('does not expose credentials in invalid endpoint errors', () => {
    process.env.EVM_RPC_URL_999 = 'not-a-url/secret-provider-key';
    try {
      service().getUrl(hyperEvm);
      throw new Error('endpoint was accepted');
    } catch (error) {
      expect(String(error)).toMatch(/invalid RPC/i);
      expect(String(error)).not.toContain('secret-provider-key');
    }
  });

  it.each([ChainType.EVM, ChainType.SVM, ChainType.TVM])(
    'does not create an implicit secondary endpoint for %s',
    type => {
      expect(service().getFallbackUrl({ ...hyperEvm, type })).toBeUndefined();
    }
  );

  it('retains an explicit private secondary endpoint', () => {
    expect(
      service({ SVM_RPC_URL_2: 'https://solana.private.example/rpc' }).getFallbackUrl({
        ...hyperEvm,
        type: ChainType.SVM,
      })
    ).toBe('https://solana.private.example/rpc');
  });

  it.each([
    ['EVM_RPC_URL_2', ChainType.EVM, hyperEvm.rpcUrl],
    ['TVM_RPC_URL_2', ChainType.TVM, 'https://tron.publicnode.com'],
    ['SVM_RPC_URL_2', ChainType.SVM, 'https://solana.publicnode.com'],
  ])('rejects an explicitly configured public secondary endpoint via %s', (variable, type, url) => {
    expect(() =>
      service({ [variable]: url }).getFallbackUrl({
        ...hyperEvm,
        type,
      })
    ).toThrow(/public RPC/i);
  });
});
