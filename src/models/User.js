
import mongoose from 'mongoose';

const { Schema } = mongoose;

const userSchema = new Schema(
  {
    username: {
      type: String,
      required: [true, 'Username is required'],
      trim: true,
      lowercase: true,
      minlength: [3, 'Username must be at least 3 characters'],
      maxlength: [32, 'Username must be at most 32 characters'],
      match: [
        /^[a-z0-9_]+$/,
        'Username may only contain letters, numbers and underscores'
      ],
    },

    email: {
      type: String,
      required: [true, 'Email is required'],
      trim: true,
      lowercase: true,
      maxlength: [254, 'Email is too long'],
      match: [
        /^\S+@\S+\.\S+$/,
        'Email is not valid'
      ],
    },

    // Excluded from normal query results unless explicitly selected.
    passwordHash: {
      type: String,
      required: true,
      select: false
    },

    displayName: {
      type: String,
      trim: true,
      maxlength: 64
    },

    avatarUrl: {
      type: String,
      trim: true,
      maxlength: 2048
    },

    avatarStoredName: {
      type: String,
      select: false
    },

    avatarMimeType: {
      type: String,
      select: false
    },

    bio: {
      type: String,
      trim: true,
      maxlength: [500, 'Bio must be at most 500 characters'],
      default: ''
    },

    skills: {
      type: [String],
      default: [],
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length <= 20,
        message: 'You can add at most 20 skills'
      }
    },

    githubUrl: {
      type: String,
      trim: true,
      maxlength: [2048, 'GitHub URL is too long'],
      default: ''
    },

    portfolioUrl: {
      type: String,
      trim: true,
      maxlength: [2048, 'Portfolio URL is too long'],
      default: ''
    },

    role: {
      type: String,
      enum: ['member', 'moderator', 'admin'],
      default: 'member'
    },

    lastSeenAt: {
      type: Date
    },
  },
  { timestamps: true }
);

// Database-level uniqueness constraints.
userSchema.index({ username: 1 }, { unique: true });
userSchema.index({ email: 1 }, { unique: true });

// Hide sensitive and internal fields when serializing documents.
userSchema.set('toJSON', {
  transform(_doc, ret) {
    delete ret.passwordHash;
    delete ret.avatarStoredName;
    delete ret.avatarMimeType;
    delete ret.__v;
    return ret;
  },
});

export const User =
  mongoose.models.User ?? mongoose.model('User', userSchema);
