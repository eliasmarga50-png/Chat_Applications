import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';

import { env } from '../config/env.js';
import { getSocketRedisClients } from '../config/redis.js';
import { consumeRateLimit } from '../middleware/rateLimit.js';
import { getClientIp } from '../utils/clientIp.js';
import { authenticate, scheduleSessionExpiry } from './authMiddleware.js';
import { registerChatHandlers } from './chatHandlers.js';

const DEFAULT_CONNECT_LIMIT = { windowMs: 60_000, max: 60 }; // per client IP; tune to your traffic

function rejectConnection(message, data) {
  const err = new Error(message);
  err.data = data; // reaches the client as `connect_error` with err.data
  return err;
}

// Runs BEFORE authenticate, so a connection flood is stopped before it costs a
// JWT check and a MongoDB lookup. Keyed by the real client IP (see utils/clientIp.js):
// `socket.handshake.address` is the raw TCP peer and would be the proxy's IP.
function createConnectionLimiter({ trustProxy, windowMs, max }) {
  return async (socket, next) => {
    try {
      const ip = getClientIp(socket.request, trustProxy);
      const result = await consumeRateLimit({ key: `socket-connect:${ip}`, windowMs, max });
      if (result.allowed) return next();

      const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
      return next(rejectConnection('Too many connection attempts', { code: 'RATE_LIMITED', retryAfter }));
    } catch (error) {
      // Same stance as the REST limiter: if Redis is down we fail closed.
      console.error('[socket] connection limiter failed:', error.message);
      return next(rejectConnection('Connection limiter unavailable', { code: 'RATE_LIMIT_UNAVAILABLE' }));
    }
  };
}

export async function createSocketServer(
  httpServer,
  { trustProxy = env.TRUST_PROXY, connectLimit = DEFAULT_CONNECT_LIMIT } = {},
) {
  const redisClients = getSocketRedisClients();
  if (!redisClients && env.REQUIRE_REDIS_ADAPTER) {
    throw new Error('Redis clients are required when REQUIRE_REDIS_ADAPTER=true');
  }

  const io = new Server(httpServer, {
    cors: { origin: env.CORS_ORIGINS, methods: ['GET', 'POST'] },
    maxHttpBufferSize: 100_000,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    connectTimeout: 10_000,
  });

  if (redisClients) {
    io.adapter(createAdapter(redisClients.pubClient, redisClients.subClient));
    console.log('[socket] Redis adapter enabled (cross-worker broadcasts)');
  } else {
    console.warn('[socket] Redis adapter disabled; cross-worker broadcasts unavailable');
  }

  io.engine.on('connection_error', (err) => {
    console.warn(`[socket] transport rejected: ${err.code} ${err.message}`);
  });

  io.use(createConnectionLimiter({ trustProxy, ...connectLimit }));
  io.use(authenticate);

  io.on('connection', (socket) => {
    socket.emit('server:instance', { pid: process.pid });
    console.log(`[socket] connected ${socket.data.user.username} (${socket.id})`);
    scheduleSessionExpiry(socket);

    registerChatHandlers(io, socket).catch((error) => {
      console.error('[socket] failed to initialize connection state:', error);
      socket.disconnect(true);
    });
  });

  return io;
}