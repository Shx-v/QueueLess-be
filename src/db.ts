import mongoose from 'mongoose'
import { config } from './config.ts'
import { logger } from './lib/logger.ts'

/**
 * Connects to MONGODB_URI (Atlas). It must be a replica set, which every Atlas
 * cluster is: transactions (STF-01) and change streams (LIVE-01) need one.
 */
export async function connectDb() {
  await mongoose.connect(config.MONGODB_URI, { dbName: config.MONGODB_DB })
  await mongoose.connection.syncIndexes()
  logger.info({ db: mongoose.connection.name }, 'MongoDB connected')
}
