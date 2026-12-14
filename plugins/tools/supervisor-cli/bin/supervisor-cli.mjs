#!/usr/bin/env node
import { main } from '../src/core.mjs';

main(process.argv.slice(2)).then(
  (code) => {
    process.exit(typeof code === 'number' ? code : 0);
  },
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
);
