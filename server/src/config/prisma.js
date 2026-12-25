import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/index.js';
import { env } from './env.js';

const { Pool } = pg;

const pgPool = new Pool({
  connectionString: env.databaseUrl,
});

const adapter = new PrismaPg(pgPool);

export const prisma = new PrismaClient({ adapter });

export async function checkDatabaseConnection() {
  await prisma.$queryRaw`SELECT 1`;
}

export async function disconnectDatabase() {
  await prisma.$disconnect();
  await pgPool.end();
}
