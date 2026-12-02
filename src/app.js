import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { createHash } from 'node:crypto';

import healthRoutes from './routes/health.routes.js';
import roomsRoutes from './routes/rooms.routes.js';
import authRoutes from './routes/auth.routes.js';
import uploadsRoutes from './routes/uploads.routes.js';
import usersRoutes, { avatarRoutes } from './routes/users.routes.js';
import executeRoutes from './routes/execute.routes.js';

import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { rateLimit, writesOnly } from './middleware/rateLimit.js';

import { env } from './config/env.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Login: only FAILED attempts count (skipSuccessful), so a classroom behind one
// campus IP can all sign in, while password guessing still hits a wall.
// IP + username: stops guessing one account. IP only: stops spraying many accounts.
const loginUserKey = (req) => {
  const username = typeof req.body?.username === 'string'
    ? req.body.username.trim().toLowerCase().slice(0, 256) // same normalisation as the login handler
    : '';
  // Hash so attacker-controlled text never becomes part of a Redis key.
  return `${req.ip}:${createHash('sha256').update(username).digest('hex').slice(0, 32)}`;
};

function createLimiters() {
  return {
    loginIp: rateLimit({
      name: 'login-ip', windowMs: 15 * MINUTE, max: 30, skipSuccessful: true,
      message: 'Too many login attempts, try again later',
    }),
    loginUser: rateLimit({
      name: 'login-user', windowMs: 15 * MINUTE, max: 5, skipSuccessful: true,
      keyGenerator: loginUserKey,
      message: 'Too many login attempts, try again later',
    }),
    register: rateLimit({
      name: 'register', windowMs: HOUR, max: 5,
      message: 'Too many sign-up attempts, try again later',
    }),
    // Not specified in the roadmap: tune these to your real traffic.
    uploads: rateLimit({
      name: 'uploads', windowMs: HOUR, max: 60,
      message: 'Too many uploads, try again later',
    }),
    avatar: rateLimit({
      name: 'avatar', windowMs: HOUR, max: 20,
      message: 'Too many avatar changes, try again later',
    }),
    roomWrites: rateLimit({
      name: 'room-writes', windowMs: MINUTE, max: 30,
      message: 'Too many room changes, slow down',
    }),
  };
}

export function createApp({ trustProxy = env.TRUST_PROXY } = {}) {
  const app = express();

  // Must come before ANY middleware: req.ip (used by every limiter) is computed
  // from this setting. Wrong value = every user shares the proxy's IP (mass
  // lockout) or a client can spoof X-Forwarded-For (limiter bypass).
  app.set('trust proxy', trustProxy);

  const limiters = createLimiters();

  app.disable('x-powered-by');

  // CORS configuration for frontend HTTP requests.
  // Must run before routes and other middleware that may end requests.
  app.use(
    cors({
      origin: env.CORS_ORIGINS,
      methods: [
        'GET',
        'HEAD',
        'POST',
        'PUT',
        'PATCH',
        'DELETE',
        'OPTIONS',
      ],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'Accept',
      ],
      optionsSuccessStatus: 204,
    })
  );

  app.use(helmet());

  if (env.NODE_ENV !== 'test') {
    app.use(morgan(env.isProd ? 'combined' : 'dev'));
  }

  // Raw uploads must be mounted before express.json().
  app.use('/api/uploads', writesOnly(limiters.uploads), uploadsRoutes);
  app.use('/api/users/me/avatar', writesOnly(limiters.avatar));
  app.use('/api/users', avatarRoutes);

  app.use(express.json({ limit: '100kb' }));

  app.use('/health', healthRoutes);

  // After express.json(): the login limiter reads req.body.username.
  app.post('/api/auth/login', limiters.loginIp, limiters.loginUser);
  app.post('/api/auth/register', limiters.register);

  app.use('/api/auth', authRoutes);
  app.use('/api/users', usersRoutes);
  // No REST room-write endpoint exists yet (room changes are socket events), so
  // this guards the ones you add later without touching reads.
  app.use('/api/rooms', writesOnly(limiters.roomWrites), roomsRoutes);
  app.use('/api/execute', executeRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}