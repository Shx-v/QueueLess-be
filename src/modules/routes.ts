// REST routes. Public routes resolve the org from the URL slug; protected ones
// go through requireOrgRole, which also checks the caller's membership in it.

import { Router, type Request } from 'express'
import mongoose from 'mongoose'
import { z } from 'zod'
import { objectId, parse } from '../lib/http.ts'
import { optionalAuth, requireAuth, requireOrgRole, requirePlatformRole } from './auth/auth.middleware.ts'
import { authRouter } from './auth/auth.routes.ts'
import { counterDto, orgDto, tokenDto } from './dto.ts'
import * as queue from './queue.service.ts'
import { streamHandler } from './stream.ts'
import * as views from './views.ts'

export const router = Router()

const slugParam = z.object({ slug: z.string().min(1).max(64) })
const org = (req: Request) => queue.orgBySlug(parse(slugParam, req.params).slug)
const idParam = (req: Request, name: string) => parse(objectId, req.params[name])
/** The signed-in caller, for routes behind requireAuth / requireOrgRole */
const actor = (req: Request): queue.Actor => ({ userId: req.auth!.sub, name: req.auth!.name })

const staff = requireOrgRole('ST', 'OA')
const orgAdmin = requireOrgRole('OA')

/** Liveness and readiness for the container: 503 until MongoDB is connected */
router.get('/health', (_req, res) => {
  const db = mongoose.connection.readyState === 1
  res.status(db ? 200 : 503).json({ ok: db })
})

router.use('/auth', authRouter)

// --- Platform Admin -------------------------------------------------------------------

router.get('/platform/overview', requirePlatformRole('PA'), async (_req, res) => {
  res.json(await views.platformOverview())
})

// --- Organisation, public ---------------------------------------------------------------

router.get('/orgs/:slug', async (req, res) => {
  res.json(orgDto(await org(req)))
})

router.get('/orgs/:slug/services', async (req, res) => {
  res.json(await views.services(await org(req)))
})

router.get('/orgs/:slug/services/summary', async (req, res) => {
  res.json(await views.serviceSummaries(await org(req)))
})

// DSP-01. Token numbers only. TODO(AUTH-06): require a paired display device token.
router.get('/orgs/:slug/display', async (req, res) => {
  res.json(await views.displayBoard(await org(req)))
})

// Events carry ids only, never names, so the stream is open to guests too.
router.get('/orgs/:slug/stream', async (req, res) => {
  const o = await org(req)
  streamHandler(o._id.toString())(req, res)
})

// --- Visitor (guest or signed in) ----------------------------------------------------------

const JoinBody = z.object({
  serviceId: objectId,
  name: z.string().trim().max(80).optional(),
  phone: z.string().max(30).optional(),
})

router.post('/orgs/:slug/tokens', optionalAuth, async (req, res) => {
  const user = req.auth ? actor(req) : undefined
  const { token, created } = await queue.joinQueue(await org(req), parse(JoinBody, req.body), user)
  res.status(created ? 201 : 200).json(tokenDto(token))
})

/** Signed-in visitors see all their tokens in one place (JOIN-01) */
router.get('/orgs/:slug/my-tokens', requireAuth, async (req, res) => {
  res.json(await views.myActiveTokens(await org(req), req.auth!.sub))
})

// The token id in the link is the visitor's access key (guest mode)
router.get('/orgs/:slug/tokens/:tokenId', async (req, res) => {
  res.json(await views.myToken(await org(req), idParam(req, 'tokenId')))
})

router.post('/orgs/:slug/tokens/:tokenId/cancel', async (req, res) => {
  res.json(tokenDto(await queue.cancelToken(await org(req), idParam(req, 'tokenId'))))
})

// --- Staff (ST, OA) ----------------------------------------------------------------------------

router.get('/orgs/:slug/counters', staff, async (req, res) => {
  res.json(await views.counters(req.org!))
})

router.get('/orgs/:slug/counters/:counterId/queue', staff, async (req, res) => {
  res.json(await views.counterQueue(req.org!, idParam(req, 'counterId')))
})

router.post('/orgs/:slug/counters/:counterId/claim', staff, async (req, res) => {
  res.json(counterDto(await queue.claimCounter(req.org!, idParam(req, 'counterId'), actor(req))))
})

router.post('/orgs/:slug/counters/:counterId/release', staff, async (req, res) => {
  const counter = await queue.releaseCounter(req.org!, idParam(req, 'counterId'), actor(req), req.orgRole!)
  res.json(counterDto(counter!))
})

router.post('/orgs/:slug/counters/:counterId/call-next', staff, async (req, res) => {
  res.json(tokenDto(await queue.callNext(req.org!, idParam(req, 'counterId'), actor(req), req.orgRole!)))
})

router.post('/orgs/:slug/tokens/:tokenId/arrived', staff, async (req, res) => {
  res.json(tokenDto(await queue.markArrived(req.org!, idParam(req, 'tokenId'), actor(req), req.orgRole!)))
})

router.post('/orgs/:slug/tokens/:tokenId/complete', staff, async (req, res) => {
  res.json(tokenDto(await queue.completeToken(req.org!, idParam(req, 'tokenId'), actor(req), req.orgRole!)))
})

router.post('/orgs/:slug/tokens/:tokenId/recall', staff, async (req, res) => {
  res.json(tokenDto(await queue.recallToken(req.org!, idParam(req, 'tokenId'), actor(req), req.orgRole!)))
})

// --- Org Admin (OA) --------------------------------------------------------------------------

router.get('/orgs/:slug/overview', orgAdmin, async (req, res) => {
  res.json(await views.orgOverview(req.org!))
})
