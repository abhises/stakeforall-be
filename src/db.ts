import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL is not set. Copy .env.example to .env and start Postgres with `docker compose up -d`.");
}

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

/** A client or an interactive-transaction client; services accept either. */
export type Db = Omit<PrismaClient, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;
