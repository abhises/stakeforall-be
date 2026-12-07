import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { adminIds, notify } from "../services/notifications.js";
import { OWNERSHIP, RULES, SKILL_LEVELS, SKILL_NAMES, TENURE_BANDS } from "../config/rules.js";
import { prisma } from "../db.js";
import { splitProfit } from "../domain/points.js";
import { initials, logActivity } from "../services/queries.js";
import { notFound } from "../middleware/errors.js";
import { loadAvatar } from "../services/imageStore.js";

/** Endpoints for the public website: no login needed. */
export const publicRouter = Router();

publicRouter.get("/rules", (_req, res) => {
  res.json({ skillLevels: SKILL_LEVELS, tenureBands: TENURE_BANDS, skills: SKILL_NAMES, ownership: OWNERSHIP, rules: RULES });
});

/** "Platform this sprint" numbers on the login page. */
publicRouter.get("/stats", async (_req, res) => {
  const [startups, inSprint, companies, members] = await Promise.all([
    prisma.project.count({ where: { stage: { not: "stopped" } } }),
    prisma.project.count({ where: { stage: "sprint" } }),
    prisma.project.count({ where: { stage: "company" } }),
    prisma.member.count({ where: { leftAt: null } }),
  ]);
  res.json({ startups, inSprint, companies, members });
});

const profitSchema = z.object({
  revenue: z.coerce.number().min(0).max(1e9),
  costs: z.coerce.number().min(0).max(1e9).default(0),
});

/** The landing page's profit calculator. */
publicRouter.get("/profit", (req, res) => {
  const { revenue, costs } = profitSchema.parse(req.query);
  res.json({ revenue, costs, ...splitProfit(revenue - costs) });
});

const applyLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false });

const applicationSchema = z.object({
  kind: z.enum(["member", "startup"]),
  name: z.string().trim().min(1).max(80),
  email: z.email().max(200),
  skills: z.array(z.enum(SKILL_NAMES as [string, ...string[]])).max(12).default([]),
  /** No longer asked on the join form; kept optional for older clients. */
  hoursPerWeek: z.enum(["5–10 hours", "10–20 hours", "20–30 hours", "Full-time"]).or(z.literal("")).default(""),
  idea: z.string().trim().max(2000).default(""),
  /** The startup's website or demo; "example.com" is accepted and stored as https://example.com. */
  url: z
    .string()
    .trim()
    .max(300)
    .transform((u) => (u && !/^https?:\/\//i.test(u) ? `https://${u}` : u))
    .pipe(z.union([z.literal(""), z.url({ protocol: /^https?$/ })]))
    .default(""),
});

/** "Join Stakeforall": stored as an application an admin reviews. */
publicRouter.post("/applications", applyLimiter, async (req, res) => {
  const body = applicationSchema.parse(req.body);
  if (body.kind === "member" && body.skills.length === 0) {
    res.status(400).json({ error: "Pick at least one skill" });
    return;
  }
  if (body.kind === "startup" && !body.idea) {
    res.status(400).json({ error: "Tell us about your startup" });
    return;
  }
  const application = await prisma.application.create({ data: { ...body, email: body.email.toLowerCase() } });
  await logActivity(prisma, {
    kind: "member",
    text:
      body.kind === "startup"
        ? `${body.name} applied to bring their startup to Stakeforall.`
        : `${body.name} applied to join${body.skills[0] ? ` as ${body.skills[0].toLowerCase()}` : ""}.`,
    href: "/admin/applications",
    linkLabel: "Review",
  });
  await notify(await adminIds(prisma), {
    kind: "application",
    title: body.kind === "startup" ? `${body.name} wants to bring a startup` : `${body.name} applied to join`,
    body: body.kind === "startup" ? body.idea.slice(0, 160) : body.skills.join(", ") || null,
    href: "/admin/applications",
  });
  res.status(201).json({ id: application.id, status: application.status });
});

// ---------- About us: the members who chose to be shown ----------

const onAbout = { showOnAbout: true, suspended: false, leftAt: null } as const;

publicRouter.get("/team", async (_req, res) => {
  const members = await prisma.member.findMany({
    where: onAbout,
    select: { id: true, name: true, funTitle: true, linkedinUrl: true, avatarUpdatedAt: true },
    orderBy: { joinedAt: "asc" },
  });
  res.json(
    members.map((m) => ({
      id: m.id,
      name: m.name,
      initials: initials(m.name),
      funTitle: m.funTitle,
      linkedinUrl: m.linkedinUrl || null,
      avatarUrl: m.avatarUpdatedAt ? `/public/team/${m.id}/avatar?v=${m.avatarUpdatedAt.getTime()}` : null,
    })),
  );
});

publicRouter.get("/team/:id/avatar", async (req, res) => {
  const shown = await prisma.member.count({ where: { id: req.params.id, ...onAbout } });
  const avatar = shown ? await loadAvatar(req.params.id) : null;
  if (!avatar) throw notFound("Picture");
  res.set({ "content-type": avatar.type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
  res.send(Buffer.from(avatar.data));
});
