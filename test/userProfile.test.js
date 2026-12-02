import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import test, { before, after } from 'node:test';

import { createApp } from '../src/app.js';
import { User } from '../src/models/index.js';
import { UPLOAD_DIR } from '../src/config/storage.js';
import { signAccessToken } from '../src/utils/tokens.js';
import { initializeRedis, closeRedis } from '../src/config/redis.js';

const USER_ID = '64b000000000000000000010';

const originalFindById = User.findById;
const originalFindByIdAndUpdate = User.findByIdAndUpdate;
const originalFindOne = User.findOne;

const createdFiles = [];

function createUserDoc(overrides = {}) {
  const doc = {
    _id: USER_ID,
    username: 'ada_lovelace',
    email: 'ada@example.com',
    displayName: 'Ada Lovelace',
    bio: 'Mathematician and first programmer.',
    avatarUrl: '',
    avatarStoredName: undefined,
    avatarMimeType: undefined,
    skills: ['JavaScript', 'Algorithms'],
    githubUrl: 'https://github.com/ada',
    portfolioUrl: 'https://ada.dev',
    role: 'member',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    async save() {
      return this;
    },
    toJSON() {
      const clone = { ...this };
      delete clone.save;
      delete clone.toJSON;
      delete clone.avatarStoredName;
      delete clone.avatarMimeType;
      return clone;
    },
    ...overrides,
  };
  return doc;
}

function mockAuthUser(doc) {
  User.findById = (id) => {
    assert.equal(String(id), USER_ID);
    return {
      select: () => ({
        lean: async () => doc,
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      }),
      then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
    };
  };
}

// createApp() mounts Redis-backed rate limiters on these routes, so this file
// needs a reachable Redis (REDIS_URL). Fail fast instead of retrying forever.
before(async () => {
  const giveUp = setTimeout(() => {
    console.error('Redis is not reachable at REDIS_URL: start Redis to run this test file.');
    process.exit(1);
  }, 5000);
  try {
    if (!(await initializeRedis())) throw new Error('REDIS_URL is not set');
  } finally {
    clearTimeout(giveUp);
  }
});
after(() => closeRedis());

async function startTestServer() {
  const server = createServer(createApp());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  };
}

async function stopTestServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function authHeaders(extra = {}) {
  const token = signAccessToken({ _id: USER_ID, username: 'ada_lovelace' });
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

after(async () => {
  User.findById = originalFindById;
  User.findByIdAndUpdate = originalFindByIdAndUpdate;
  User.findOne = originalFindOne;

  await Promise.all(
    createdFiles.map((filePath) => rm(filePath, { force: true }).catch(() => {}))
  );
});

test('GET /api/users/me requires authentication and returns current user', async () => {
  const doc = createUserDoc();
  mockAuthUser(doc);

  const { server, baseUrl } = await startTestServer();
  try {
    const unauth = await fetch(`${baseUrl}/api/users/me`);
    assert.equal(unauth.status, 401);

    const res = await fetch(`${baseUrl}/api/users/me`, {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.username, 'ada_lovelace');
    assert.equal(body.user.bio, 'Mathematician and first programmer.');
    assert.deepEqual(body.user.skills, ['JavaScript', 'Algorithms']);
  } finally {
    await stopTestServer(server);
  }
});

test('PATCH /api/users/me validates and updates profile fields', async () => {
  const doc = createUserDoc();
  mockAuthUser(doc);

  let capturedUpdate;
  User.findByIdAndUpdate = (_id, update) => {
    capturedUpdate = update.$set;
    Object.assign(doc, update.$set);
    return Promise.resolve(doc);
  };

  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/users/me`, {
      method: 'PATCH',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        displayName: '  Ada L.  ',
        bio: '  Building analytical engines  ',
        skills: ['React', 'react', ' Node.js ', ''],
        githubUrl: 'https://github.com/ada-lovelace',
        portfolioUrl: 'https://adalovelace.io',
      }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(capturedUpdate.displayName, 'Ada L.');
    assert.equal(capturedUpdate.bio, 'Building analytical engines');
    assert.deepEqual(capturedUpdate.skills, ['React', 'Node.js']);
    assert.equal(body.user.githubUrl, 'https://github.com/ada-lovelace');
    assert.equal(body.user.portfolioUrl, 'https://adalovelace.io');
  } finally {
    await stopTestServer(server);
  }
});

test('PATCH /api/users/me rejects invalid URLs and oversized bio', async () => {
  const doc = createUserDoc();
  mockAuthUser(doc);

  const { server, baseUrl } = await startTestServer();
  try {
    const badUrlRes = await fetch(`${baseUrl}/api/users/me`, {
      method: 'PATCH',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ githubUrl: 'javascript:alert(1)' }),
    });
    assert.equal(badUrlRes.status, 400);
    const badUrlBody = await badUrlRes.json();
    assert.equal(badUrlBody.error.code, 'VALIDATION_ERROR');

    const longBioRes = await fetch(`${baseUrl}/api/users/me`, {
      method: 'PATCH',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ bio: 'x'.repeat(501) }),
    });
    assert.equal(longBioRes.status, 400);
  } finally {
    await stopTestServer(server);
  }
});

test('GET /api/users/:username returns public profile without email and 404 when missing', async () => {
  const doc = createUserDoc();
  User.findOne = (filter) => ({
    select: () => ({
      lean: async () => (filter.username === 'ada_lovelace' ? doc : null),
    }),
  });

  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/users/ada_lovelace`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.profile.username, 'ada_lovelace');
    assert.equal(body.profile.displayName, 'Ada Lovelace');
    assert.equal(body.profile.email, undefined);

    const missing = await fetch(`${baseUrl}/api/users/nobody`);
    assert.equal(missing.status, 404);
  } finally {
    await stopTestServer(server);
  }
});

test('POST, GET, and DELETE /api/users/me/avatar upload, serve, and remove avatar', async () => {
  const doc = createUserDoc();
  mockAuthUser(doc);
  User.findOne = (filter) => ({
    select: () => ({
      lean: async () => (filter.username === 'ada_lovelace' ? doc : null),
    }),
  });

  const { server, baseUrl } = await startTestServer();
  try {
    const unsupported = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'text/plain' }),
      body: 'not an image',
    });
    assert.equal(unsupported.status, 415);

    const empty = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'image/png' }),
      body: Buffer.alloc(0),
    });
    assert.equal(empty.status, 400);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploadRes = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'image/png' }),
      body: pngBytes,
    });
    assert.equal(uploadRes.status, 200);
    const uploadBody = await uploadRes.json();
    assert.match(uploadBody.avatarUrl, /^\/api\/users\/ada_lovelace\/avatar\?v=\d+$/);
    assert.ok(doc.avatarStoredName);
    createdFiles.push(path.join(UPLOAD_DIR, doc.avatarStoredName));

    const getRes = await fetch(`${baseUrl}${uploadBody.avatarUrl}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-type'), 'image/png');
    assert.equal(getRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    const fetchedBytes = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(fetchedBytes, pngBytes);

    const deleteRes = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(deleteRes.status, 200);
    const deleteBody = await deleteRes.json();
    assert.equal(deleteBody.user.avatarUrl, '');
  } finally {
    await stopTestServer(server);
  }
});