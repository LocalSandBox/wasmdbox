import { existsSync } from 'node:fs';
import { createServer } from 'node:https';
import { fileURLToPath } from 'node:url';
import { generate } from 'selfsigned';

export function exampleImageOptions(packNames = ['node24']) {
  const distroDir = fileURLToPath(new URL('../assets/distro/', import.meta.url));
  const basePath = distroDir + 'base-debian.erofs';
  if (!existsSync(basePath)) {
    throw new Error(`Missing ${basePath}; run "npm run images:build -- all" first`);
  }
  const packs = packNames.map(name => {
    const path = distroDir + 'pack-' + name + '.erofs';
    if (!existsSync(path)) {
      throw new Error(`Missing ${path}; run "npm run images:build -- all" first`);
    }
    return { name, path };
  });
  return { image: { distroPath: basePath }, packs };
}

export async function startHttpsFixture(domains, onRequest) {
  const certificate = await generate([{ name: 'commonName', value: domains[0] }], {
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      {
        name: 'subjectAltName',
        altNames: [...domains.map(value => ({ type: 2, value })), { type: 7, ip: '127.0.0.1' }],
      },
    ],
  });
  const seen = [];
  let connections = 0;
  const server = createServer({ key: certificate.private, cert: certificate.cert }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      onRequest(req, res, body, seen);
    });
  });
  server.on('connection', () => { connections += 1; });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    ca: certificate.cert,
    seen,
    get connections() { return connections; },
    close: () => new Promise((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    }),
  };
}
