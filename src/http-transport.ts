import { createServer as createHttpServer, type Server } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './server.js';
import { credentialsStorage, type AuvikCredentials } from './credentials.js';
import { verifyS2sHeader, S2S_HEADER } from './s2s-verify.js';

// GDS fork (CHANGELOG.GDS.md): S2S enforcement is CONDITIONAL.
// - CONDUIT_S2S_SECRET set: enforced exactly as upstream (every /mcp request
//   needs a valid X-Gateway-S2S header; MCP_HTTP_HOST honored; AUTH_MODE
//   defaults to gateway, as the upstream image sets it).
// - CONDUIT_S2S_SECRET unset/empty: behaves like the pre-S2S images GDS runs
//   on kvm1, whose callers (n8n, the OpenAI tunnel-client) cannot sign
//   X-Gateway-S2S. No S2S check, MCP_HTTP_HOST honored (0.0.0.0 allowed; the
//   host publishes the port on loopback only), AUTH_MODE defaults to env.
//   One warning is logged at startup.
const NO_S2S_SECRET_WARNING =
  'WARNING: CONDUIT_S2S_SECRET is not set. X-Gateway-S2S is NOT checked on /mcp ' +
  '(GDS compatibility mode for callers that cannot sign it). ' +
  'Publish the port on loopback only, or set CONDUIT_S2S_SECRET to enforce gateway signing.';

const LOOPBACK_HOST = '127.0.0.1';

const S2S_UNAUTHORIZED = {
  error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
};

const GATEWAY_CREDENTIALS_UNAUTHORIZED = {
  jsonrpc: '2.0',
  error: {
    code: -32001,
    message: 'Unauthorized: missing required gateway credential headers x-auvik-username and x-auvik-api-key',
  },
  id: null,
};

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** MCP_HTTP_HOST when set, else loopback. Honored in both modes. */
function resolveListenHost(): string {
  return (process.env.MCP_HTTP_HOST || '').trim() || LOOPBACK_HOST;
}

/**
 * Explicit AUTH_MODE wins. Otherwise gateway when the S2S secret is set
 * (upstream image behaviour) and env when it is not (kvm1 behaviour).
 */
export function resolveAuthMode(s2sSecret: string): 'gateway' | 'env' {
  const configured = (process.env.AUTH_MODE || '').trim().toLowerCase();
  if (configured === 'gateway' || configured === 'env') return configured;
  return s2sSecret ? 'gateway' : 'env';
}

/** Never include the secret value in a log. */
function resolveS2sSecret(): string {
  const secret = process.env.CONDUIT_S2S_SECRET || '';
  if (!secret) console.error(NO_S2S_SECRET_WARNING);
  return secret;
}

// Uses the raw node:http server (not Fastify) to match the WYRE MCP fleet
// convention. The StreamableHTTPServerTransport reads the request body off the
// raw stream itself; a framework that pre-parses the body (e.g. Fastify) drains
// that stream and the SDK then fails every call with -32700 "Parse error".
export async function startHttpTransport(): Promise<Server> {
  const s2sSecret = resolveS2sSecret();
  const port = parseInt(process.env.MCP_HTTP_PORT || '8080', 10);
  const host = resolveListenHost();
  const authMode = resolveAuthMode(s2sSecret);

  const httpServer = createHttpServer(async (req, res) => {
    // Only the path is used, so parse against a fixed base rather than the
    // client-supplied Host header. A target that still cannot be parsed (e.g. "//")
    // must answer 400, never throw out of the listener.
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }

    // /health is container LIVENESS, not credential-readiness. In gateway mode
    // credentials arrive per-request via x-auvik-* headers, not at startup, so
    // gating this on credentials would always 503 and the WYRE vendor-monitor
    // would permanently false-red Auvik. Always 200, no auth required, and this
    // handler must not read vendor credentials.
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    // The MCP endpoint MUST be /mcp: the gateway proxies vendor traffic to
    // `${containerUrl}${mcpPath ?? '/mcp'}` and Auvik sets no mcpPath, so it
    // relies on this default. Any other path 404s the gateway and the vendor
    // shows zero tools.
    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', endpoints: ['/mcp', '/health'] }));
      return;
    }

    // A configured secret is always enforced. Empty means GDS compatibility
    // mode (see the top of this file), warned about at startup.
    if (s2sSecret && !verifyS2sHeader(headerValue(req.headers[S2S_HEADER]), s2sSecret)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(S2S_UNAUTHORIZED));
      return;
    }

    // Each request gets a fresh server + transport (stateless: no session id).
    const handle = async () => {
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on('close', () => {
        transport.close();
        server.close();
      });

      await server.connect(transport);
      await transport.handleRequest(req, res);
    };

    const username = headerValue(req.headers['x-auvik-username']);
    const apiKey = headerValue(req.headers['x-auvik-api-key']);
    const region = headerValue(req.headers['x-auvik-region']);

    // Gateway mode: credentials must arrive on every request via the
    // x-auvik-username and x-auvik-api-key headers. Reject explicitly if
    // missing rather than falling through — falling through would resolve
    // credentials from the process environment, which is not request-scoped.
    if (authMode === 'gateway') {
      if (!username || !apiKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(GATEWAY_CREDENTIALS_UNAUTHORIZED));
        return;
      }

      const credentials: AuvikCredentials = { username, apiKey, region };
      await credentialsStorage.run(credentials, handle);
      return;
    }

    // Env / single-tenant mode: per-request headers when both are present,
    // otherwise tools resolve AUVIK_* from the process environment.
    if (username && apiKey) {
      const credentials: AuvikCredentials = { username, apiKey, region };
      await credentialsStorage.run(credentials, handle);
    } else {
      await handle();
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => {
      console.log(`Auvik MCP HTTP server listening on ${host}:${port}`);
      resolve();
    });
  });

  return httpServer;
}
