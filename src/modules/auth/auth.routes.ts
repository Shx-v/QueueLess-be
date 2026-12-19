import { Router, type CookieOptions, type Response } from 'express'
import { z } from 'zod'
import { config, googleEnabled } from '../../config.ts'
import { HttpError, parse } from '../../lib/http.ts'
import { logger } from '../../lib/logger.ts'
import { requireAuth } from './auth.middleware.ts'
import * as auth from './auth.service.ts'
import * as google from './google.ts'

export const authRouter = Router()

const COOKIE = 'ql_refresh'
const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: true, // browsers accept Secure cookies on http://localhost
  sameSite: 'strict',
  path: '/api/auth',
  maxAge: 7 * 24 * 3600_000,
}

function sendSession(res: Response, tokens: { accessToken: string; refreshToken: string }) {
  res.cookie(COOKIE, tokens.refreshToken, cookieOptions)
  res.json({ accessToken: tokens.accessToken })
}

const email = z.email().max(200)
const RegisterBody = z.object({
  name: z.string().trim().min(1).max(80),
  email,
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
})
const LoginBody = z.object({ email, password: z.string().min(1).max(200) })

authRouter.post('/register', async (req, res) => {
  sendSession(res, await auth.register(parse(RegisterBody, req.body), req.get('user-agent')))
})

authRouter.post('/login', async (req, res) => {
  sendSession(res, await auth.login(parse(LoginBody, req.body), req.ip ?? 'unknown', req.get('user-agent')))
})

authRouter.post('/refresh', async (req, res) => {
  try {
    sendSession(res, await auth.refresh(req.cookies?.[COOKIE]))
  } catch (e) {
    // Don't leave a dead cookie behind, except when another tab is mid-refresh
    if ((e as { status?: number }).status === 401) res.clearCookie(COOKIE, { ...cookieOptions, maxAge: undefined })
    throw e
  }
})

authRouter.post('/logout', async (req, res) => {
  await auth.logout(req.cookies?.[COOKIE])
  res.clearCookie(COOKIE, { ...cookieOptions, maxAge: undefined })
  res.status(204).end()
})

authRouter.get('/me', requireAuth, async (req, res) => {
  res.json(await auth.me(req.auth!.sub))
})

// ---- Google sign-in (AUTH-02) ----

/** Lets the web app show the Google button only when it's configured */
authRouter.get('/providers', (_req, res) => {
  res.json({ google: googleEnabled })
})

const OAUTH_COOKIE = 'ql_oauth'
const oauthCookie: CookieOptions = {
  httpOnly: true,
  secure: true,
  // Lax, not Strict: a Strict cookie isn't sent when Google redirects back here
  sameSite: 'lax',
  path: '/api/auth/google',
  maxAge: 10 * 60_000,
}
/**
 * Which web app address started this sign-in: the Referer's origin when it's
 * one of WEB_ORIGIN (so it can't redirect anywhere else), otherwise the default.
 */
function webOriginOf(referer: string | undefined) {
  try {
    const origin = new URL(referer ?? '').origin
    if (config.WEB_ORIGINS.includes(origin)) return origin
  } catch {
    // no or bad Referer
  }
  return config.WEB_ORIGIN
}
/** Only same-app paths, so ?next= can't send someone to another site */
const safeNext = (v: unknown) => (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') ? v : '/')

authRouter.get('/google', async (req, res) => {
  if (!googleEnabled) throw new HttpError(404, 'Google sign-in is not configured')
  const { attemptId, url } = await google.begin(safeNext(req.query.next), webOriginOf(req.get('referer')))
  res.cookie(OAUTH_COOKIE, attemptId, oauthCookie)
  res.redirect(url)
})

authRouter.get('/google/callback', async (req, res) => {
  res.clearCookie(OAUTH_COOKIE, { ...oauthCookie, maxAge: undefined })
  // This is a browser navigation, so errors go back to the sign-in page, not as JSON
  try {
    const q = req.query as Record<string, string | undefined>
    const { user, next, webOrigin } = await google.complete(req.cookies?.[OAUTH_COOKIE], q)
    const { refreshToken } = await auth.startSession(user, req.get('user-agent'))
    // The web app picks the session up with /auth/refresh when it loads
    res.cookie(COOKIE, refreshToken, cookieOptions)
    res.redirect(`${webOrigin}${next}`)
  } catch (e) {
    const message = e instanceof HttpError ? e.message : 'Google sign-in failed. Please try again.'
    if (!(e instanceof HttpError)) logger.error(e, 'google callback failed')
    const webOrigin = (e as { webOrigin?: string }).webOrigin ?? config.WEB_ORIGIN
    res.redirect(`${webOrigin}/login?error=${encodeURIComponent(message)}`)
  }
})
