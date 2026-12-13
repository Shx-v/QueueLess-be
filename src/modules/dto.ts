// What the API sends. These shapes match queueless-web/src/api/types.ts; once
// zod-to-openapi generates openapi.json, the web app generates its types from it.

import type { CounterDoc, OrgDoc, ServiceDoc, TokenDoc } from '../models.ts'

export const orgDto = (o: OrgDoc) => ({
  id: o._id.toString(),
  slug: o.slug,
  name: o.name,
  timeZone: o.timeZone,
  status: o.status,
})

export const serviceDto = (s: ServiceDoc) => ({
  id: s._id.toString(),
  orgId: s.orgId.toString(),
  name: s.name,
  prefix: s.prefix,
  defaultServiceMinutes: s.defaultServiceMinutes,
  avgServiceMinutes: Math.round(s.avgServiceMinutes * 10) / 10,
  status: s.status,
})

export const counterDto = (c: CounterDoc) => ({
  id: c._id.toString(),
  orgId: c.orgId.toString(),
  name: c.name,
  serviceIds: c.serviceIds.map((id) => id.toString()),
  status: c.status,
  heldBy: c.heldBy ?? null,
  heldByUserId: c.heldByUserId?.toString() ?? null,
})

/** Staff view: includes the visitor's name, never their phone. */
export const tokenDto = (t: TokenDoc) => ({
  id: t._id.toString(),
  orgId: t.orgId.toString(),
  serviceId: t.serviceId.toString(),
  number: t.number,
  seq: t.seq,
  state: t.state,
  joinedAt: t.joinedAt.toISOString(),
  calledAt: t.calledAt?.toISOString(),
  serviceStartedAt: t.serviceStartedAt?.toISOString(),
  serviceEndedAt: t.serviceEndedAt?.toISOString(),
  counterId: t.counterId?.toString(),
  visitorName: t.visitorName,
  guest: t.guest,
})

/** Public view (visitors, display): token numbers only, never names (LIVE-01, DSP-01). */
export const publicTokenDto = (t: TokenDoc) => ({
  id: t._id.toString(),
  number: t.number,
  serviceId: t.serviceId.toString(),
  state: t.state,
  counterId: t.counterId?.toString(),
})
