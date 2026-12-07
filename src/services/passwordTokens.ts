/** One-time "set your password" links: welcome (after approval) and reset (forgot password). */
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.js";
import { APP_URL } from "./mailer.js";

export type TokenPurpose = "welcome" | "reset";

const TTL_HOURS: Record<TokenPurpose, number> = { welcome: 7 * 24, reset: 2 };

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

/** Makes a new link for the member (older unused links of the same kind stop working). */
export async function createPasswordLink(db: Db, memberId: string, purpose: TokenPurpose) {
  const token = randomBytes(32).toString("base64url");
  await db.passwordToken.deleteMany({ where: { memberId, purpose, usedAt: null } });
  await db.passwordToken.create({
    data: { memberId, purpose, tokenHash: hashOf(token), expiresAt: new Date(Date.now() + TTL_HOURS[purpose] * 3600_000) },
  });
  return { url: `${APP_URL}/set-password?token=${token}`, validHours: TTL_HOURS[purpose] };
}

/** The still-valid token row and its member, or null. */
export async function findPasswordToken(db: Db, token: string) {
  if (!token || token.length > 200) return null;
  const row = await db.passwordToken.findUnique({ where: { tokenHash: hashOf(token) }, include: { member: true } });
  if (!row || row.usedAt || row.expiresAt < new Date()) return null;
  if (row.member.deletedAt || row.member.leftAt || row.member.suspended) return null;
  return row;
}
