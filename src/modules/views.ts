// Read models for each screen. Each one is scoped by orgId and returns only
// what that audience may see.

import { notFound } from '../lib/http.ts'
import { Counter, Org, Service, Token, type CounterDoc, type OrgDoc, type ServiceDoc, type TokenDoc } from '../models.ts'
import { counterDto, orgDto, publicTokenDto, serviceDto, tokenDto } from './dto.ts'
import { estimate, openCountersFor, waitingTokens } from './queue.service.ts'
import { activeStreamCount } from './stream.ts'
import { errorsPerMinute } from '../lib/http.ts'

const listServices = (org: OrgDoc) => Service.find({ orgId: org._id }).sort({ order: 1 }).lean<ServiceDoc[]>()
const listCounters = (org: OrgDoc) => Counter.find({ orgId: org._id }).sort({ order: 1 }).lean<CounterDoc[]>()

export async function services(org: OrgDoc) {
  return (await listServices(org)).map(serviceDto)
}

export async function counters(org: OrgDoc) {
  return (await listCounters(org)).map(counterDto)
}

/** JOIN-01 service picker: queue length and the estimate for someone joining now */
export async function serviceSummaries(org: OrgDoc) {
  const list = await listServices(org)
  return Promise.all(
    list.map(async (s) => {
      const [waiting, open] = await Promise.all([
        Token.countDocuments({ orgId: org._id, serviceId: s._id, state: 'WAITING' }),
        openCountersFor(org._id, s._id),
      ])
      return { ...serviceDto(s), waiting, openCounters: open, estimate: estimate(s.avgServiceMinutes, waiting, open) }
    }),
  )
}

/** LIVE-02: the visitor's own token. The token id in the link is the access key. */
export async function myToken(org: OrgDoc, tokenId: string) {
  const token = await Token.findOne({ _id: tokenId, orgId: org._id }).lean<TokenDoc>()
  if (!token) throw notFound('Token')
  const service = await Service.findOne({ _id: token.serviceId, orgId: org._id }).lean<ServiceDoc>()
  const [waiting, open, serving, counter] = await Promise.all([
    waitingTokens(org._id, token.serviceId),
    openCountersFor(org._id, token.serviceId),
    Token.find({ orgId: org._id, serviceId: token.serviceId, state: { $in: ['CALLED', 'SERVING'] } }).lean<TokenDoc[]>(),
    token.counterId ? Counter.findOne({ _id: token.counterId, orgId: org._id }).lean() : null,
  ])
  const idx = waiting.findIndex((t) => t._id.equals(token._id))
  const position = idx >= 0 ? idx + 1 : null
  return {
    token: tokenDto(token),
    serviceName: service?.name ?? '',
    position,
    estimate: position && service ? estimate(service.avgServiceMinutes, position - 1, open) : null,
    nowServing: serving.map((t) => t.number),
    counterName: counter?.name ?? null,
  }
}

/** A signed-in visitor's active tokens in this organisation, newest first */
export async function myActiveTokens(org: OrgDoc, userId: string) {
  const list = await Token.find({ orgId: org._id, userId, active: true }).sort({ joinedAt: -1 }).lean<TokenDoc[]>()
  return list.map(tokenDto)
}

/** STF-02 / STF-04: the counter, who's at it, and the queue for its services */
export async function counterQueue(org: OrgDoc, counterId: string) {
  const counter = await Counter.findOne({ _id: counterId, orgId: org._id }).lean<CounterDoc>()
  if (!counter) throw notFound('Counter')
  const [current, waiting] = await Promise.all([
    Token.find({ orgId: org._id, counterId: counter._id, state: { $in: ['CALLED', 'SERVING'] } }).lean<TokenDoc[]>(),
    Token.find({ orgId: org._id, serviceId: { $in: counter.serviceIds }, state: { $in: ['WAITING', 'WAITING_REMOTE'] } })
      .sort({ joinedAt: 1, seq: 1 })
      .lean<TokenDoc[]>(),
  ])
  return { counter: counterDto(counter), current: current.map(tokenDto), waiting: waiting.map(tokenDto) }
}

/** DSP-01: token numbers and counters only */
export async function displayBoard(org: OrgDoc) {
  const [serviceList, counterList, serving] = await Promise.all([
    listServices(org),
    listCounters(org),
    Token.find({ orgId: org._id, state: { $in: ['CALLED', 'SERVING'] } }).sort({ calledAt: -1 }).lean<TokenDoc[]>(),
  ])
  const counterName = (id?: unknown) => counterList.find((c) => c._id.equals(id as never))?.name ?? ''
  return {
    org: orgDto(org),
    nowServing: serving.map((t) => ({
      token: publicTokenDto(t),
      counterName: counterName(t.counterId),
      calledAt: t.calledAt?.toISOString(),
    })),
    upNext: await Promise.all(
      serviceList
        .filter((s) => s.status !== 'CLOSED')
        .map(async (s) => ({
          service: serviceDto(s),
          tokens: (await Token.find({ orgId: org._id, serviceId: s._id, state: 'WAITING' }).sort({ joinedAt: 1, seq: 1 }).limit(5).lean<TokenDoc[]>()).map(publicTokenDto),
        })),
    ),
  }
}

const startOfToday = () => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d
}

/** ANL-01: per service, people waiting, longest wait, open counters, served today */
export async function orgOverview(org: OrgDoc) {
  const list = await listServices(org)
  return Promise.all(
    list.map(async (s) => {
      const [waiting, open, served] = await Promise.all([
        waitingTokens(org._id, s._id),
        openCountersFor(org._id, s._id),
        Token.countDocuments({ orgId: org._id, serviceId: s._id, state: 'COMPLETED', serviceEndedAt: { $gte: startOfToday() } }),
      ])
      return {
        service: serviceDto(s),
        waiting: waiting.length,
        longestWaitMinutes: waiting.length ? Math.round((Date.now() - waiting[0].joinedAt.getTime()) / 60_000) : 0,
        openCounters: open,
        servedToday: served,
      }
    }),
  )
}

/** PLAT-04: aggregate counts only, no visitor data */
export async function platformOverview() {
  const since30 = new Date(Date.now() - 30 * 24 * 3600_000)
  const [orgs, counts] = await Promise.all([
    Org.find().sort({ name: 1 }).lean<OrgDoc[]>(),
    Token.aggregate<{ _id: unknown; today: number; last30: number }>([
      { $match: { joinedAt: { $gte: since30 } } },
      {
        $group: {
          _id: '$orgId',
          last30: { $sum: 1 },
          today: { $sum: { $cond: [{ $gte: ['$joinedAt', startOfToday()] }, 1, 0] } },
        },
      },
    ]),
  ])
  return {
    orgs: orgs.map((o) => {
      const c = counts.find((x) => o._id.equals(x._id as never))
      return { ...orgDto(o), tokensToday: c?.today ?? 0, tokens30d: c?.last30 ?? 0 }
    }),
    activeStreams: activeStreamCount(),
    errorsPerMinute: errorsPerMinute(),
  }
}
