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
import { ADMIN_NOTIFY_TO, APP_URL, sendMail } from "../services/mailer.js";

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

/** "We got it" emails to applicants: at most this many a day in total, and one a day per address. */
const CONFIRMATIONS_PER_DAY = 50;

const applicationSchema = z.object({
  /** Hidden trap field on the join form: people never see it, bots that fill in every field do. */
  contact_me_by_fax_only: z.string().max(200).default(""),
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
  const { contact_me_by_fax_only: trap, ...body } = applicationSchema.parse(req.body);
  // A bot filled in the hidden field: answer as usual, but store and send nothing.
  if (trap) {
    res.status(201).json({ id: "received", status: "pending" });
    return;
  }
  if (body.kind === "member" && body.skills.length === 0) {
    res.status(400).json({ error: "Pick at least one skill" });
    return;
  }
  if (body.kind === "startup" && !body.idea) {
    res.status(400).json({ error: "Tell us about your startup" });
    return;
  }
  const email = body.email.toLowerCase();
  // Decided before this application is stored, so it doesn't count itself.
  const dayAgo = new Date(Date.now() - 864e5);
  const [sameAddress, today] = await Promise.all([
    prisma.application.count({ where: { email, createdAt: { gte: dayAgo } } }),
    prisma.application.count({ where: { createdAt: { gte: dayAgo } } }),
  ]);
  const confirm = sameAddress === 0 && today < CONFIRMATIONS_PER_DAY;
  const application = await prisma.application.create({ data: { ...body, email } });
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
  // Emails go out in the background: they never fail or slow down the form.
  void mailApplication(application, confirm);
  res.status(201).json({ id: application.id, status: application.status });
});

/** "We got it" to the applicant, and "new application" to the admins. */
async function mailApplication(a: { kind: string; name: string; email: string; skills: string[]; idea: string; url: string }, confirm: boolean) {
  const first = a.name.split(" ")[0];
  // The applicant's address is typed by anyone, so the form can't be used to flood a stranger's inbox.
  if (confirm) await sendMail(a.email, "We got your application to Stakeforall", {
    heading: `Thanks, ${first}!`,
    paragraphs: [
      a.kind === "startup"
        ? "We got your application to bring your startup to Stakeforall. An admin will look at it soon."
        : "We got your application to join Stakeforall. An admin will look at it soon.",
      "When you're approved, you'll get an email with a link to set your password and log in.",
      "Questions? Just reply to this email.",
    ],
  });
  const admins = ADMIN_NOTIFY_TO
    ? ADMIN_NOTIFY_TO.split(",").map((e) => e.trim()).filter(Boolean)
    : (await prisma.member.findMany({ where: { role: "admin", leftAt: null, deletedAt: null, suspended: false }, select: { email: true } })).map((m) => m.email);
  if (admins.length === 0) return;
  await sendMail(
    admins,
    a.kind === "startup" ? `New startup application: ${a.name}` : `New member application: ${a.name}`,
    {
      heading: a.kind === "startup" ? `${a.name} wants to bring a startup` : `${a.name} wants to join`,
      paragraphs: [
        `Email: ${a.email}`,
        ...(a.skills.length ? [`${a.kind === "startup" ? "Skills needed" : "Skills"}: ${a.skills.join(", ")}`] : []),
        ...(a.idea ? [`${a.kind === "startup" ? "About the startup" : "Comments"}: ${a.idea}`] : []),
        ...(a.url ? [`Website: ${a.url}`] : []),
      ],
      button: { label: "Review applications", url: `${APP_URL}/admin/applications` },
    },
    a.email,
  );
}

// ---------- investors ----------

const interestLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false });

const interestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(200),
  amount: z.number().int().min(0).max(10_000_000).optional(),
  startup: z.string().trim().max(100).default(""),
  message: z.string().trim().max(1000).default(""),
});

/**
 * "I'd like to invest": nothing is binding yet, so this only tells the admins (in the app and by email,
 * with the investor as reply-to). Nothing is emailed to the address typed in.
 */
publicRouter.post("/investor-interest", interestLimiter, async (req, res) => {
  const body = interestSchema.parse(req.body);
  // "concept:<id>" names a pitch shared on the website; anything else is a public startup's slug.
  const conceptId = body.startup.startsWith("concept:") ? body.startup.slice("concept:".length) : null;
  const concept = conceptId ? await prisma.pitch.findFirst({ where: { id: conceptId, status: "open", showOnWebsite: true }, select: { title: true } }) : null;
  const project = body.startup && !conceptId ? await prisma.project.findFirst({ where: { slug: body.startup, isPublic: true } }) : null;
  const what = project ? `in ${project.name}` : concept ? `in the concept "${concept.title}"` : "in Stakeforall startups";
  const amount = body.amount ? `€${body.amount.toLocaleString("en-GB")}` : null;
  await notify(await adminIds(prisma), {
    kind: "application",
    title: `${body.name} would like to invest${amount ? ` ${amount}` : ""} ${what}`,
    body: [body.email, body.message].filter(Boolean).join(" · ").slice(0, 300),
    href: "/admin",
  });
  const admins = ADMIN_NOTIFY_TO
    ? ADMIN_NOTIFY_TO.split(",").map((e) => e.trim()).filter(Boolean)
    : (await prisma.member.findMany({ where: { role: "admin", leftAt: null, deletedAt: null, suspended: false }, select: { email: true } })).map((m) => m.email);
  if (admins.length) {
    void sendMail(
      admins,
      `Investor interest: ${body.name}${amount ? `, ${amount}` : ""}`,
      {
        heading: `${body.name} would like to invest ${what}`,
        paragraphs: [
          `Email: ${body.email}`,
          ...(amount ? [`Amount in mind: ${amount}`] : []),
          ...(body.message ? [`Message: ${body.message}`] : []),
          "Reply to this email to answer them.",
        ],
      },
      body.email,
    );
  }
  res.status(201).json({ ok: true });
});

// ---------- About us: the members who chose to be shown ----------

const onAbout = { showOnAbout: true, suspended: false, leftAt: null, deletedAt: null } as const;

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
