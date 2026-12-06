import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

// Extension-created tabs can navigate before Playwright attaches a route.
// Serve their first HTTPS request on loopback using the real manifest origins.
export async function serveProviderSites(directory: string, documents: Map<string, string>) {
  const certPath = join(directory, 'fixture.crt');
  const keyPath = join(directory, 'fixture.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'pipe' },
  );
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  const publicKey = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(publicKey).digest('base64');
  const server = createServer({ cert, key }, (req, res) => {
    const body = documents.get(req.headers.host || '');
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const rules = [...documents.keys()].map((host) => `MAP ${host} 127.0.0.1:${port}`);
  rules.push('MAP * ~NOTFOUND');
  return {
    args: [
      '--no-proxy-server',
      `--host-resolver-rules=${rules.join(',')}`,
      `--ignore-certificate-errors-spki-list=${pin}`,
    ],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
