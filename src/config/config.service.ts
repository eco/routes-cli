import { Injectable } from '@nestjs/common';
import { ConfigService as NestConfigService } from '@nestjs/config';

import { Hex } from 'viem';

import { ChainType } from '@/shared/types';

@Injectable()
export class ConfigService {
  constructor(private readonly config: NestConfigService) {}

  getEvmPrivateKey(): Hex | undefined {
    return this.config.get<Hex>('EVM_PRIVATE_KEY');
  }

  getTvmPrivateKey(): string | undefined {
    return this.config.get<string>('TVM_PRIVATE_KEY');
  }

  getSvmPrivateKey(): string | undefined {
    return this.config.get<string>('SVM_PRIVATE_KEY');
  }

  getKeyForChainType(chainType: ChainType): string | undefined {
    switch (chainType) {
      case ChainType.EVM:
        return this.getEvmPrivateKey();
      case ChainType.TVM:
        return this.getTvmPrivateKey();
      case ChainType.SVM:
        return this.getSvmPrivateKey();
    }
  }

  getRpcUrl(chainType: ChainType, variant: 'primary' | 'fallback' = 'primary'): string | undefined {
    const map: Record<ChainType, Record<'primary' | 'fallback', string>> = {
      [ChainType.EVM]: {
        primary: '',
        fallback: '',
      },
      [ChainType.TVM]: {
        primary: this.config.get<string>('TVM_RPC_URL') ?? 'https://api.trongrid.io',
        fallback: this.config.get<string>('TVM_RPC_URL_2') ?? 'https://tron.publicnode.com',
      },
      [ChainType.SVM]: {
        primary: this.config.get<string>('SVM_RPC_URL') ?? 'https://api.mainnet-beta.solana.com',
        fallback: this.config.get<string>('SVM_RPC_URL_2') ?? 'https://solana.publicnode.com',
      },
    };
    return map[chainType][variant] || undefined;
  }

  getQuoteEndpoint(): {
    url: string;
    type: 'solver-v2' | 'custom-solver-v2' | 'gateway' | 'v1' | 'custom' | 'production';
    apiKey?: string;
  } {
    // One key for every endpoint type: API_KEY is sent as `x-api-key` whether
    // the quote goes to a solver, a custom URL, the gateway or production.
    // QUOTES_API_KEY stays as a fallback so existing .env files keep working.
    const apiKey = this.config.get<string>('API_KEY') ?? this.config.get<string>('QUOTES_API_KEY');

    const solverUrl = this.config.get<string>('SOLVER_URL');
    if (solverUrl) {
      // No `/api` prefix: SOLVER_URL points at the slug-based gateway route
      // (e.g. https://api.stag.eco.com/solver), which already carries it.
      return { url: `${solverUrl}/v2/quote/reverse`, type: 'solver-v2', apiKey };
    }
    // An explicitly-set quotes URL takes priority over the gateway, so you can
    // point at e.g. the production swap service while API_GATEWAY_URL stays on
    // pre-production. The response shape (single vs gateway array) is detected
    // in QuoteService, so a swap endpoint works under this 'custom' type too.
    const endpointUrl = this.config.get<string>('QUOTES_ENDPOINT_URL');
    if (endpointUrl) {
      if (new URL(endpointUrl).pathname.replace(/\/+$/, '') === '/v1/quotes') {
        return { url: endpointUrl, type: 'v1', apiKey };
      }
      // QUOTES_ENDPOINT_URL can point at a solver-v2 route reached through a
      // slug-based API Gateway (SOLVER_URL's hardcoded /api/v2/quote/reverse
      // suffix doesn't fit that URL shape) — QUOTES_ENDPOINT_SOLVER_SHAPE=true
      // opts into solver-v2 request shape (string chain IDs, quoteID,
      // intentExecutionTypes) for that case.
      const solverShape = this.config.get<boolean>('QUOTES_ENDPOINT_SOLVER_SHAPE');
      return { url: endpointUrl, type: solverShape ? 'custom-solver-v2' : 'custom', apiKey };
    }
    const gatewayUrl = this.config.get<string>('API_GATEWAY_URL');
    if (gatewayUrl) {
      return { url: gatewayUrl, type: 'gateway', apiKey };
    }
    return {
      url: 'https://quotes.eco.com/api/v3/quotes/single',
      type: 'production',
      apiKey,
    };
  }

  getDeadlineOffsetSeconds(): number {
    return this.config.get<number>('DEADLINE_OFFSET_SECONDS') ?? 9000;
  }

  getDappId(): string {
    return this.config.get<string>('DAPP_ID') ?? 'eco-routes-cli';
  }

  getChainsEnv(): 'production' | 'development' {
    return this.config.get<'production' | 'development'>('NODE_CHAINS_ENV') ?? 'production';
  }

  isDebug(): boolean {
    return !!this.config.get('DEBUG');
  }

  getDefaultSource(): string | undefined {
    return this.config.get<string>('DEFAULT_SOURCE');
  }

  getDefaultDestination(): string | undefined {
    return this.config.get<string>('DEFAULT_DESTINATION');
  }

  getDefaultRouteToken(): string | undefined {
    return this.config.get<string>('DEFAULT_ROUTE_TOKEN');
  }

  getDefaultRewardToken(): string | undefined {
    return this.config.get<string>('DEFAULT_REWARD_TOKEN');
  }

  getDefaultRewardAmount(): string | undefined {
    return this.config.get<string>('DEFAULT_REWARD_AMOUNT');
  }

  getSkipPublishConfirm(): boolean {
    return this.config.get<boolean>('SKIP_PUBLISH_CONFIRM') ?? false;
  }
}
