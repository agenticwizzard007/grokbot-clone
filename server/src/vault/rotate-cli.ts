/**
 * Rewrap every vault data key under the current VAULT_MASTER_KEY. Run after setting a new key with the old one in
 * VAULT_MASTER_KEYS_PREVIOUS:
 *   node --env-file=.env --import tsx server/src/vault/rotate-cli.ts     (development)
 *   node server/dist/vault/rotate-cli.js                                 (built image, e.g. fly ssh console)
 * DEKs are also rewrapped lazily on first use, so this only speeds up retiring the previous key.
 */
import { rotateVaultKeys } from './store.js';

const result = rotateVaultKeys();
console.log(`[vault] rewrapped ${result.rewrapped} data keys under ${result.current}; ${result.failed} could not be unwrapped.`);
if (result.failed) process.exitCode = 1;
