import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { SESSION_DAYS } from "./config/rules.js";
import { prisma } from "./db.js";
import type { Member } from "./generated/prisma/client.js";
import { HttpError } from "./middleware/errors.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export const SESSION_COOKIE = "sfa_session";

/** scrypt with a random salt, stored as "salt:hash" in hex. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

const tokenId = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(res: Response, memberId: string, remember: boolean) {
  const token = randomBytes(32).toString("base64url");
  const days = remember ? SESSION_DAYS : 1;
  const expiresAt = new Date(Date.now() + days * 864e5);
  await prisma.session.create({ data: { id: tokenId(token), memberId, expiresAt } });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    // Without "keep me signed in" the cookie ends with the browser session.
    ...(remember ? { expires: expiresAt } : {}),
  });
}

export async function destroySession(req: Request, res: Response) {
  const token = readToken(req);
  if (token) await prisma.session.deleteMany({ where: { id: tokenId(token) } });
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

function readToken(req: Request): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return decodeURIComponent(v.join("="));
  }
  return null;
}

declare module "express-serve-static-core" {
  interface Request {
    member?: Member;
  }
}

/** Attaches req.member when a valid session cookie is present. */
export const loadSession: RequestHandler = async (req, _res, next) => {
  const token = readToken(req);
  if (token) {
    const session = await prisma.session.findUnique({ where: { id: tokenId(token) }, include: { member: true } });
    if (session && session.expiresAt > new Date() && !session.member.leftAt && !session.member.suspended) req.member = session.member;
  }
  next();
};

export const requireAuth: RequestHandler = (req, _res, next: NextFunction) => {
  if (!req.member) throw new HttpError(401, "Please log in");
  next();
};

export const requireAdmin: RequestHandler = (req, _res, next: NextFunction) => {
  if (!req.member) throw new HttpError(401, "Please log in");
  if (req.member.role !== "admin") throw new HttpError(403, "Admins only");
  next();
};

/** The logged-in member. Only call after requireAuth. */
export const me = (req: Request): Member => {
  if (!req.member) throw new HttpError(401, "Please log in");
  return req.member;
};
