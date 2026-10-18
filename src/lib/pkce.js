// PKCE (RFC 7636), S256. The verifier never leaves the extension until the token request.

const toBase64Url = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

/** A random URL-safe string of about `bytes * 4 / 3` characters. */
export function randomString(bytes = 48) {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function s256(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}
