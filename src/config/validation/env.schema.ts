import { z } from 'zod';

export const EnvSchema = z.object({
  EVM_PRIVATE_KEY: z
    .string()
    .regex(/^0x[a-fA-F0-9]{64}$/)
    .optional(),
  TVM_PRIVATE_KEY: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional(),
  SVM_PRIVATE_KEY: z.string().min(1).optional(),

  TVM_RPC_URL: z.string().url().default('https://api.trongrid.io'),
  TVM_RPC_URL_2: z.string().url().default('https://tron.publicnode.com'),
  SVM_RPC_URL: z.string().url().default('https://api.mainnet-beta.solana.com'),
  SVM_RPC_URL_2: z.string().url().default('https://solana.publicnode.com'),

  SOLVER_URL: z.string().url().optional(),
  QUOTES_ENDPOINT_URL: z.string().url().optional(),
  QUOTES_API_KEY: z.string().min(1).optional(),
  // When QUOTES_ENDPOINT_URL points at a solver-v2 route reached through a
  // slug-based API Gateway (e.g. https://api.stag.eco.com/solver/v2/quote/reverse),
  // the request must use solver-v2 shape (string chain IDs, quoteID,
  // intentExecutionTypes) even though it isn't going through SOLVER_URL directly.
  QUOTES_ENDPOINT_SOLVER_SHAPE: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform(v => v === 'true' || v === '1'),
  API_GATEWAY_URL: z.string().url().optional(),
  // Sent as the `x-api-key` header on every quote request regardless of which
  // endpoint is selected (solver-v2, custom, gateway, production).
  API_KEY: z.string().min(1).optional(),

  // Signed x-eco-attribution-context/-signature headers so eco-quotes/eco-solver
  // resolve pricing under a specific customer's partner fee schedule instead of
  // `default`. Matches the shared HMAC secret used by both services (NOT
  // api-key-service's authzTagSigningSecret, which is a different secret).
  ATTRIBUTION_SIGNING_SECRET: z.string().min(1).optional(),
  ATTRIBUTION_CUSTOMER_ID: z.string().min(1).optional(),
  ATTRIBUTION_API_KEY_ID: z.string().min(1).optional(),
  ATTRIBUTION_APIGW_KEY_ID: z.string().min(1).optional(),

  NODE_CHAINS_ENV: z.enum(['production', 'development']).default('production'),
  DEBUG: z.string().optional(),

  DAPP_ID: z.string().default('eco-routes-cli'),
  DEADLINE_OFFSET_SECONDS: z.coerce.number().positive().default(9000),

  DEFAULT_SOURCE: z.string().min(1).optional(),
  DEFAULT_DESTINATION: z.string().min(1).optional(),
  DEFAULT_ROUTE_TOKEN: z.string().min(1).optional(),
  DEFAULT_REWARD_TOKEN: z.string().min(1).optional(),
  DEFAULT_REWARD_AMOUNT: z.string().min(1).optional(),
  SKIP_PUBLISH_CONFIRM: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform(v => v === 'true' || v === '1'),
});

export type EnvConfig = z.infer<typeof EnvSchema>;
