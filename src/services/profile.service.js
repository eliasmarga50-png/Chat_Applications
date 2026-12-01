import { createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { User } from '../models/index.js';
import { UPLOAD_DIR } from '../config/storage.js';
import { AppError } from '../utils/AppError.js';

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const MAX_BIO_LENGTH = 500;
export const MAX_DISPLAY_NAME_LENGTH = 64;
export const MAX_SKILLS_COUNT = 20;
export const MAX_SKILL_LENGTH = 40;
export const MAX_URL_LENGTH = 2048;

const AVATAR_MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function validateOptionalUrl(value, fieldName) {
  if (typeof value !== 'string') {
    throw new AppError(`${fieldName} must be a string`, 400, 'VALIDATION_ERROR');
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  if (trimmed.length > MAX_URL_LENGTH) {
    throw new AppError(`${fieldName} is too long`, 400, 'VALIDATION_ERROR');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError(`${fieldName} must be a valid URL`, 400, 'VALIDATION_ERROR');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError(
      `${fieldName} must start with http:// or https://`,
      400,
      'VALIDATION_ERROR'
    );
  }

  return trimmed;
}

function validateSkills(skills) {
  if (!Array.isArray(skills)) {
    throw new AppError('skills must be an array of strings', 400, 'VALIDATION_ERROR');
  }

  const seen = new Set();
  const normalized = [];

  for (const item of skills) {
    if (typeof item !== 'string') {
      throw new AppError('Each skill must be a string', 400, 'VALIDATION_ERROR');
    }

    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }

    if (trimmed.length > MAX_SKILL_LENGTH) {
      throw new AppError(
        `Each skill must be at most ${MAX_SKILL_LENGTH} characters`,
        400,
        'VALIDATION_ERROR'
      );
    }

    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(trimmed);
    }
  }

  if (normalized.length > MAX_SKILLS_COUNT) {
    throw new AppError(
      `You can add at most ${MAX_SKILLS_COUNT} skills`,
      400,
      'VALIDATION_ERROR'
    );
  }

  return normalized;
}

export function validateProfileUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('Request body must be a JSON object', 400, 'VALIDATION_ERROR');
  }

  const updates = {};

  if ('displayName' in body) {
    if (typeof body.displayName !== 'string') {
      throw new AppError('displayName must be a string', 400, 'VALIDATION_ERROR');
    }
    const trimmed = body.displayName.trim();
    if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
      throw new AppError(
        `displayName must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`,
        400,
        'VALIDATION_ERROR'
      );
    }
    updates.displayName = trimmed;
  }

  if ('bio' in body) {
    if (typeof body.bio !== 'string') {
      throw new AppError('bio must be a string', 400, 'VALIDATION_ERROR');
    }
    const trimmed = body.bio.trim();
    if (trimmed.length > MAX_BIO_LENGTH) {
      throw new AppError(
        `bio must be at most ${MAX_BIO_LENGTH} characters`,
        400,
        'VALIDATION_ERROR'
      );
    }
    updates.bio = trimmed;
  }

  if ('skills' in body) {
    updates.skills = validateSkills(body.skills);
  }

  if ('githubUrl' in body) {
    updates.githubUrl = validateOptionalUrl(body.githubUrl, 'githubUrl');
  }

  if ('portfolioUrl' in body) {
    updates.portfolioUrl = validateOptionalUrl(body.portfolioUrl, 'portfolioUrl');
  }

  return updates;
}

export function toPublicProfile(user) {
  return {
    id: String(user._id ?? user.id),
    username: user.username,
    displayName: user.displayName || user.username,
    bio: user.bio ?? '',
    avatarUrl: user.avatarUrl ?? '',
    skills: Array.isArray(user.skills) ? user.skills : [],
    githubUrl: user.githubUrl ?? '',
    portfolioUrl: user.portfolioUrl ?? '',
    role: user.role ?? 'member',
    createdAt: user.createdAt ?? null,
  };
}

function validateAvatarMimeType(mimeType) {
  const normalized = String(mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (!Object.hasOwn(AVATAR_MIME_EXTENSIONS, normalized)) {
    throw new AppError(
      'Unsupported image type. Allowed formats: JPEG, PNG, WebP, GIF',
      415,
      'UNSUPPORTED_FILE_TYPE'
    );
  }

  return normalized;
}

export async function streamAvatarUpload({
  request,
  userId,
  username,
  mimeType,
}) {
  const normalizedMime = validateAvatarMimeType(mimeType);
  const ext = AVATAR_MIME_EXTENSIONS[normalizedMime];

  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_AVATAR_BYTES) {
    throw new AppError(
      'Avatar exceeds the 5 MB limit',
      413,
      'UPLOAD_TOO_LARGE'
    );
  }

  await mkdir(UPLOAD_DIR, { recursive: true });

  const storedName = `avatar-${randomUUID()}${ext}`;
  const destination = path.join(UPLOAD_DIR, storedName);
  let totalBytes = 0;

  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_AVATAR_BYTES) {
        callback(
          new AppError(
            'Avatar exceeds the 5 MB limit',
            413,
            'UPLOAD_TOO_LARGE'
          )
        );
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      request,
      meter,
      createWriteStream(destination, { flags: 'wx' })
    );

    if (totalBytes === 0) {
      throw new AppError('Empty avatar uploads are not allowed', 400, 'EMPTY_UPLOAD');
    }

    const existing = await User.findById(userId).select('+avatarStoredName');
    if (!existing) {
      throw new AppError('User not found', 404, 'USER_NOT_FOUND');
    }

    const previousStoredName = existing.avatarStoredName;
    const avatarUrl = `/api/users/${encodeURIComponent(username)}/avatar?v=${Date.now()}`;

    existing.avatarStoredName = storedName;
    existing.avatarMimeType = normalizedMime;
    existing.avatarUrl = avatarUrl;
    await existing.save();

    if (previousStoredName) {
      await unlink(path.join(UPLOAD_DIR, path.basename(previousStoredName))).catch(() => {});
    }

    return existing;
  } catch (error) {
    await unlink(destination).catch(() => {});
    throw error;
  }
}

export async function removeUserAvatar(userId) {
  const user = await User.findById(userId).select('+avatarStoredName +avatarMimeType');
  if (!user) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  const previousStoredName = user.avatarStoredName;
  user.avatarStoredName = undefined;
  user.avatarMimeType = undefined;
  user.avatarUrl = '';
  await user.save();

  if (previousStoredName) {
    await unlink(path.join(UPLOAD_DIR, path.basename(previousStoredName))).catch(() => {});
  }

  return user;
}

export async function resolveAvatarFile(username) {
  const normalized = String(username || '').trim().toLowerCase();
  if (!normalized) {
    throw new AppError('Username is required', 400, 'VALIDATION_ERROR');
  }

  const user = await User.findOne({ username: normalized })
    .select('avatarStoredName avatarMimeType')
    .lean();

  if (!user || !user.avatarStoredName) {
    throw new AppError('Avatar not found', 404, 'AVATAR_NOT_FOUND');
  }

  const filePath = path.join(UPLOAD_DIR, path.basename(user.avatarStoredName));
  try {
    await stat(filePath);
  } catch {
    throw new AppError('Avatar file not found', 404, 'AVATAR_NOT_FOUND');
  }

  return {
    filePath,
    mimeType: user.avatarMimeType || 'application/octet-stream',
  };
}
