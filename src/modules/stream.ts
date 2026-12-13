// LIVE-01: Server-Sent Events fed by MongoDB change streams.
//
// One change stream per API process watches tokens, counters and services and
// fans events out to the SSE clients of the matching organisation. Any API
// instance can serve any client, with no Redis or message broker.
//
// Events carry ids only, never names, so they're safe for visitors and displays.
// TODO(auth): require a single-use stream ticket (TECH_STACK §5) once auth exists.

import type { Request, Response } from 'express'
import mongoose from 'mongoose'
import { logger } from '../lib/logger.ts'

export interface QueueEvent {
  type: 'token.joined' | 'token.called' | 'token.state_changed' | 'counter.changed' | 'service.changed'
  orgId: string
  serviceId?: string
  tokenId?: string
}

const clientsByOrg = new Map<string, Set<Response>>()

export const activeStreamCount = () => [...clientsByOrg.values()].reduce((n, s) => n + s.size, 0)

function broadcast(e: QueueEvent) {
  const clients = clientsByOrg.get(e.orgId)
  if (!clients) return
  const frame = `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`
  for (const res of clients) res.write(frame)
}

type ChangeDoc = {
  operationType: string
  ns: { coll: string }
  documentKey: { _id: unknown }
  fullDocument?: Record<string, unknown> & { orgId?: unknown; serviceId?: unknown; _id: unknown }
  updateDescription?: { updatedFields: Record<string, unknown> }
}

function toEvent(change: ChangeDoc): QueueEvent | null {
  const doc = change.fullDocument
  if (!doc?.orgId) return null
  const orgId = String(doc.orgId)
  if (change.ns.coll === 'counters') return { type: 'counter.changed', orgId }
  if (change.ns.coll === 'services') return { type: 'service.changed', orgId }
  if (change.ns.coll !== 'tokens') return null

  const base = { orgId, serviceId: String(doc.serviceId), tokenId: String(doc._id) }
  if (change.operationType === 'insert') return { type: 'token.joined', ...base }
  const fields = change.updateDescription?.updatedFields ?? {}
  if (fields.state === 'CALLED' || 'recalledAt' in fields) return { type: 'token.called', ...base }
  return { type: 'token.state_changed', ...base }
}

/** Starts the process-wide change stream. Restarts it if it fails. */
export function startChangeStream() {
  const watch = () => {
    const stream = mongoose.connection.db!.watch(
      [{ $match: { 'ns.coll': { $in: ['tokens', 'counters', 'services'] }, operationType: { $in: ['insert', 'update', 'replace'] } } }],
      { fullDocument: 'updateLookup' },
    )
    stream.on('change', (change) => {
      const e = toEvent(change as unknown as ChangeDoc)
      if (e) broadcast(e)
    })
    stream.on('error', (err) => {
      logger.error({ err }, 'Change stream failed; restarting in 2 s')
      stream.close().catch(() => {})
      setTimeout(watch, 2000)
    })
  }
  watch()
}

/** GET /api/orgs/:slug/stream */
export function streamHandler(orgId: string) {
  return (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write('retry: 3000\n\n')

    let clients = clientsByOrg.get(orgId)
    if (!clients) clientsByOrg.set(orgId, (clients = new Set()))
    clients.add(res)

    // Comment line every 25 s keeps proxies from closing an idle stream
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
    req.on('close', () => {
      clearInterval(heartbeat)
      clients!.delete(res)
    })
  }
}
