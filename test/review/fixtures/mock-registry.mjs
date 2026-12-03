// A minimal npm registry for the review tests, so the hook's real
// `npx --yes popquiz-ai@<version>` fallback can be exercised without
// publishing anything.
//   mode 'serve':     serves one packument and its tarball
//   mode 'blackhole': accepts connections and never answers (a firewall
//                     or captive portal that drops packets)
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export function startRegistry({ mode = 'serve', tgz, pkg } = {}) {
  return new Promise((resolve) => {
    const sockets = new Set();
    let hits = 0;
    let server;
    if (mode === 'blackhole') {
      server = net.createServer((s) => { hits++; sockets.add(s); s.on('error', () => {}); });
    } else {
      const body = readFileSync(tgz);
      const integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`;
      const shasum = createHash('sha1').update(body).digest('hex');
      server = http.createServer((req, res) => {
        hits++;
        const base = `http://127.0.0.1:${server.address().port}`;
        const file = `${pkg.name}-${pkg.version}.tgz`;
        if (req.url === `/${pkg.name}` || req.url === `/${encodeURIComponent(pkg.name)}`) {
          const doc = {
            name: pkg.name,
            'dist-tags': { latest: pkg.version },
            versions: { [pkg.version]: { ...pkg, _id: `${pkg.name}@${pkg.version}`, dist: { tarball: `${base}/${pkg.name}/-/${file}`, integrity, shasum } } },
          };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(doc));
        } else if (req.url === `/${pkg.name}/-/${file}`) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(body);
        } else {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{"error":"not found"}');
        }
      });
      server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    }
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        hits: () => hits,
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
      });
    });
  });
}
