import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from 'redis';

// Needs a real Redis (counters live there). MongoDB is NOT needed: User is stubbed.
const REDIS_URL = process.env.REDIS_TEST_URL ?? process.env.REDIS_URL;
const skip = !REDIS_URL && 'Set REDIS_TEST_URL (or REDIS_URL) to run the auth rate-limit tests';

// config/env.js reads process.env once at import, so set it before importing the app.
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = REDIS_URL ?? '';
process.env.JWT_SECRET ??= 'test-secret-that-is-at-least-32-characters-long';
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/unused-in-this-test';

// Each scenario gets its own random client IP (via X-Forwarded-For, trustProxy: 1)
// so counters never collide between scenarios or between test runs.
const usedIps = [];
const newIp = () => {
  const ip = `10.${randomInt(1, 255)}.${randomInt(1, 255)}.${randomInt(1, 255)}`;
  usedIps.push(ip);
  return ip;
};
const newUsername = () => `u_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

describe('auth rate limits', { skip }, () => {
  let redis, closeRedis, User, goodUser;
  const originalFindOne = {};
  const servers = [];
  let baseUrl;

  const listen = (app) => new Promise((resolve) => {
    const server = http.createServer(app).listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });

  before(async () => {
    const { createApp } = await import('../src/app.js');
    const redisModule = await import('../src/config/redis.js');
    ({ User } = await import('../src/models/index.js'));
    const { hashPassword } = await import('../src/utils/password.js');

    await redisModule.initializeRedis();
    closeRedis = redisModule.closeRedis;
    redis = createClient({ url: REDIS_URL });
    redis.on('error', () => {});
    await redis.connect();

    goodUser = {
      username: `good_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      password: 'correct horse battery staple',
    };
    const passwordHash = await hashPassword(goodUser.password);

    // No database: unknown users -> null; goodUser -> a user document stand-in.
    originalFindOne.fn = User.findOne;
    User.findOne = (filter) => ({
      select: async () => (filter.username === goodUser.username
        ? {
          _id: '64b000000000000000000001',
          username: goodUser.username,
          passwordHash,
          toJSON() { return { id: this._id, username: this.username }; },
        }
        : null),
    });

    baseUrl = await listen(createApp({ trustProxy: 1 }));
  });

  after(async () => {
    User.findOne = originalFindOne.fn;
    for (const ip of usedIps) {
      for await (const key of redis.scanIterator({ MATCH: `devchat:rate:rest:*:${ip}*`, COUNT: 100 })) {
        await redis.del(key);
      }
    }
    await Promise.allSettled(servers.map((s) => new Promise((resolve) => { s.close(resolve); s.closeAllConnections(); })));
    await redis?.quit();
    await closeRedis?.();
  });

  async function post(path, body, { ip, url = baseUrl } = {}) {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, retryAfter: res.headers.get('retry-after'), body: json };
  }

  const badLogin = (username, ip, opts) => post('/api/auth/login', { username, password: 'wrong-password' }, { ip, ...opts });

  test('the 6th bad login in 15 minutes for one IP+username returns 429 with Retry-After', async () => {
    const ip = newIp();
    const username = newUsername();

    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await badLogin(username, ip);
      assert.equal(res.status, 401, `attempt ${attempt} should still be an ordinary 401`);
      assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
    }

    const sixth = await badLogin(username, ip);
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.error.code, 'RATE_LIMITED');
    const retryAfter = Number(sixth.retryAfter);
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 15 * 60,
      `Retry-After should be whole seconds within the 15 minute window, got ${sixth.retryAfter}`);

    // The block is scoped to IP+username: the same IP can still try another account.
    const other = await badLogin(newUsername(), ip);
    assert.equal(other.status, 401);
  });

  test('username casing and whitespace share one bucket', async () => {
    const ip = newIp();
    const base = newUsername();
    const variants = [base.toUpperCase(), ` ${base} `, base, base.toUpperCase(), `${base} `];
    for (const username of variants) assert.equal((await badLogin(username, ip)).status, 401);

    assert.equal((await badLogin(base, ip)).status, 429);
  });

  test('the same IP is capped at 30 bad logins per 15 minutes across usernames', async () => {
    const ip = newIp();
    for (let attempt = 1; attempt <= 30; attempt++) {
      const res = await badLogin(newUsername(), ip);
      assert.equal(res.status, 401, `attempt ${attempt} should still be a 401`);
    }
    const res = await badLogin(newUsername(), ip);
    assert.equal(res.status, 429);
    assert.ok(Number(res.retryAfter) >= 1);

    // A different client IP is unaffected.
    assert.equal((await badLogin(newUsername(), newIp())).status, 401);
  });

  test('successful logins do not use up the failed-login budget', async () => {
    const ip = newIp();

    for (let i = 0; i < 12; i++) { // 12 successes: over the 5-per-user cap, under the 30-per-IP cap
      const res = await post('/api/auth/login', goodUser, { ip });
      assert.equal(res.status, 200, `successful login ${i + 1}`);
    }
    await sleep(150); // refunds are issued after the response is sent

    for (let attempt = 1; attempt <= 5; attempt++) {
      assert.equal((await badLogin(goodUser.username, ip)).status, 401, `bad login ${attempt}`);
    }
    assert.equal((await badLogin(goodUser.username, ip)).status, 429);
  });

  test('register is capped at 5 per hour per IP', async () => {
    const ip = newIp();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await post('/api/auth/register', {}, { ip }); // rejected by validation before any DB work
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    }
    const sixth = await post('/api/auth/register', {}, { ip });
    assert.equal(sixth.status, 429);
    const retryAfter = Number(sixth.retryAfter);
    assert.ok(retryAfter >= 1 && retryAfter <= 60 * 60);
  });

  test('the budget is shared between app instances (separate workers behind one proxy)', async () => {
    const { createApp } = await import('../src/app.js');
    const workerB = await listen(createApp({ trustProxy: 1 }));
    const ip = newIp();
    const username = newUsername();

    // Alternate requests between two independent servers: only a shared counter blocks the 6th.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await badLogin(username, ip, { url: attempt % 2 ? baseUrl : workerB });
      assert.equal(res.status, 401);
    }
    assert.equal((await badLogin(username, ip, { url: workerB })).status, 429);
    assert.equal((await badLogin(username, ip, { url: baseUrl })).status, 429);
  });
});