#!/usr/bin/env node
// Token-authenticated reverse proxy for CDP: Chrome listens on 9221 (localhost only), the proxy on
// 9222 (LAN) with a secret token in the path (http://host:9222/<token>/json/version). It rewrites
// Chrome's own URLs in JSON so remote clients can use webSocketDebuggerUrl. The token is in
// ~/.egpt/cdp-token (created on first run, 0600).

import { createServer }     from 'node:http';
import { createConnection } from 'node:net';
import { randomBytes }      from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join }    from 'node:path';
import { fileURLToPath }    from 'node:url';
import { EGPT_HOME }        from '../egpt-home.mjs';  // profile-aware: EGPT_HOME selects the node

const TOKEN_FILE  = join(EGPT_HOME, 'config', 'cdp-token');
const PROXY_DIR   = dirname(fileURLToPath(import.meta.url));
const BUS_HTML_PATH = join(PROXY_DIR, 'bus.html');
const BUS_JS_PATH   = join(PROXY_DIR, 'bus.js');

export function loadOrCreateToken() {
  mkdirSync(EGPT_HOME, { recursive: true });
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf8').trim();
  const token = randomBytes(16).toString('hex');
  writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

export function startCdpProxy({
  token       = loadOrCreateToken(),
  proxyPort   = parseInt(process.env.PROXY_PORT  ?? '9222', 10),
  chromePort  = parseInt(process.env.CHROME_PORT ?? '9221', 10),
  proxyHost   = process.env.PROXY_HOST ?? '0.0.0.0',
  onLog       = console.log,
} = {}) {

  const prefix = `/${token}`;

  // The bus log is served bare and tokened, so the extension (which has no token) can load it;
  // posting events still needs a CDP attach through the token.
  const busPaths = new Set([
    '/bus.html', '/bus', '/bus/',
    `${prefix}/bus.html`, `${prefix}/bus`, `${prefix}/bus/`,
  ]);

  // Loopback needs no token: Chrome already serves the same CDP there, and the extension cannot
  // learn the token.
  const isLoopback = (req) => {
    const a = req.socket?.remoteAddress;
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  };

  const busJsPaths = new Set([
    '/bus.js', `${prefix}/bus.js`,
  ]);

  const server = createServer(async (req, res) => {
    // Bus log, unauthenticated.
    if (req.url && busPaths.has(req.url)) {
      try {
        const html = readFileSync(BUS_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
        }).end(html);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain' }).end(`bus.html missing: ${e.message}`);
      }
      return;
    }
    // bus.js, loaded by bus.html (MV3 forbids inline scripts).
    if (req.url && busJsPaths.has(req.url)) {
      try {
        const js = readFileSync(BUS_JS_PATH, 'utf8');
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-cache',
        }).end(js);
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain' }).end(`bus.js missing: ${e.message}`);
      }
      return;
    }

    const tokened = req.url?.startsWith(prefix + '/') || req.url === prefix;
    if (!tokened && !isLoopback(req)) {
      res.writeHead(401, { 'content-type': 'text/plain' }).end('Unauthorized');
      return;
    }
    const path = tokened ? (req.url.slice(prefix.length) || '/') : req.url;

    try {
      const upstream = await fetch(`http://localhost:${chromePort}${path}`);
      const body     = await upstream.text();

      // Point Chrome's self-referential URLs at the proxy.
      const clientHost = req.headers['host'] ?? `localhost:${proxyPort}`;
      const rewritten  = body.replaceAll(
        `localhost:${chromePort}`,
        `${clientHost}/${token}`,
      );

      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
      }).end(rewritten);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'text/plain' }).end(`Chrome unreachable: ${e.message}`);
    }
  });

  // ── WebSocket tunnel ───────────────────────────────────────────
  server.on('upgrade', (req, socket, head) => {
    const tokened = req.url?.startsWith(prefix + '/') || req.url === prefix;
    if (!tokened && !isLoopback(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const path = tokened ? (req.url.slice(prefix.length) || '/') : req.url;
    const upstream = createConnection(chromePort, 'localhost');

    upstream.on('connect', () => {
      // Rebuild the upgrade request: set host ourselves, drop origin. Chrome 112+ rejects CDP
      // upgrades whose Origin is not in --remote-allow-origins, and browsers always send one.
      const hdrs = Object.entries(req.headers)
        .filter(([k]) => k !== 'host' && k.toLowerCase() !== 'origin')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      upstream.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${chromePort}\r\n${hdrs}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });

    const teardown = () => {
      try { socket.destroy();   } catch {}
      try { upstream.destroy(); } catch {}
    };
    upstream.on('error', teardown);
    socket.on('error',   teardown);
  });

  return new Promise((resolve, reject) => {
    server.listen(proxyPort, proxyHost, () => {
      // With proxyPort 0 (tests) report the port actually bound.
      const boundPort = server.address().port;
      onLog(`CDP proxy ready`);
      onLog(`  token:  ${token}`);
      onLog(`  proxy:  http://localhost:${boundPort}/${token}/json`);
      onLog(`  chrome: http://localhost:${chromePort}/json  (private)`);
      resolve({
        token,
        port: boundPort,
        stop: () => new Promise(r => server.close(r)),
      });
    });
    server.on('error', reject);
  });
}

// ── standalone entry point ─────────────────────────────────────
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startCdpProxy().catch(e => { console.error(e.message); process.exit(1); });
}
