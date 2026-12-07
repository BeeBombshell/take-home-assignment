import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma/client.js'

/** Create the shared Prisma Postgres client, with an optional URL for isolated environments. */
export function createDatabase(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is required')
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
}
