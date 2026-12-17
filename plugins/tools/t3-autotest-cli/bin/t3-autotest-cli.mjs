#!/usr/bin/env node
import { main } from '../src/core.mjs';

const exitCode = await main(process.argv.slice(2));
if (typeof exitCode === 'number' && exitCode !== 0) {
  process.exit(exitCode);
}
