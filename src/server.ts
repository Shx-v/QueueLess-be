import mongoose from 'mongoose'
import { createApp } from './app.ts'
import { config } from './config.ts'
import { connectDb } from './db.ts'
import { logger } from './lib/logger.ts'
import { startChangeStream } from './modules/stream.ts'
import { seedIfEmpty } from './seed.ts'

await connectDb()
if (config.SEED_IF_EMPTY) await seedIfEmpty()
startChangeStream()

const server = createApp().listen(config.PORT, () => {
  logger.info(`queueless-api listening on port ${config.PORT}`)
})

// Graceful shutdown: the container gets SIGTERM on deploy or scale-down
let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  logger.info({ signal }, 'Shutting down')
  // Give up after 10 s so the platform doesn't have to SIGKILL us
  setTimeout(() => process.exit(1), 10_000).unref()
  server.close()
  // Open event streams never end on their own; the web app reconnects to another instance
  server.closeAllConnections()
  await mongoose.disconnect().catch(() => {})
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
