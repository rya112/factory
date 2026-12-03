// Container health check: GET /healthz on the local port, with an allowed Host header
// (the request guard refuses any other Host).

import { request } from 'node:http';

const port = Number(process.env.PORT ?? '8080');
const host = (process.env.ALLOWED_HOSTS ?? '').split(',')[0]?.trim() || `localhost:${port}`;

const req = request({ host: '127.0.0.1', port, path: '/healthz', headers: { host }, timeout: 2500 }, (res) => {
  res.resume();
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => req.destroy());
req.on('error', () => process.exit(1));
req.end();
