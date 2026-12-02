import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createClient } from 'redis';
import { io as connectClient } from 'socket.io-client';

const REDIS_URL = process.env.REDIS_TEST_URL ?? process.env.REDIS_URL;
const needsRedis = !REDIS_URL && 'Set REDIS_TEST_URL (or REDIS_URL) to run the Redis-backed trust proxy tests';

process.env.NODE_ENV = 'test';
process.env.REDIS_URL = REDIS_URL ?? '';
process.env.JWT_SECRET ??= 'test-secret-that-is-at-least-32-characters-long';
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/unused-in-this-test';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

// ---------------------------------------------------------------------------
// config/env.js: TRUST_PROXY validation (runs in a child process because the
// module validates at import time and exits the process on bad input)
// ---------------------------------------------------------------------------
describe('TRUST_PROXY env validation', () => {
  function loadEnv(trustProxy) {
    const childEnv = {
      PATH: process.env.PATH,
      MONGODB_URI: 'mongodb://127.0.0.1:27017/x',
      JWT_SECRET: 'a-secret-that-is-at-least-32-characters-long',
    };
    if (trustProxy !== undefined) childEnv.TRUST_PROXY = trustProxy;
    return spawnSync(process.execPath, [
      '--input-type=module', '-e',
      "const { env } = await import('./src/config/env.js'); console.log(env.TRUST_PROXY);",
    ], { cwd: projectRoot, env: childEnv, encoding: 'utf8' });
  }

  test('defaults to 0 (no proxy) when unset or empty', () => {
    for (const value of [undefined, '']) {
      const result = loadEnv(value);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), '0');
    }
  });

  test('accepts integer hop counts', () => {
    for (const value of ['0', '1', '2', '10']) {
      const result = loadEnv(value);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), value);
    }
  });

  test('refuses to start on anything else (including "true", which would trust every hop)', () => {
    for (const value of ['true', 'abc', '1.5', '-1', '11', '1,2']) {
      const result = loadEnv(value);
      assert.equal(result.status, 1, `TRUST_PROXY=${value} should abort startup`);
      assert.match(result.stderr, /TRUST_PROXY must be an integer between 0 and 10/);
    }
  });
});

// ---------------------------------------------------------------------------
// Express and Socket.IO must resolve the same client IP for the same request
// ---------------------------------------------------------------------------
describe('client IP resolution', () => {
  test('createApp applies the trustProxy hop count', async () => {
    const { createApp } = await import('../src/app.js');
    const { env } = await import('../src/config/env.js');
    assert.equal(createApp({ trustProxy: 2 }).get('trust proxy'), 2);
    assert.equal(createApp({ trustProxy: 0 }).get('trust proxy'), 0);
    assert.equal(createApp().get('trust proxy'), env.TRUST_PROXY, 'defaults to the validated env value');
  });

  test('Express req.ip and the Socket.IO helper agree for every hop count and header shape', async () => {
    const { getClientIp } = await import('../src/utils/clientIp.js');
    const headers = [
      undefined,
      '198.51.100.7',
      '198.51.100.7, 203.0.113.9',
      '192.0.2.66, 198.51.100.7, 203.0.113.9', // 192.0.2.66 is whatever the client chose to claim
      '2001:db8::1, 203.0.113.9',
    ];

    for (const hops of [0, 1, 2, 3]) {
      const probe = express();
      probe.set('trust proxy', hops);
      probe.get('/', (req, res) => res.json({ express: req.ip, helper: getClientIp(req, hops) }));
      const server = await new Promise((resolve) => { const s = http.createServer(probe).listen(0, '127.0.0.1', () => resolve(s)); });

      try {
        for (const forwardedFor of headers) {
          const res = await fetch(`http://127.0.0.1:${server.address().port}/`, {
            headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
          });
          const { express: viaExpress, helper } = await res.json();
          assert.equal(helper, viaExpress, `hops=${hops}, X-Forwarded-For=${forwardedFor}`);
        }
      } finally {
        await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      }
    }
  });

  test('hops=0 ignores X-Forwarded-For entirely; hops=1 trusts only what the proxy appended', async () => {
    const { getClientIp } = await import('../src/utils/clientIp.js');
    const req = {
      headers: { 'x-forwarded-for': '1.1.1.1, 198.51.100.7' }, // client sent 1.1.1.1, proxy appended the real peer
      socket: { remoteAddress: '10.0.0.5' },                    // the proxy
    };
    req.connection = req.socket;

    assert.equal(getClientIp(req, 0), '10.0.0.5');
    assert.equal(getClientIp(req, 1), '198.51.100.7', 'spoofed leftmost entry must not win');
  });
});

// ---------------------------------------------------------------------------
// End to end: the limiters really key on the resolved IP (needs Redis)
// ---------------------------------------------------------------------------
describe('rate limiting behind a proxy', { skip: needsRedis }, () => {
  let redis, closeRedis, User, createApp, createSocketServer;
  let originalFindOne;
  const cleanups = [];
  const randomIp = () => `10.${randomInt(1, 255)}.${randomInt(1, 255)}.${randomInt(1, 255)}`;
  const sweepLoopbackKeys = async () => {
    for (const pattern of ['devchat:rate:rest:*:*127.0.0.1*', 'devchat:rate:socket-connect:*127.0.0.1*']) {
      for await (const key of redis.scanIterator({ MATCH: pattern, COUNT: 100 })) await redis.del(key);
    }
  };

  before(async () => {
    ({ createApp } = await import('../src/app.js'));
    ({ createSocketServer } = await import('../src/sockets/index.js'));
    ({ User } = await import('../src/models/index.js'));
    const redisModule = await import('../src/config/redis.js');
    await redisModule.initializeRedis();
    closeRedis = redisModule.closeRedis;

    redis = createClient({ url: REDIS_URL });
    redis.on('error', () => {});
    await redis.connect();
    await sweepLoopbackKeys();

    originalFindOne = User.findOne;
    User.findOne = () => ({ select: async () => null });
  });

  after(async () => {
    User.findOne = originalFindOne;
    for (const cleanup of cleanups.reverse()) await cleanup();
    await sweepLoopbackKeys();
    await redis?.quit();
    await closeRedis?.();
  });

  async function startHttp(app) {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    return { server, url: `http://127.0.0.1:${server.address().port}` };
  }

  const login = (url, username, forwardedFor) => fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
    body: JSON.stringify({ username, password: 'wrong-password' }),
  }).then((res) => res.status);

  test('trustProxy=1: each real client behind the proxy gets its own budget', async () => {
    const { url } = await startHttp(createApp({ trustProxy: 1 }));
    const username = `u_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const clientA = randomIp();
    const clientB = randomIp();

    for (let i = 0; i < 5; i++) assert.equal(await login(url, username, clientA), 401);
    assert.equal(await login(url, username, clientA), 429, 'client A is throttled');
    assert.equal(await login(url, username, clientB), 401, 'client B, same proxy, is not');

    for (const ip of [clientA, clientB]) {
      for await (const key of redis.scanIterator({ MATCH: `devchat:rate:rest:*:${ip}*`, COUNT: 100 })) await redis.del(key);
    }
  });

  test('trustProxy=0: a client cannot dodge the limit by rotating X-Forwarded-For', async () => {
    const { url } = await startHttp(createApp({ trustProxy: 0 }));
    const username = `u_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

    for (let i = 0; i < 5; i++) assert.equal(await login(url, username, randomIp()), 401);
    assert.equal(await login(url, username, randomIp()), 429, 'fresh fake IP must not reset the counter');
  });

  // socket.io-client in Node can send extra headers on the handshake request.
  function attemptConnect(url, forwardedFor) {
    return new Promise((resolve) => {
      const socket = connectClient(url, {
        reconnection: false,
        forceNew: true,
        extraHeaders: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
      });
      socket.on('connect_error', (err) => { socket.close(); resolve(err.data); });
      socket.on('connect', () => { socket.close(); resolve({ code: 'CONNECTED' }); });
    });
  }

  async function startSockets(options) {
    const { server, url } = await startHttp(express());
    const io = await createSocketServer(server, options);
    cleanups.push(() => new Promise((resolve) => io.close(resolve)));
    return url;
  }

  test('sockets, trustProxy=1: the connection limiter keys on the forwarded client IP', async () => {
    const url = await startSockets({ trustProxy: 1, connectLimit: { windowMs: 60_000, max: 3 } });
    const clientA = randomIp();
    const clientB = randomIp();

    // No token, so the 1st-3rd get through the limiter and are then refused by auth.
    for (let i = 0; i < 3; i++) assert.equal((await attemptConnect(url, clientA)).code, 'AUTH_REQUIRED');

    const blocked = await attemptConnect(url, clientA);
    assert.equal(blocked.code, 'RATE_LIMITED');
    assert.ok(blocked.retryAfter >= 1 && blocked.retryAfter <= 60);

    assert.equal((await attemptConnect(url, clientB)).code, 'AUTH_REQUIRED', 'another client is not throttled');

    for (const ip of [clientA, clientB]) await redis.del(`devchat:rate:socket-connect:${ip}`);
  });

  test('sockets, trustProxy=0: rotating X-Forwarded-For does not dodge the connection limiter', async () => {
    const url = await startSockets({ trustProxy: 0, connectLimit: { windowMs: 60_000, max: 3 } });

    for (let i = 0; i < 3; i++) assert.equal((await attemptConnect(url, randomIp())).code, 'AUTH_REQUIRED');
    assert.equal((await attemptConnect(url, randomIp())).code, 'RATE_LIMITED');
  });
});