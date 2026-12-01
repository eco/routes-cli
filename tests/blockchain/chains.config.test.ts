import { RAW_CHAIN_CONFIGS } from '@/blockchain/chains.config';
import { TOKEN_CONFIGS } from '@/config/tokens.config';
import { ChainType } from '@/shared/types';

describe('production chain config', () => {
  it('registers Plasma mainnet as an EVM production chain', () => {
    const plasma = RAW_CHAIN_CONFIGS.find(chain => chain.id === 9745n);

    expect(plasma).toMatchObject({
      id: 9745n,
      name: 'Plasma',
      type: ChainType.EVM,
      env: 'production',
      rpcUrl: 'https://rpc.plasma.to',
      nativeCurrency: { name: 'Plasma', symbol: 'XPL', decimals: 18 },
    });
  });

  it('registers Monad mainnet as an EVM production chain', () => {
    const monad = RAW_CHAIN_CONFIGS.find(chain => chain.id === 143n);

    expect(monad).toMatchObject({
      id: 143n,
      name: 'Monad',
      type: ChainType.EVM,
      env: 'production',
      rpcUrl: 'https://rpc.monad.xyz',
      nativeCurrency: { name: 'Monad', symbol: 'MON', decimals: 18 },
    });
  });

  it('maps USDC on Monad', () => {
    expect(TOKEN_CONFIGS.USDC?.addresses['143']).toBeDefined();
  });

  it('maps AUSD on Monad', () => {
    expect(TOKEN_CONFIGS.AUSD?.addresses['143']).toBe(TOKEN_CONFIGS.AUSD?.addresses['8453']);
  });
});
