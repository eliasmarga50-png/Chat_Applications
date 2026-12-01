import { Router } from 'express';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

import { User } from '../models/index.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { AppError } from '../utils/AppError.js';
import {
  validateProfileUpdate,
  toPublicProfile,
  streamAvatarUpload,
  removeUserAvatar,
  resolveAvatarFile,
} from '../services/profile.service.js';

export const avatarRoutes = Router();
const usersRoutes = Router();

// POST /api/users/me/avatar (raw image stream, mounted before express.json)
avatarRoutes.post('/me/avatar', requireAuth, async (req, res) => {
  const user = await streamAvatarUpload({
    request: req,
    userId: req.user._id,
    username: req.user.username,
    mimeType: req.headers['content-type'],
  });

  res.status(200).json({
    user: user.toJSON(),
    avatarUrl: user.avatarUrl,
  });
});

// DELETE /api/users/me/avatar
avatarRoutes.delete('/me/avatar', requireAuth, async (req, res) => {
  const user = await removeUserAvatar(req.user._id);

  res.status(200).json({
    user: user.toJSON(),
  });
});

// GET /api/users/:username/avatar (public)
avatarRoutes.get('/:username/avatar', async (req, res) => {
  const { filePath, mimeType } = await resolveAvatarFile(req.params.username);

  res.setHeader('Content-Type', mimeType);
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=3600');

  await pipeline(createReadStream(filePath), res);
});

// GET /api/users/me
usersRoutes.get('/me', requireAuth, async (req, res) => {
  const user = await User.findById(req.user._id);
  if (!user) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  res.status(200).json({ user: user.toJSON() });
});

// PATCH /api/users/me
usersRoutes.patch('/me', requireAuth, async (req, res) => {
  const updates = validateProfileUpdate(req.body);

  const user = await User.findByIdAndUpdate(
    req.user._id,
    { $set: updates },
    { new: true, runValidators: true }
  );

  if (!user) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  res.status(200).json({ user: user.toJSON() });
});

// GET /api/users/:username (public profile)
usersRoutes.get('/:username', async (req, res) => {
  const username = String(req.params.username || '').trim().toLowerCase();
  if (!username) {
    throw new AppError('Username is required', 400, 'VALIDATION_ERROR');
  }

  const user = await User.findOne({ username })
    .select('username displayName bio avatarUrl skills githubUrl portfolioUrl role createdAt')
    .lean();

  if (!user) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  res.status(200).json({ profile: toPublicProfile(user) });
});

export default usersRoutes;
