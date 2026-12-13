import { createApp } from './app.ts'
import { config } from './config.ts'
import { connectDb } from './db.ts'
import { logger } from './lib/logger.ts'
import { startChangeStream } from './modules/stream.ts'
import { seedIfEmpty } from './seed.ts'

await connectDb()
if (config.SEED_IF_EMPTY) await seedIfEmpty()
startChangeStream()

createApp().listen(config.PORT, () => {
  logger.info(`queueless-api listening on http://localhost:${config.PORT}/api`)
})
