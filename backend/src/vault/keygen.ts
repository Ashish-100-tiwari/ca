/**
 * Prints the two secrets a deployment needs. Run once per environment:
 *
 *   npm run keygen
 *
 * CA_MASTER_KEY is the root of the credential vault. Losing it means every stored Gmail
 * app password and API key is unrecoverable and every tenant has to re-enter theirs.
 * Store it in the process environment or a secrets manager — never in the database it
 * protects, and never in the repository.
 */
import { randomBytes } from 'node:crypto';
import { generateKey } from './crypto.ts';

const masterKey = generateKey().toString('base64');
const apiToken = randomBytes(32).toString('base64url');

process.stdout.write(`# Generated secrets — put these in .env and back the master key up separately.
CA_MASTER_KEY=${masterKey}
INTERNAL_API_TOKEN=${apiToken}
`);

if (process.stdout.isTTY) {
  process.stderr.write(
    '\nRotating CA_MASTER_KEY later is a re-wrap of every tenant_data_keys row, not a\n' +
    'config change. Decide where this lives before you create the first tenant.\n',
  );
}
