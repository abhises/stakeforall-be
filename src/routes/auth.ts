import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { createSession, destroySession, me, requireAuth, verifyPassword } from "../auth.js";
import { prisma } from "../db.js";
import { HttpError } from "../middleware/errors.js";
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

authRouter.post("/login", loginLimiter, async (req, res) => {
  const body = loginSchema.parse(req.body);
  const member = await prisma.member.findUnique({ where: { email: body.email.toLowerCase() } });
  // Same message either way, so the form doesn't reveal which emails are members.
  if (!member || member.leftAt || !(await verifyPassword(body.password, member.passwordHash))) {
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
