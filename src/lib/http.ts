import type { ErrorRequestHandler } from 'express'
import mongoose from 'mongoose'
import { z } from 'zod'
import { logger } from './logger.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const notFound = (what: string) => new HttpError(404, `${what} not found`)
export const conflict = (message: string) => new HttpError(409, message)

/** Validates input with a Zod schema; a failure becomes a 400 with the first issue. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data)
  if (!result.success) {
    const issue = result.error.issues[0]
    const path = issue.path.length ? `${issue.path.join('.')}: ` : ''
    throw new HttpError(400, `${path}${issue.message}`)
  }
  return result.data
}

export const objectId = z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid id')

/** 5xx responses in the last minute, for PLAT-04 */
const serverErrors: number[] = []
export function errorsPerMinute() {
  const cutoff = Date.now() - 60_000
  while (serverErrors.length && serverErrors[0] < cutoff) serverErrors.shift()
  return serverErrors.length
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { status: err.status, message: err.message } })
    return
  }
  serverErrors.push(Date.now())
  logger.error({ err }, 'Unhandled error')
  res.status(500).json({ error: { status: 500, message: 'Something went wrong' } })
}
