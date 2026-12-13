// Mongoose models. Every organisation-owned collection carries orgId and an index on it.

import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose'

export const TOKEN_STATES = [
  'WAITING_REMOTE',
  'WAITING',
  'CALLED',
  'SERVING',
  'COMPLETED',
  'TRANSFERRED',
  'DROPPED',
  'CANCELLED',
  'EXPIRED',
] as const
export type TokenState = (typeof TOKEN_STATES)[number]
export const ACTIVE_STATES: TokenState[] = ['WAITING_REMOTE', 'WAITING', 'CALLED', 'SERVING']

// --- Org ---------------------------------------------------------------------

const orgSchema = new Schema({
  slug: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  timeZone: { type: String, required: true },
  status: { type: String, enum: ['ACTIVE', 'SUSPENDED'], default: 'ACTIVE' },
})
export type OrgDoc = InferSchemaType<typeof orgSchema> & { _id: Types.ObjectId }
export const Org = mongoose.model('Org', orgSchema)

// --- Service -----------------------------------------------------------------

const serviceSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, required: true, index: true },
  name: { type: String, required: true },
  prefix: { type: String, required: true },
  defaultServiceMinutes: { type: Number, required: true },
  /** EST-01 moving average; starts at the default */
  avgServiceMinutes: { type: Number, required: true },
  status: { type: String, enum: ['OPEN', 'PAUSED', 'CLOSED'], default: 'OPEN' },
  order: { type: Number, default: 0 },
})
serviceSchema.index({ orgId: 1, prefix: 1 }, { unique: true })
export type ServiceDoc = InferSchemaType<typeof serviceSchema> & { _id: Types.ObjectId }
export const Service = mongoose.model('Service', serviceSchema)

// --- Counter -----------------------------------------------------------------

const counterSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, required: true, index: true },
  name: { type: String, required: true },
  serviceIds: [{ type: Schema.Types.ObjectId, required: true }],
  status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'CLOSED' },
  /** Staff member signed in to the counter (STF-01), and their display name */
  heldByUserId: { type: Schema.Types.ObjectId, default: null },
  heldBy: { type: String, default: null },
  order: { type: Number, default: 0 },
})
export type CounterDoc = InferSchemaType<typeof counterSchema> & { _id: Types.ObjectId }
export const Counter = mongoose.model('Counter', counterSchema)

// --- Token -------------------------------------------------------------------

const tokenSchema = new Schema({
  orgId: { type: Schema.Types.ObjectId, required: true },
  serviceId: { type: Schema.Types.ObjectId, required: true },
  number: { type: String, required: true },
  seq: { type: Number, required: true },
  state: { type: String, enum: TOKEN_STATES, required: true },
  /** true while in an ACTIVE state; drives the one-active-token unique index */
  active: { type: Boolean, required: true },
  joinedAt: { type: Date, required: true },
  calledAt: Date,
  recalledAt: Date,
  serviceStartedAt: Date,
  serviceEndedAt: Date,
  counterId: Schema.Types.ObjectId,
  visitorName: { type: String, required: true },
  guest: { type: Boolean, required: true },
  /** Signed-in visitor; absent for guests */
  userId: Schema.Types.ObjectId,
  /** Normalised digits only. Never sent to clients. */
  guestPhone: String,
  /** EST-03: the estimate shown at join time, minutes */
  estimateAtJoin: Number,
})
// "Call next" and queue listings (RULE-01 order)
tokenSchema.index({ orgId: 1, serviceId: 1, state: 1, joinedAt: 1, seq: 1 })
tokenSchema.index({ orgId: 1, counterId: 1, state: 1 })
// JOIN-01: one active token per person per service
tokenSchema.index(
  { orgId: 1, serviceId: 1, guestPhone: 1 },
  { unique: true, partialFilterExpression: { active: true, guestPhone: { $exists: true } } },
)
tokenSchema.index(
  { orgId: 1, serviceId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { active: true, userId: { $exists: true } } },
)
export type TokenDoc = InferSchemaType<typeof tokenSchema> & { _id: Types.ObjectId }
export const Token = mongoose.model('Token', tokenSchema)

// --- Daily token sequence ----------------------------------------------------

/** One document per service per day; incremented atomically with $inc (JOIN-01). */
const dailySeqSchema = new Schema({
  _id: { type: String, required: true }, // `${serviceId}:${YYYY-MM-DD}` in the org's time zone
  seq: { type: Number, required: true },
})
export const DailySeq = mongoose.model('DailySeq', dailySeqSchema)
