import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { createSession, destroySession, hashPassword, me, requireAuth, verifyPassword } from "../auth.js";
import { prisma } from "../db.js";
import { HttpError } from "../middleware/errors.js";
import { sendMail } from "../services/mailer.js";
import { createPasswordLink, findPasswordToken } from "../services/passwordTokens.js";
import { sessionView } from "../services/queries.js";

export const authRouter = Router();

// Slow down password guessing: 10 failed attempts per 15 minutes per IP (successful logins don't count).
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(1).max(200),
  remember: z.boolean().default(false),
});

/** Checked when no account matches, so a wrong email takes as long as a wrong password. */
let dummyHash: Promise<string> | null = null;

authRouter.post("/login", loginLimiter, async (req, res) => {
  const body = loginSchema.parse(req.body);
  const member = await prisma.member.findUnique({ where: { email: body.email.toLowerCase() } });
  const usable = member && !member.leftAt && !member.deletedAt;
  // Always check a password (a dummy one if there's no account), and give the same message either way,
  // so neither the answer nor its timing reveals which emails are members.
  dummyHash ??= hashPassword(crypto.randomUUID());
  const ok = await verifyPassword(body.password, usable ? member.passwordHash : await dummyHash);
  if (!usable || !ok) {
    throw new HttpError(401, "Email or password is wrong");
  }
  if (member.suspended) throw new HttpError(403, "This account is suspended. Contact an admin.");
  await createSession(res, member.id, body.remember);
  res.json(await sessionView(prisma, member));
});

authRouter.post("/logout", async (req, res) => {
  await destroySession(req, res);
  res.status(204).end();
});

authRouter.get("/me", requireAuth, async (req, res) => {
  res.json(await sessionView(prisma, me(req)));
});

// ---------- passwords ----------

const newPassword = z.string().min(8, "Use at least 8 characters").max(200);

// A few requests per IP, so the form can't be used to flood someone's inbox.
const mailLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false });

/** "Forgot password?": always answers the same, so it doesn't reveal which emails are members. */
authRouter.post("/forgot-password", mailLimiter, async (req, res) => {
  const { email } = z.object({ email: z.email() }).parse(req.body);
  const member = await prisma.member.findUnique({ where: { email: email.toLowerCase() } });
  if (member && !member.leftAt && !member.deletedAt && !member.suspended) {
    const link = await createPasswordLink(prisma, member.id, "reset");
    await sendMail(member.email, "Reset your Stakeforall password", {
      heading: "Reset your password",
      paragraphs: [
        `Hi ${member.name.split(" ")[0]},`,
        "Someone (hopefully you) asked to reset your Stakeforall password. Click the button to choose a new one.",
        `The link works once and expires in ${link.validHours} hours. If you didn't ask for this, you can ignore this email.`,
      ],
      button: { label: "Choose a new password", url: link.url },
    });
  }
  res.status(204).end();
});

/** Checks a set-password link before showing the form. */
authRouter.get("/password-token", async (req, res) => {
  const token = String(req.query.token ?? "");
  const row = await findPasswordToken(prisma, token);
  if (!row) throw new HttpError(410, "This link has expired or was already used. Ask for a new one on the login page.");
  res.json({ purpose: row.purpose, name: row.member.name, email: row.member.email });
});

/** Sets the password from a welcome or reset link, then logs the member in. */
authRouter.post("/set-password", loginLimiter, async (req, res) => {
  const body = z.object({ token: z.string().min(1).max(200), password: newPassword }).parse(req.body);
  const row = await findPasswordToken(prisma, body.token);
  if (!row) throw new HttpError(410, "This link has expired or was already used. Ask for a new one on the login page.");
  const passwordHash = await hashPassword(body.password);
  await prisma.$transaction([
    prisma.member.update({ where: { id: row.memberId }, data: { passwordHash } }),
    prisma.passwordToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
    // A new password logs out every other device.
    prisma.session.deleteMany({ where: { memberId: row.memberId } }),
  ]);
  await createSession(res, row.memberId, true);
  res.json(await sessionView(prisma, { ...row.member, passwordHash }));
});

/** Change password while logged in. Other devices are logged out; this one stays in. */
authRouter.post("/change-password", requireAuth, loginLimiter, async (req, res) => {
  const body = z.object({ currentPassword: z.string().min(1).max(200), newPassword }).parse(req.body);
  const member = me(req);
  if (!(await verifyPassword(body.currentPassword, member.passwordHash))) throw new HttpError(400, "Your current password is wrong");
  await prisma.$transaction([
    prisma.member.update({ where: { id: member.id }, data: { passwordHash: await hashPassword(body.newPassword) } }),
    prisma.session.deleteMany({ where: { memberId: member.id } }),
  ]);
  await createSession(res, member.id, true);
  res.status(204).end();
});
