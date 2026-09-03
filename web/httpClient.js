// Tiny HTTP client helper. bridge.py always talks to the grid over plain
// HTTP (http.client.HTTPConnection, even for URLs it parsed the scheme off
// of and discarded) -- this mirrors that: always plain `http`, regardless
// of what scheme the caller's URL had.
'use strict';

const http = require('http');

function httpRequest({ hostname, port, path, method = 'GET', body = null, headers = {}, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname, port, path, method, headers, timeout: timeoutMs,
        // OpenSim's built-in web server (OSWebServer) sends responses that
        // are technically non-conformant (observed: extra bytes after a
        // `Connection: close` response Node's strict llhttp parser treats
        // as message-complete). Python's http.client tolerates this fine;
        // Node's default parser throws "Parse Error: Data after
        // `Connection: close`". insecureHTTPParser relaxes Node to match.
        insecureHTTPParser: true,
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`request to ${hostname}:${port}${path} timed out`)));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// Resolves the {hostname, port, path} triple for a request, given a base
// URL (a login/CAPS/GetTexture/GetMesh URL from the grid) and an optional
// path/query override. Deliberately uses the WHATWG URL parser rather than
// bridge.py's manual host.partition(":") string-splitting, which mishandles
// a base URL with no explicit port (rare in practice -- this grid's CAPS
// URLs always carry one -- but worth not reproducing).
function resolveRequestTarget(baseUrl, pathOverride) {
  const u = new URL(baseUrl);
  const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
  const path = pathOverride != null ? pathOverride : u.pathname + u.search;
  return { hostname: u.hostname, port, path };
}

module.exports = { httpRequest, resolveRequestTarget };
