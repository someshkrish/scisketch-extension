// Development defaults, used by the tests and when this folder is loaded as-is.
// "npm run build" writes dist/lib/config.js from API_BASE / WEB_BASE and replaces this file there.
export const config = {
  clientId: 'scisketch-extension',
  apiBase: 'http://localhost:8080',
  issuer: 'http://localhost:8080',
  authorizationEndpoint: 'http://localhost:3000/oauth/authorize',
  tokenEndpoint: 'http://localhost:8080/oauth/token',
  revocationEndpoint: 'http://localhost:8080/oauth/revoke',
  mcpEndpoint: 'http://localhost:8080/mcp',
  notesUrl: 'http://localhost:3000/dashboard/notes',
  scope: 'profile:read notes:capture',
};
