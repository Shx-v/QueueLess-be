// npm run seed — wipes and reseeds the database at MONGODB_URI.
import mongoose from 'mongoose'
import { connectDb } from '../db.ts'
import { seed } from '../seed.ts'

await connectDb()
await seed()
await mongoose.disconnect()
