// Accounts and sessions (AUTH-01, AUTH-03, AUTH-04).
// Platform role lives on the user; organisation roles live on memberships.

import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose'

export const ORG_ROLES = ['OA', 'ST', 'VI'] as const
export type OrgRole = (typeof ORG_ROLES)[number]

const userSchema = new Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  /** Absent for accounts created with Google */
  passwordHash: { type: String },
  /** Google account id (the ID token's `sub`), AUTH-02 */
  googleSub: { type: String, unique: true, sparse: true },
  platformRole: { type: String, enum: ['PA', null], default: null },
  createdAt: { type: Date, default: () => new Date() },
})
export type UserDoc = InferSchemaType<typeof userSchema> & { _id: Types.ObjectId }
export const User = mongoose.model('User', userSchema)

const membershipSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true },
  orgId: { type: Schema.Types.ObjectId, required: true, index: true },
  role: { type: String, enum: ORG_ROLES, required: true },
})
membershipSchema.index({ userId: 1, orgId: 1 }, { unique: true })
export type MembershipDoc = InferSchemaType<typeof membershipSchema> & { _id: Types.ObjectId }
export const Membership = mongoose.model('Membership', membershipSchema)

/** One login on one device: the refresh-token "family" (AUTH-04). Its id is the JWT `sid`. */
const sessionSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true, index: true },
  createdAt: { type: Date, default: () => new Date() },
  lastUsedAt: { type: Date, default: () => new Date() },
  userAgent: String,
  revokedAt: Date,
  revokedReason: String,
  /** Sessions are deleted 7 days after their last refresh */
  expiresAt: { type: Date, required: true },
})
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const Session = mongoose.model('Session', sessionSchema)

/** Refresh tokens are stored only as SHA-256 hashes. */
const refreshTokenSchema = new Schema({
  hash: { type: String, required: true, unique: true },
  sessionId: { type: Schema.Types.ObjectId, required: true, index: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  usedAt: Date,
  expiresAt: { type: Date, required: true },
})
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const RefreshToken = mongoose.model('RefreshToken', refreshTokenSchema)

/**
 * One Google sign-in in progress (AUTH-02): state, PKCE verifier and nonce stay
 * on the server. Single use, and gone after 10 minutes.
 */
const oauthAttemptSchema = new Schema({
  _id: { type: String, required: true },
  state: { type: String, required: true },
  codeVerifier: { type: String, required: true },
  nonce: { type: String, required: true },
  next: { type: String, required: true },
  /** The web app address the sign-in started from, and the callback URL sent to Google */
  webOrigin: { type: String, required: true },
  redirectUri: { type: String, required: true },
  createdAt: { type: Date, default: () => new Date(), expires: 600 },
})
export const OAuthAttempt = mongoose.model('OAuthAttempt', oauthAttemptSchema)

/** Failed-login counter for rate limiting (AUTH-01); entries expire after a minute */
const loginAttemptSchema = new Schema({
  key: { type: String, required: true, index: true },
  at: { type: Date, default: () => new Date(), expires: 60 },
})
export const LoginAttempt = mongoose.model('LoginAttempt', loginAttemptSchema)
