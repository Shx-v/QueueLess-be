// Business rules for tokens and counters (FEATURES P0). Every query is scoped
// by orgId; every state change is a conditional, atomic update so concurrent
// requests can't double-claim or skip the state table.

import mongoose, { type Types } from 'mongoose'
import { conflict, HttpError, notFound } from '../lib/http.ts'
import { Membership, type OrgRole } from './auth/auth.models.ts'
import {
  ACTIVE_STATES,
  Counter,
  DailySeq,
  Org,
  Service,
  Token,
  type OrgDoc,
  type ServiceDoc,
  type TokenDoc,
  type TokenState,
} from '../models.ts'

// --- State machine (FEATURES §1, "Allowed transitions") ----------------------

const ALLOWED: Record<TokenState, TokenState[]> = {
  WAITING_REMOTE: ['WAITING', 'CANCELLED', 'EXPIRED'],
  WAITING: ['CALLED', 'CANCELLED', 'EXPIRED'],
  CALLED: ['SERVING', 'WAITING', 'DROPPED', 'CANCELLED'],
  SERVING: ['COMPLETED', 'TRANSFERRED'],
  COMPLETED: [],
  TRANSFERRED: [],
  DROPPED: [],
  CANCELLED: [],
  EXPIRED: [],
}
const fromStatesFor = (to: TokenState) =>
  (Object.keys(ALLOWED) as TokenState[]).filter((from) => ALLOWED[from].includes(to))

/**
 * Moves a token to `to` only if its current state allows it, in one atomic
 * update. Returns the updated token, or throws 404 / 409.
 */
async function transition(
  orgId: Types.ObjectId,
  tokenId: string,
  to: TokenState,
  set: Record<string, unknown> = {},
  unset: string[] = [],
) {
  const updated = await Token.findOneAndUpdate(
    { _id: tokenId, orgId, state: { $in: fromStatesFor(to) } },
    {
      $set: { state: to, active: ACTIVE_STATES.includes(to), ...set },
      ...(unset.length ? { $unset: Object.fromEntries(unset.map((k) => [k, 1])) } : {}),
    },
    { new: true },
  ).lean<TokenDoc>()
  if (updated) return updated
  const existing = await Token.findOne({ _id: tokenId, orgId }).lean<TokenDoc>()
  if (!existing) throw notFound('Token')
  throw conflict(`A ${existing.state.toLowerCase()} token can't become ${to.toLowerCase()}.`)
}

// --- Lookups ------------------------------------------------------------------

export async function orgBySlug(slug: string) {
  const org = await Org.findOne({ slug }).lean<OrgDoc>()
  if (!org) throw notFound('Organisation')
  return org
}

async function serviceIn(orgId: Types.ObjectId, serviceId: string) {
  const s = await Service.findOne({ _id: serviceId, orgId }).lean<ServiceDoc>()
  if (!s) throw notFound('Service')
  return s
}

async function counterIn(orgId: Types.ObjectId, counterId: string) {
  const c = await Counter.findOne({ _id: counterId, orgId }).lean()
  if (!c) throw notFound('Counter')
  return c
}

const ORDER = { joinedAt: 1, seq: 1 } as const

export const waitingTokens = (orgId: Types.ObjectId, serviceId: Types.ObjectId) =>
  Token.find({ orgId, serviceId, state: 'WAITING' }).sort(ORDER).lean<TokenDoc[]>()

export const openCountersFor = (orgId: Types.ObjectId, serviceId: Types.ObjectId) =>
  Counter.countDocuments({ orgId, status: 'OPEN', heldBy: { $ne: null }, serviceIds: serviceId })

// --- Estimates (EST-02) ----------------------------------------------------------

export interface WaitEstimate {
  minMinutes: number
  maxMinutes: number
}

const roundTo5 = (m: number) => Math.round(m / 5) * 5

/** ceil(peopleAhead / openCounters) × avgServiceTime, as a range; null with no counter open */
export function estimate(avgServiceMinutes: number, peopleAhead: number, openCounters: number): WaitEstimate | null {
  if (openCounters === 0) return null
  const est = Math.ceil(peopleAhead / openCounters) * avgServiceMinutes
  const min = roundTo5(est)
  return { minMinutes: min, maxMinutes: Math.max(min + 5, roundTo5(est + avgServiceMinutes)) }
}

// --- Joining (JOIN-01, JOIN-03) -----------------------------------------------------

function dayKey(timeZone: string, date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

/** Atomic daily number: two visitors joining at once never get the same one. */
async function nextSeq(service: ServiceDoc, timeZone: string) {
  const doc = await DailySeq.findOneAndUpdate(
    { _id: `${service._id}:${dayKey(timeZone)}` },
    { $inc: { seq: 1 } },
    { upsert: true, new: true },
  ).lean()
  return doc!.seq
}

const normalisePhone = (phone: string) => phone.replace(/\D/g, '')

export interface Actor {
  userId: string
  name: string
}

/**
 * JOIN-01. Guests are identified by phone; signed-in visitors by user id, and
 * get a VI membership the first time they join a queue in this organisation.
 */
export async function joinQueue(
  org: OrgDoc,
  input: { serviceId: string; name?: string; phone?: string },
  user?: Actor,
) {
  if (org.status === 'SUSPENDED') throw new HttpError(403, 'Service temporarily unavailable')
  const service = await serviceIn(org._id, input.serviceId)
  if (service.status !== 'OPEN') throw conflict(`${service.name} isn't taking new visitors right now.`)

  const guestPhone = user ? undefined : normalisePhone(input.phone ?? '')
  if (!user && (!guestPhone || guestPhone.length < 10 || !input.name?.trim())) {
    throw new HttpError(400, 'Guests need a name and a phone number with at least 10 digits.')
  }
  const activeFilter = user
    ? { orgId: org._id, serviceId: service._id, userId: new mongoose.Types.ObjectId(user.userId), active: true }
    : { orgId: org._id, serviceId: service._id, guestPhone, active: true }
  const existing = await Token.findOne(activeFilter).lean<TokenDoc>()
  if (existing) return { token: existing, created: false }

  if (user) {
    await Membership.updateOne(
      { userId: user.userId, orgId: org._id },
      { $setOnInsert: { role: 'VI' } },
      { upsert: true },
    )
  }

  const [ahead, open] = await Promise.all([
    Token.countDocuments({ orgId: org._id, serviceId: service._id, state: 'WAITING' }),
    openCountersFor(org._id, service._id),
  ])
  const seq = await nextSeq(service, org.timeZone)
  try {
    const created = await Token.create({
      orgId: org._id,
      serviceId: service._id,
      number: `${service.prefix}-${String(seq).padStart(3, '0')}`,
      seq,
      state: 'WAITING', // On-site join. WAITING_REMOTE arrives with JOIN-02 (P1).
      active: true,
      joinedAt: new Date(),
      visitorName: input.name?.trim() || user!.name,
      guest: !user,
      ...(user ? { userId: user.userId } : { guestPhone }),
      estimateAtJoin: estimate(service.avgServiceMinutes, ahead, open)?.minMinutes,
    })
    return { token: created.toObject() as TokenDoc, created: true }
  } catch (e) {
    // Lost a race with the same person joining twice: the unique index wins
    if ((e as { code?: number }).code === 11000) {
      const token = await Token.findOne(activeFilter).lean<TokenDoc>()
      if (token) return { token, created: false }
    }
    throw e
  }
}

export const cancelToken = (org: OrgDoc, tokenId: string) =>
  transition(org._id, tokenId, 'CANCELLED', {}, ['counterId'])

// --- Counters (STF-01) ---------------------------------------------------------------

/** Claimed atomically: only one staff member can hold a counter. */
export async function claimCounter(org: OrgDoc, counterId: string, staff: Actor) {
  const claimed = await Counter.findOneAndUpdate(
    { _id: counterId, orgId: org._id, heldByUserId: { $in: [null, staff.userId] } },
    { $set: { heldByUserId: staff.userId, heldBy: staff.name, status: 'OPEN' } },
    { new: true },
  ).lean()
  if (claimed) return claimed
  const c = await counterIn(org._id, counterId)
  throw conflict(`${c.name} is already held by ${c.heldBy}.`)
}

/** Staff act only at the counter they hold; an Org Admin can act at any counter. */
function assertHolder(counter: { name: string; heldByUserId?: unknown }, staff: Actor, role: OrgRole) {
  if (role === 'OA') return
  if (!counter.heldByUserId || String(counter.heldByUserId) !== staff.userId) {
    throw new HttpError(403, `You're not signed in to ${counter.name}.`)
  }
}

/** For arrived / complete / recall: the token must be at a counter the caller holds. */
async function assertTokenAtMyCounter(org: OrgDoc, tokenId: string, staff: Actor, role: OrgRole) {
  const token = await Token.findOne({ _id: tokenId, orgId: org._id }, { counterId: 1 }).lean()
  if (!token) throw notFound('Token')
  if (role === 'OA') return
  const counter = token.counterId ? await Counter.findOne({ _id: token.counterId, orgId: org._id }).lean() : null
  if (!counter) throw conflict('This token is not at a counter.')
  assertHolder(counter, staff, role)
}

/** Releases a counter; its CALLED tokens go back to WAITING at their original place. */
export async function releaseCounter(org: OrgDoc, counterId: string, staff: Actor, role: OrgRole) {
  const counter = await counterIn(org._id, counterId)
  assertHolder(counter, staff, role)
  const session = await mongoose.startSession()
  try {
    return await session.withTransaction(async () => {
      if (await Token.exists({ orgId: org._id, counterId: counter._id, state: 'SERVING' }).session(session)) {
        throw conflict('Complete the visitor you are serving before signing out.')
      }
      // joinedAt is unchanged, so RULE-01 order puts them back where they were
      await Token.updateMany(
        { orgId: org._id, counterId: counter._id, state: 'CALLED' },
        { $set: { state: 'WAITING', active: true }, $unset: { counterId: 1, calledAt: 1 } },
        { session },
      )
      return Counter.findOneAndUpdate(
        { _id: counter._id, orgId: org._id },
        { $set: { heldBy: null, heldByUserId: null, status: 'CLOSED' } },
        { new: true, session },
      ).lean()
    })
  } finally {
    await session.endSession()
  }
}

// --- Staff actions (STF-02, STF-03, RULE-01, RULE-02) -------------------------------------

/** The server picks the next token: oldest WAITING across the counter's services. */
export async function callNext(org: OrgDoc, counterId: string, staff: Actor, role: OrgRole) {
  const counter = await counterIn(org._id, counterId)
  if (!counter.heldByUserId) throw conflict('Sign in to this counter first.')
  assertHolder(counter, staff, role)
  if (await Token.exists({ orgId: org._id, counterId: counter._id, state: { $in: ['CALLED', 'SERVING'] } })) {
    throw conflict('Finish the current visitor before calling the next one.')
  }
  // Atomic claim: two counters pressing at the same moment never get the same token
  const token = await Token.findOneAndUpdate(
    { orgId: org._id, serviceId: { $in: counter.serviceIds }, state: 'WAITING' },
    { $set: { state: 'CALLED', counterId: counter._id, calledAt: new Date() } },
    { sort: ORDER, new: true },
  ).lean<TokenDoc>()
  if (!token) throw conflict('Nobody is waiting.')
  return token
}

export async function markArrived(org: OrgDoc, tokenId: string, staff: Actor, role: OrgRole) {
  await assertTokenAtMyCounter(org, tokenId, staff, role)
  return transition(org._id, tokenId, 'SERVING', { serviceStartedAt: new Date() })
}

export async function completeToken(org: OrgDoc, tokenId: string, staff: Actor, role: OrgRole) {
  await assertTokenAtMyCounter(org, tokenId, staff, role)
  const token = await transition(org._id, tokenId, 'COMPLETED', { serviceEndedAt: new Date() })
  // EST-01: moving average with α = 0.2; values over 5× the average are left out
  const took = (token.serviceEndedAt!.getTime() - token.serviceStartedAt!.getTime()) / 60_000
  await Service.updateOne(
    { _id: token.serviceId, orgId: org._id, avgServiceMinutes: { $gte: took / 5 } },
    [{ $set: { avgServiceMinutes: { $add: [{ $multiply: ['$avgServiceMinutes', 0.8] }, took * 0.2] } } }],
    { updatePipeline: true },
  )
  return token
}

/** Sends the call again (the stream emits token.called); doesn't reset anything. */
export async function recallToken(org: OrgDoc, tokenId: string, staff: Actor, role: OrgRole) {
  await assertTokenAtMyCounter(org, tokenId, staff, role)
  const token = await Token.findOneAndUpdate(
    { _id: tokenId, orgId: org._id, state: 'CALLED' },
    { $set: { recalledAt: new Date() } },
    { new: true },
  ).lean<TokenDoc>()
  if (token) return token
  if (!(await Token.exists({ _id: tokenId, orgId: org._id }))) throw notFound('Token')
  throw conflict('Only a called token can be recalled.')
}
