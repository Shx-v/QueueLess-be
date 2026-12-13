// Demo data: City Care Clinic (the FEATURES.md demo org), a bank branch, and a
// suspended office. Earlier-today tokens give the overview real numbers.

import type { Types } from 'mongoose'
import { config } from './config.ts'
import { logger } from './lib/logger.ts'
import { Counter, DailySeq, Org, Service, Token } from './models.ts'
import { LoginAttempt, Membership, RefreshToken, Session, User } from './modules/auth/auth.models.ts'
import { hashPassword } from './modules/auth/auth.service.ts'

const NAMES = [
  'Aarav Shah', 'Meera Iyer', 'Rohan Gupta', 'Ananya Rao', 'Kabir Singh',
  'Fatima Khan', 'Vikram Nair', 'Sneha Patil', 'Arjun Das', 'Priya Menon',
  'Ishaan Verma', 'Zoya Ali', 'Neha Joshi', 'Rahul Kulkarni', 'Divya Pillai',
  'Sameer Bhat', 'Lakshmi Raman', 'Joseph Thomas', 'Pooja Saini', 'Harish Kumar',
]

const minAgo = (m: number) => new Date(Date.now() - m * 60_000)

export async function seed() {
  await Org.deleteMany({})
  await Service.deleteMany({})
  await Counter.deleteMany({})
  await Token.deleteMany({})
  await DailySeq.deleteMany({})
  await User.deleteMany({})
  await Membership.deleteMany({})
  await Session.deleteMany({})
  await RefreshToken.deleteMany({})
  await LoginAttempt.deleteMany({})

  const [cityCare, sunrise] = await Org.create([
    { slug: 'city-care', name: 'City Care Clinic', timeZone: 'Asia/Kolkata', status: 'ACTIVE' },
    { slug: 'sunrise-bank-mg-road', name: 'Sunrise Bank, MG Road', timeZone: 'Asia/Kolkata', status: 'ACTIVE' },
    { slug: 'ward-12-office', name: 'Ward 12 Municipal Office', timeZone: 'Asia/Kolkata', status: 'SUSPENDED' },
  ])

  const svc = (
    orgId: Types.ObjectId,
    order: number,
    name: string,
    prefix: string,
    minutes: number,
    status: 'OPEN' | 'PAUSED' = 'OPEN',
  ) => ({
    orgId, order, name, prefix, defaultServiceMinutes: minutes, avgServiceMinutes: minutes, status,
  })
  const [reg, consult, lab, pharmacy, billing, cash, loans] = await Service.create([
    svc(cityCare._id, 1, 'Registration', 'R', 4),
    svc(cityCare._id, 2, 'General Consultation', 'C', 12),
    svc(cityCare._id, 3, 'Lab', 'L', 8),
    svc(cityCare._id, 4, 'Pharmacy', 'P', 5),
    svc(cityCare._id, 5, 'Billing', 'B', 3, 'PAUSED'),
    svc(sunrise._id, 1, 'Cash deposit', 'D', 4),
    svc(sunrise._id, 2, 'Loans enquiry', 'L', 15),
  ])

  await Counter.create([
    { orgId: cityCare._id, order: 1, name: 'Registration Desk 1', serviceIds: [reg._id] },
    { orgId: cityCare._id, order: 2, name: 'Registration Desk 2', serviceIds: [reg._id] },
    { orgId: cityCare._id, order: 3, name: 'Room 1', serviceIds: [consult._id] },
    { orgId: cityCare._id, order: 4, name: 'Room 2', serviceIds: [consult._id] },
    { orgId: cityCare._id, order: 5, name: 'Room 3', serviceIds: [consult._id] },
    { orgId: cityCare._id, order: 6, name: 'Lab', serviceIds: [lab._id] },
    { orgId: cityCare._id, order: 7, name: 'Pharmacy Window', serviceIds: [pharmacy._id] },
    { orgId: cityCare._id, order: 8, name: 'Billing Desk', serviceIds: [billing._id, pharmacy._id] },
    { orgId: sunrise._id, order: 1, name: 'Counter 1', serviceIds: [cash._id] },
    { orgId: sunrise._id, order: 2, name: 'Counter 2', serviceIds: [cash._id, loans._id] },
  ])

  // Demo accounts, one per role, all with DEMO_PASSWORD. Bots are for queueless-simulator.
  const passwordHash = await hashPassword(config.DEMO_PASSWORD)
  const accounts: { email: string; name: string; platformRole?: 'PA'; org?: Types.ObjectId; role?: 'OA' | 'ST' }[] = [
    { email: 'platform@queueless.test', name: 'Platform Admin', platformRole: 'PA' },
    { email: 'admin@citycare.test', name: 'Kavita Rao', org: cityCare._id, role: 'OA' },
    { email: 'asha@citycare.test', name: 'Nurse Asha', org: cityCare._id, role: 'ST' },
    { email: 'admin@sunrise.test', name: 'Vivek Menon', org: sunrise._id, role: 'OA' },
    { email: 'anjali.bot@citycare.test', name: 'Anjali (bot)', org: cityCare._id, role: 'ST' },
    { email: 'kapoor.bot@citycare.test', name: 'Dr. Kapoor (bot)', org: cityCare._id, role: 'ST' },
    { email: 'suresh.bot@citycare.test', name: 'Suresh (bot)', org: cityCare._id, role: 'ST' },
    { email: 'rekha.bot@citycare.test', name: 'Rekha (bot)', org: cityCare._id, role: 'ST' },
    { email: 'kiran.bot@sunrise.test', name: 'Kiran (bot)', org: sunrise._id, role: 'ST' },
  ]
  for (const a of accounts) {
    const user = await User.create({ email: a.email, name: a.name, passwordHash, platformRole: a.platformRole ?? null })
    if (a.org) await Membership.create({ userId: user._id, orgId: a.org, role: a.role })
  }

  // Earlier today plus a few waiting now
  const plan = [
    { s: reg, done: 34, waiting: 4 },
    { s: consult, done: 21, waiting: 6 },
    { s: lab, done: 12, waiting: 2 },
    { s: pharmacy, done: 18, waiting: 2 },
    { s: billing, done: 15, waiting: 2 },
    { s: cash, done: 40, waiting: 5 },
    { s: loans, done: 6, waiting: 2 },
  ]
  let n = 0
  const tokens = []
  for (const { s, done, waiting } of plan) {
    let seq = 0
    const base = { orgId: s.orgId, serviceId: s._id, guest: true }
    for (let i = 0; i < done; i++) {
      seq++
      const started = minAgo(240 - i * 6)
      tokens.push({
        ...base,
        seq,
        number: `${s.prefix}-${String(seq).padStart(3, '0')}`,
        state: 'COMPLETED',
        active: false,
        joinedAt: minAgo(260 - i * 6),
        calledAt: started,
        serviceStartedAt: started,
        serviceEndedAt: new Date(started.getTime() + s.defaultServiceMinutes * 60_000),
        visitorName: NAMES[n++ % NAMES.length],
      })
    }
    for (let i = 0; i < waiting; i++) {
      seq++
      tokens.push({
        ...base,
        seq,
        number: `${s.prefix}-${String(seq).padStart(3, '0')}`,
        state: 'WAITING',
        active: true,
        joinedAt: minAgo(25 - i * 4),
        visitorName: NAMES[n++ % NAMES.length],
        guestPhone: `90000${String(n).padStart(5, '0')}`,
      })
    }
    // Keep the daily counter in step so new joins continue the numbering
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
    await DailySeq.create({ _id: `${s._id}:${day}`, seq })
  }
  await Token.insertMany(tokens)
  logger.info({ tokens: tokens.length }, 'Seeded demo data')
}

export async function seedIfEmpty() {
  if ((await Org.estimatedDocumentCount()) === 0) await seed()
}
