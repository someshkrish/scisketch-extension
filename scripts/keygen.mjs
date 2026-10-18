// Makes the dev signing key that gives the unpacked extension a STABLE id.
// OAuth needs that: the redirect address https://<id>.chromiumapp.org/cb must be registered on the server.
// Run once. The private half stays in .dev-key/ (git-ignored); the public half goes into the manifest.
import { generateKeyPairSync, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';

const dir = new URL('../.dev-key/', import.meta.url);
if (existsSync(new URL('public.b64', dir))) {
  console.log('A dev key already exists in .dev-key/. Delete it first if you really want a new extension id.');
  process.exit(0);
}
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const der = publicKey.export({ type: 'spki', format: 'der' });
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('public.b64', dir), der.toString('base64'));
writeFileSync(new URL('private.pem', dir), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });

console.log(`extension id:  ${extensionId(der)}`);
console.log(`redirect URI:  https://${extensionId(der)}.chromiumapp.org/cb`);
console.log('\nGive the server that redirect URI (scisketch-server, in the .env used by docker compose):');
console.log(`OAUTH_EXTENSION_REDIRECT_URIS=https://${extensionId(der)}.chromiumapp.org/cb`);

// Chrome derives the id from the public key: first 16 bytes of its SHA-256, hex digits 0-f written as a-p.
export function extensionId(derKey) {
  const hex = createHash('sha256').update(derKey).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16))).join('');
}
