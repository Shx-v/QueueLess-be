// Google sign-in (AUTH-02): OAuth 2.0 Authorization Code flow with PKCE,
// written out by hand so every step is visible (TECH_STACK: no Passport).
//
//   1. begin():    make state, a PKCE verifier and a nonce; keep them in an
//                  OAuthAttempt record; send the browser to Google.
//   2. complete(): on Google's redirect back, check state, swap the code (plus
//                  the verifier) for tokens, check the ID token, find or create
//                  the user.

import { createHash, randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { config, googleRedirectUriFor } from '../../config.ts'
import { HttpError } from '../../lib/http.ts'
import { OAuthAttempt, User } from './auth.models.ts'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
// Google's signing keys; jose caches them and refetches when the key id changes
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))

const random = () => randomBytes(32).toString('base64url')
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url')

/**
 * Step 1. webOrigin is the web app address the person came from (one of
 * WEB_ORIGIN). Returns the attempt id (for the Lax cookie) and the URL to send
 * the browser to.
 */
export async function begin(next: string, webOrigin: string) {
  const attempt = await OAuthAttempt.create({
    _id: random(),
    state: random(),
    codeVerifier: random(),
    nonce: random(),
    next,
    webOrigin,
    redirectUri: googleRedirectUriFor(webOrigin),
  })
  const url = new URL(AUTH_URL)
  url.search = new URLSearchParams({
    client_id: config.GOOGLE_CLIENT_ID!,
    redirect_uri: attempt.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: s256(attempt.codeVerifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()
  return { attemptId: attempt._id, url: url.toString() }
}

/**
 * Step 2. Returns the signed-in user and where to send them in the web app.
 * Errors carry webOrigin when known, so the person goes back to the right site.
 */
export async function complete(attemptId: string | undefined, query: { code?: string; state?: string; error?: string }) {
  // Single use: deleting it as we read it means a replayed callback finds nothing
  const attempt = attemptId ? await OAuthAttempt.findByIdAndDelete(attemptId) : null
  if (!attempt) throw new HttpError(400, 'The sign-in took too long or was already used. Please try again.')
  try {
    return await finish(attempt, query)
  } catch (e) {
    throw Object.assign(e as Error, { webOrigin: attempt.webOrigin })
  }
}

interface Attempt {
  state: string
  codeVerifier: string
  nonce: string
  next: string
  webOrigin: string
  redirectUri: string
}

async function finish(attempt: Attempt, query: { code?: string; state?: string; error?: string }) {
  if (query.error) throw new HttpError(400, 'Google sign-in was cancelled.')
  if (!query.code || !query.state || query.state !== attempt.state) {
    throw new HttpError(400, 'Google sign-in could not be verified. Please try again.')
  }

  // Swap the code for tokens. The verifier proves we're the ones who started this.
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: query.code,
      client_id: config.GOOGLE_CLIENT_ID!,
      client_secret: config.GOOGLE_CLIENT_SECRET!,
      redirect_uri: attempt.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: attempt.codeVerifier,
    }),
  })
  if (!res.ok) throw new HttpError(502, 'Google sign-in failed. Please try again.')
  const { id_token } = (await res.json()) as { id_token?: string }
  if (!id_token) throw new HttpError(502, 'Google sign-in failed. Please try again.')

  // Check the ID token: signature, iss, aud and exp (jose), then nonce and email_verified
  const { payload } = await jwtVerify(id_token, googleKeys, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: config.GOOGLE_CLIENT_ID!,
  }).catch(() => {
    throw new HttpError(400, 'Google sign-in could not be verified. Please try again.')
  })
  const claims = payload as { sub: string; email?: string; email_verified?: boolean; name?: string; nonce?: string }
  if (claims.nonce !== attempt.nonce) throw new HttpError(400, 'Google sign-in could not be verified.')
  if (!claims.email || claims.email_verified !== true) {
    throw new HttpError(400, 'Your Google account email is not verified.')
  }

  // Later sign-ins match on Google's sub, never on email
  let user = await User.findOne({ googleSub: claims.sub })
  if (!user) {
    const email = claims.email.toLowerCase()
    const existing = await User.findOne({ email })
    if (existing) {
      // AUTH-05: link only after the person proves they own the password account
      throw new HttpError(
        409,
        `An account for ${email} already exists. Sign in with your password; linking Google to it isn't available yet.`,
      )
    }
    user = await User.create({ email, name: claims.name?.trim() || email.split('@')[0], googleSub: claims.sub })
  }
  return { user, next: attempt.next, webOrigin: attempt.webOrigin }
}
