#!/usr/bin/env node
// Must be the first import: chains.config.ts reads ALCHEMY_API_KEY at module-evaluation
// time (not lazily), so .env has to be loaded before AppModule's dependency graph pulls
// that file in — otherwise the ALCHEMY_API_KEY-derived RPC URLs silently fall back to
// viem's public defaults for the rest of the process lifetime.
import { CommandFactory } from 'nest-commander';

import 'dotenv/config';
import 'reflect-metadata';

import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const majorVersion = parseInt(process.version.slice(1).split('.')[0], 10);
  if (majorVersion < 18) {
    console.error(`Node.js >= 18 required. Current: ${process.version}`);
    process.exit(1);
  }

  const isVersion = process.argv.includes('--version') || process.argv.includes('-V');
  if (isVersion || process.argv.length <= 2) {
    const { logger } = await import('./utils/logger');
    logger.logo();

    if (isVersion) {
      const pkg = await import('../package.json');
      process.stdout.write(`${pkg.version}\n`);
      process.exit(0);
    }

    process.argv.push('--help');
  }

  await CommandFactory.run(AppModule, {
    logger: false,
    errorHandler: err => {
      if (err.message === '(outputHelp)') process.exit(0);
      console.error(err.message);
      if (process.env['DEBUG']) console.error(err.stack);
      process.exit(1);
    },
  });
}

void bootstrap();
