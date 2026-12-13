import argon2 from 'argon2'
import { createHash, randomBytes } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'
import type { Types } from 'mongoose'
import { config } from '../../config.ts'
import { HttpError } from '../../lib/http.ts'
import { Org, type OrgDoc } from '../../models.ts'
import { LoginAttempt, Membership, RefreshToken, Session, User, type UserDoc } from './auth.models.ts'

const ACCESS_TTL = '15m'
const REFRESH_TTL_MS = 7 * 24 * 3600_000
/** A refresh token reused within this window is treated as a race between tabs, not theft */
const REUSE_GRACE_MS = 10_000
const MAX_FAILED_LOGINS_PER_MINUTE = 5

const secret = new TextEncoder().encode(config.JWT_SECRET)
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex')

export const hashPassword = (password: string) => argon2.hash(password, { type: argon2.argon2id })

// --- Access tokens (AUTH-03) ---------------------------------------------------------

export interface AccessClaims {
  sub: string
  platformRole: 'PA' | null
  sid: string
}

/** Identity and platform role only. Org roles are checked per request against memberships. */
function signAccessToken(user: UserDoc, sessionId: Types.ObjectId) {
  return new SignJWT({ platformRole: user.platformRole ?? null, sid: sessionId.toString() })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user._id.toString())
    .setIssuedAt()
    .setExpirationTime(ACCESS_TTL)
    .sign(secret)
}

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] })
    return { sub: payload.sub!, platformRole: (payload.platformRole as 'PA' | null) ?? null, sid: payload.sid as string }
  } catch {
    throw new HttpError(401, 'Your session has expired. Please sign in again.')
  }
}

// --- Refresh tokens (AUTH-04) ----------------------------------------------------------

async function issueRefreshToken(userId: Types.ObjectId, sessionId: Types.ObjectId) {
  const token = randomBytes(32).toString('base64url')
  await RefreshToken.create({
    hash: sha256(token),
    sessionId,
    userId,
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
  })
  await Session.updateOne(
    { _id: sessionId },
    { $set: { lastUsedAt: new Date(), expiresAt: new Date(Date.now() + REFRESH_TTL_MS) } },
  )
  return token
}

export async function startSession(user: UserDoc, userAgent?: string) {
  const session = await Session.create({
    userId: user._id,
    userAgent,
    expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
  })
  return {
    accessToken: await signAccessToken(user, session._id),
    refreshToken: await issueRefreshToken(user._id, session._id),
  }
}

/**
 * Rotates a refresh token. A token that was already used means it leaked
 * (or two tabs raced): outside the grace window the whole family is revoked.
 */
export async function refresh(presented: string | undefined) {
  if (!presented) throw new HttpError(401, 'Not signed in')
  const now = new Date()
  // Mark used atomically, so only one request can rotate a given token
  const token = await RefreshToken.findOneAndUpdate(
    { hash: sha256(presented), usedAt: null },
    { $set: { usedAt: now } },
  ).lean()

  if (!token) {
    const used = await RefreshToken.findOne({ hash: sha256(presented) }).lean()
    if (!used) throw new HttpError(401, 'Not signed in')
    if (used.usedAt && now.getTime() - used.usedAt.getTime() < REUSE_GRACE_MS) {
      // Another tab just rotated it; that tab's response carries the new cookie
      throw new HttpError(409, 'Refresh already in progress, retry')
    }
    await Session.updateOne(
      { _id: used.sessionId },
      { $set: { revokedAt: now, revokedReason: 'refresh token reuse' } },
    )
    await RefreshToken.deleteMany({ sessionId: used.sessionId })
    throw new HttpError(401, 'This session was ended for your security. Please sign in again.')
  }

  const [session, user] = await Promise.all([
    Session.findById(token.sessionId).lean(),
    User.findById(token.userId).lean<UserDoc>(),
  ])
  if (!session || session.revokedAt || !user) throw new HttpError(401, 'Not signed in')
  return {
    accessToken: await signAccessToken(user, session._id),
    refreshToken: await issueRefreshToken(user._id, session._id),
  }
}

/** Logout: revokes the current family. */
export async function logout(presented: string | undefined) {
  if (!presented) return
  const token = await RefreshToken.findOne({ hash: sha256(presented) }).lean()
  if (!token) return
  await Session.updateOne({ _id: token.sessionId }, { $set: { revokedAt: new Date(), revokedReason: 'logout' } })
  await RefreshToken.deleteMany({ sessionId: token.sessionId })
}

// --- Sign-up and login (AUTH-01) ---------------------------------------------------------

export async function register(input: { name: string; email: string; password: string }, userAgent?: string) {
  const email = input.email.toLowerCase()
  if (await User.exists({ email })) throw new HttpError(409, 'An account with this email already exists.')
  const user = await User.create({ email, name: input.name, passwordHash: await hashPassword(input.password) })
  return startSession(user.toObject() as UserDoc, userAgent)
}

export async function login(input: { email: string; password: string }, ip: string, userAgent?: string) {
  const email = input.email.toLowerCase()
  const key = `${ip}|${email}`
  if ((await LoginAttempt.countDocuments({ key })) >= MAX_FAILED_LOGINS_PER_MINUTE) {
    throw new HttpError(429, 'Too many attempts. Please wait a minute and try again.')
  }
  const user = await User.findOne({ email }).lean<UserDoc>()
  // Same message for unknown email and wrong password
  // Google-only accounts have no password; they fail like a wrong one
  const ok = user?.passwordHash ? await argon2.verify(user.passwordHash, input.password) : false
  if (!user || !ok) {
    await LoginAttempt.create({ key })
    throw new HttpError(401, 'Email or password is incorrect.')
  }
  return startSession(user, userAgent)
}

// --- Who am I ------------------------------------------------------------------------------

export async function me(userId: string) {
  const user = await User.findById(userId).lean<UserDoc>()
  if (!user) throw new HttpError(401, 'Not signed in')
  const memberships = await Membership.find({ userId: user._id }).lean()
  const orgs = await Org.find({ _id: { $in: memberships.map((m) => m.orgId) } }).lean<OrgDoc[]>()
  return {
    user: { id: user._id.toString(), email: user.email, name: user.name, platformRole: user.platformRole ?? null },
    memberships: memberships.flatMap((m) => {
      const org = orgs.find((o) => o._id.equals(m.orgId))
      return org ? [{ orgId: org._id.toString(), orgSlug: org.slug, orgName: org.name, role: m.role }] : []
    }),
  }
}
