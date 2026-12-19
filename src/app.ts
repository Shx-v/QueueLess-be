import cookieParser from 'cookie-parser'
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { pinoHttp } from 'pino-http'
import { randomUUID } from 'node:crypto'
import { config } from './config.ts'
import { errorHandler, HttpError } from './lib/http.ts'
import { logger } from './lib/logger.ts'
import { router } from './modules/routes.ts'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  if (config.TRUST_PROXY > 0) app.set('trust proxy', config.TRUST_PROXY)
  app.use(helmet())
  app.use(cors({ origin: config.WEB_ORIGINS, credentials: true }))
  app.use(express.json({ limit: '100kb' }))
  app.use(cookieParser())
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req.headers['x-request-id'] as string) ?? randomUUID(),
      // Keep the log readable: skip the stream and health checks
      autoLogging: { ignore: (req) => req.url?.endsWith('/stream') || req.url === '/api/health' },
      serializers: { req: (req) => ({ method: req.method, url: req.url }), res: (res) => ({ status: res.statusCode }) },
    }),
  )
  app.use('/api', router)
  app.use((_req, _res, next) => next(new HttpError(404, 'Not found')))
  app.use(errorHandler)
  return app
}
