// [SOLO DESARROLLO] Panel web del encargado de cafetería para la demo manual.
// Sirve index.html y reenvía /api/* al API Gateway (evita CORS: el gateway no lo habilita).
// No toca PostgreSQL: todo pasa por la API pública. Escucha solo en 127.0.0.1.
// Uso: npm run demo:encargado-web   ->   http://localhost:4000
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const PORT = Number(process.env.ENCARGADO_WEB_PORT ?? 4000);
const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3001';
const html = new URL('./index.html', import.meta.url);

const server = createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const upstream = await fetch(GATEWAY + req.url, {
        method: req.method,
        headers: {
          'content-type': req.headers['content-type'] ?? 'application/json',
          ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(await readFile(html));
      return;
    }
    res.writeHead(404).end();
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 'GATEWAY_UNREACHABLE',
        message: `No se pudo contactar ${GATEWAY}: ${err.message}`,
      }),
    );
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n[DEV] Panel del encargado: http://localhost:${PORT}  (API: ${GATEWAY})\n`);
});
