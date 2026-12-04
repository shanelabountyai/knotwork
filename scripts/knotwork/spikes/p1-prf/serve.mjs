// Spike P1: serves the PRF test page on this machine.
//   node scripts/knotwork/spikes/p1-prf/serve.mjs      then open http://localhost:8411
// WebAuthn needs a secure context: http://localhost counts, on this machine only. To test a phone, or one synced
// passkey on two devices, the two static files in this folder (index.html, prf.js) have to be reachable over HTTPS
// on one host name from both devices; where to put them is Shane's call (SPIKES.md, P1). A passkey made on
// localhost is tied to "localhost" and is no use anywhere else.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SPIKE_PORT ?? 8411);
const files = { '/': ['index.html', 'text/html'], '/prf.js': ['prf.js', 'text/javascript'] };
createServer((req, res) => {
  const f = req.method === 'GET' ? files[req.url ?? ''] : undefined;
  if (!f) return res.writeHead(404).end();
  return res.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-store' }).end(readFileSync(join(here, f[0])));
}).listen(PORT, '127.0.0.1', () => console.log(`P1: open http://localhost:${PORT}  (Ctrl-C to stop)`));
