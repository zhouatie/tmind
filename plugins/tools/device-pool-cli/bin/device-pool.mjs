#!/usr/bin/env node
import { main } from '../src/core.mjs';

main(process.argv.slice(2))
  .then((code) => {
    process.exit(typeof code === 'number' ? code : 0);
  })
  .catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
