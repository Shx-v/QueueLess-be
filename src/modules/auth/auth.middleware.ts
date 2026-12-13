// Authorisation middleware (AUTH-03).
// requireOrgRole resolves the org from the URL slug and checks the caller's
// membership on every request, so a role change applies on the next request.

import type { NextFunction, Request, Response } from 'express'
import { HttpError, notFound } from '../../lib/http.ts'
import { Org, type OrgDoc } from '../../models.ts'
import { Membership, User, type OrgRole } from './auth.models.ts'
import { verifyAccessToken, type AccessClaims } from './auth.service.ts'

export interface AuthContext extends AccessClaims {
  name: string
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthContext
    org?: OrgDoc
    orgRole?: OrgRole
  }
}

async function readAuth(req: Request): Promise<AuthContext | undefined> {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) return undefined
  const claims = await verifyAccessToken(header.slice(7))
  const user = await User.findById(claims.sub, { name: 1 }).lean()
  if (!user) throw new HttpError(401, 'Not signed in')
  return { ...claims, name: user.name }
}

/** Requires a valid access token. */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  req.auth = await readAuth(req)
  if (!req.auth) throw new HttpError(401, 'Sign in to continue.')
  next()
}

/** Reads the access token if there is one; guests continue without it. */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  req.auth = await readAuth(req)
  next()
}

export function requirePlatformRole(role: 'PA') {
  return async (req: Request, res: Response, next: NextFunction) => {
    await requireAuth(req, res, () => {})
    if (req.auth!.platformRole !== role) throw new HttpError(403, "You don't have access to this.")
    next()
  }
}

/**
 * Loads the org from :slug and the caller's membership in it. No membership
 * (or the wrong role) answers 404, not 403, so the response doesn't confirm
 * that the resource exists. A Platform Admin gets no access through this path.
 */
export function requireOrgRole(...roles: OrgRole[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    await requireAuth(req, res, () => {})
    const org = await Org.findOne({ slug: req.params.slug }).lean<OrgDoc>()
    if (!org) throw notFound('Organisation')
    const membership = await Membership.findOne({ userId: req.auth!.sub, orgId: org._id }).lean()
    if (!membership || !roles.includes(membership.role)) throw notFound('Organisation')
    req.org = org
    req.orgRole = membership.role
    next()
  }
}
