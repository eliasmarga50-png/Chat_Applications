import { AppError } from '../utils/AppError.js';
import { getRedisClient } from '../config/redis.js';

const CONSUME_FIXED_WINDOW = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
  local ttl = redis.call('PTTL', KEYS[1])
  return { count, ttl }
`;

// Gives one hit back (used so successful logins don't eat the failed-login budget).
// Only touches a key that still exists, never goes below 0, and never strips the
// TTL: a counter without an expiry would block that key forever.
const REFUND_FIXED_WINDOW = `
  if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
  local count = redis.call('DECR', KEYS[1])
  if count < 0 then
    local ttl = redis.call('PTTL', KEYS[1])
    if ttl > 0 then
      redis.call('SET', KEYS[1], '0')
      redis.call('PEXPIRE', KEYS[1], ttl)
    else
      redis.call('DEL', KEYS[1])
    end
    return 0
  end
  return count
`;

const redisKey = (key) => `devchat:rate:${key}`;

export async function consumeRateLimitWithClient(client, { key, windowMs, max }) {
  const result = await client.eval(CONSUME_FIXED_WINDOW, {
    keys: [redisKey(key)],
    arguments: [String(windowMs)],
  });

  return {
    allowed: Number(result[0]) <= max,
    count: Number(result[0]),
    retryAfterMs: Math.max(0, Number(result[1])),
  };
}

export async function consumeRateLimit({ key, windowMs, max }) {
  try {
    return await consumeRateLimitWithClient(getRedisClient(), { key, windowMs, max });
  } catch (error) {
    console.error('[rate-limit] Redis operation failed:', error.message);
    throw new AppError('Rate limiting service unavailable', 503, 'RATE_LIMIT_UNAVAILABLE');
  }
}

// Best-effort: a failed refund only makes the limiter slightly stricter.
async function refundRateLimit(key) {
  try {
    await getRedisClient().eval(REFUND_FIXED_WINDOW, { keys: [redisKey(key)] });
  } catch (error) {
    console.error('[rate-limit] refund failed:', error.message);
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Apply a limiter to state-changing requests only; reads pass straight through.
export function writesOnly(limiter) {
  return (req, res, next) => (SAFE_METHODS.has(req.method) ? next() : limiter(req, res, next));
}

// Options:
//   name            Counter namespace. Give every limiter its own name: two limiters
//                   on the same path would otherwise share one Redis counter.
//                   Defaults to req.baseUrl (the original behaviour).
//   keyGenerator    (req) => string. Who is being limited, e.g. IP + username.
//                   Defaults to req.user.id, then req.ip. A falsy result falls back
//                   to the default.
//   skipSuccessful  Refund the hit when the response is < 400, so only failed
//                   requests (bad logins) count against the budget.
export function rateLimit({
  windowMs,
  max,
  name,
  keyGenerator,
  skipSuccessful = false,
  code = 'RATE_LIMITED',
  message = 'Too many requests',
}) {
  if (!Number.isInteger(windowMs) || windowMs < 1 || !Number.isInteger(max) || max < 1) {
    throw new TypeError('rateLimit requires positive integer windowMs and max');
  }
  if (keyGenerator !== undefined && typeof keyGenerator !== 'function') {
    throw new TypeError('rateLimit keyGenerator must be a function');
  }

  return async (req, res, next) => {
    try {
      const identity = (keyGenerator ? await keyGenerator(req) : undefined)
        || req.user?.id
        || req.ip
        || req.socket.remoteAddress
        || 'unknown';
      const key = `rest:${name ?? (req.baseUrl || '')}:${identity}`;
      const result = await consumeRateLimit({ key, windowMs, max });

      if (!result.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        throw new AppError(message, 429, code);
      }

      if (skipSuccessful) {
        res.once('finish', () => {
          if (res.statusCode < 400) refundRateLimit(key);
        });
      }

      return next();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('Rate limiting service unavailable', 503, 'RATE_LIMIT_UNAVAILABLE');
    }
  };
}