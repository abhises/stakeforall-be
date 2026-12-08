import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { adminIds, notify } from "../services/notifications.js";
import { OWNERSHIP, RULES, skillFamily } from "../config/rules.js";
import { prisma } from "../db.js";
import { round2, sharesOf } from "../domain/points.js";
import { HttpError, notFound } from "../middleware/errors.js";
import { initials, logActivity, projectPoints } from "../services/queries.js";

/** Public startup pages (stakeforall.com/s/:slug) and the code-protected investor room. */
export const startupsPublicRouter = Router();

const familyLabel = (skill: string) => {
  const f = skillFamily(skill);
  return f.charAt(0).toUpperCase() + f.slice(1);
};

async function publicProject(slug: string) {
  const project = await prisma.project.findUnique({ where: { slug } });
  if (!project || !project.isPublic || project.stage === "stopped") throw notFound("Startup");
  return project;
}

async function teamOf(projectId: string) {
  const memberships = await prisma.projectMembership.findMany({
    where: { projectId, leftAt: null },
    include: { member: { select: { name: true, skills: true } } },
    orderBy: [{ isLead: "desc" }, { joinedAt: "asc" }],
  });
  return memberships.map((pm) => {
    const order = ["expert", "senior", "skilled", "starter"];
    const top = [...pm.member.skills].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level))[0];
    return {
      memberId: pm.memberId,
      name: pm.member.name,
      initials: initials(pm.member.name),
      role: `${pm.isLead ? "Lead · " : ""}${top ? familyLabel(top.skill) : "Member"}`,
      isLead: pm.isLead,
    };
  });
}

/** The public "Our projects" list: every published startup that hasn't stopped. */
startupsPublicRouter.get("/", async (_req, res) => {
  const rows = await prisma.project.findMany({
    where: { isPublic: true, stage: { not: "stopped" } },
    include: {
      _count: { select: { memberships: { where: { leftAt: null } }, openRoles: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  res.json(
    rows.map((p) => {
      const weeksLeft = Math.ceil((p.milestoneDeadline.getTime() - Date.now()) / (7 * 864e5));
      const sprintWeek = Math.min(RULES.sprintWeeks, Math.max(1, RULES.sprintWeeks - weeksLeft + 1));
      return {
        slug: p.slug,
        name: p.name,
        tagline: p.tagline,
        description: p.description,
        stage: p.stage,
        sprintNumber: p.sprintNumber,
        sprintWeek: p.stage === "sprint" || p.stage === "vote" ? sprintWeek : null,
        sprintWeeks: RULES.sprintWeeks,
        milestone: p.stage === "sprint" || p.stage === "vote" ? p.milestoneTitle : p.nextMilestone || p.milestoneTitle,
        teamSize: p._count.memberships,
        openRoles: p._count.openRoles,
        websiteUrl: p.websiteUrl || null,
      };
    }),
  );
});

/** Concepts: open pitches whose pitcher ticked "Share pitch on front page". */
const conceptSelect = {
  id: true,
  title: true,
  summary: true,
  problem: true,
  whyNow: true,
  prototypeUrl: true,
  competitors: true,
  strengths: true,
  weaknesses: true,
  opportunities: true,
  threats: true,
  extra: true,
  body: true,
  createdAt: true,
  pitchedBy: { select: { name: true } },
  _count: { select: { interests: true } },
} as const;

type ConceptRow = Awaited<ReturnType<typeof prisma.pitch.findFirstOrThrow<{ select: typeof conceptSelect }>>>;

const conceptCard = (p: ConceptRow) => ({
  id: p.id,
  title: p.title,
  summary: p.summary,
  prototypeUrl: p.prototypeUrl || null,
  interested: p._count.interests,
  target: RULES.pitchInterestTarget,
});

startupsPublicRouter.get("/concepts", async (_req, res) => {
  const rows = await prisma.pitch.findMany({
    where: { status: "open", showOnWebsite: true },
    select: conceptSelect,
    orderBy: { createdAt: "desc" },
  });
  res.json(rows.map(conceptCard));
});

startupsPublicRouter.get("/concepts/:id", async (req, res) => {
  const p = await prisma.pitch.findFirst({
    where: { id: String(req.params.id), status: "open", showOnWebsite: true },
    select: conceptSelect,
  });
  if (!p) throw notFound("Concept");
  res.json({
    ...conceptCard(p),
    pitchedBy: p.pitchedBy.name,
    createdAt: p.createdAt,
    problem: p.problem,
    whyNow: p.whyNow,
    competitors: p.competitors,
    strengths: p.strengths,
    weaknesses: p.weaknesses,
    opportunities: p.opportunities,
    threats: p.threats,
    extra: p.extra,
    body: p.body,
  });
});

startupsPublicRouter.get("/:slug", async (req, res) => {
  const p = await publicProject(String(req.params.slug));
  const [team, hours, proofs, roadmap, roles] = await Promise.all([
    teamOf(p.id),
    prisma.timeLog.aggregate({ where: { projectId: p.id, status: "approved" }, _sum: { hours: true } }),
    prisma.milestoneProof.findMany({ where: { projectId: p.id, status: "confirmed" }, orderBy: { decidedAt: "asc" } }),
    prisma.roadmapItem.findMany({ where: { projectId: p.id, isPublic: true }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }),
    prisma.openRole.findMany({ where: { projectId: p.id } }),
  ]);
  const weeksLeft = Math.ceil((p.milestoneDeadline.getTime() - Date.now()) / (7 * 864e5));
  const milestones = [
    ...proofs.map((x) => ({ title: x.milestone, state: "hit" as const, date: x.decidedAt })),
    ...(p.stage === "sprint" ? [{ title: p.milestoneTitle, state: "in_progress" as const, date: p.milestoneDeadline }] : []),
    ...(p.nextMilestone ? [{ title: p.nextMilestone, state: "next" as const, date: null }] : []),
  ];
  res.json({
    slug: p.slug,
    name: p.name,
    tagline: p.tagline,
    description: p.description,
    stage: p.stage,
    sprintNumber: p.sprintNumber,
    sprintWeek: p.stage === "sprint" ? Math.min(RULES.sprintWeeks, Math.max(1, RULES.sprintWeeks - weeksLeft + 1)) : null,
    sprintWeeks: RULES.sprintWeeks,
    teamSize: team.length,
    hoursBuilt: round2(hours._sum.hours ?? 0),
    nextMilestone: p.stage === "sprint" ? p.milestoneTitle : p.nextMilestone || null,
    milestones,
    roadmap: {
      now: roadmap.filter((r) => r.column === "now").map((r) => r.title),
      next: roadmap.filter((r) => r.column === "next").map((r) => r.title),
      later: roadmap.filter((r) => r.column === "later").map((r) => r.title),
    },
    team: team.map(({ memberId: _id, ...t }) => t),
    openRoles: roles.map((r) => ({ id: r.id, title: r.title, detail: r.detail, hoursPerWeek: r.hoursPerWeek })),
    ownedByBuilders: OWNERSHIP.team + OWNERSHIP.allMembers,
    hasInvestorRoom: !!p.investorCodeHash,
  });
});

const applyLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false });

const roleApplication = z.object({
  roleId: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  email: z.email().max(200),
  note: z.string().trim().max(1000).default(""),
});

/** Applying for an open role creates a normal application, mentioning the role. */
startupsPublicRouter.post("/:slug/apply", applyLimiter, async (req, res) => {
  const p = await publicProject(String(req.params.slug));
  const body = roleApplication.parse(req.body);
  const role = await prisma.openRole.findFirst({ where: { id: body.roleId, projectId: p.id } });
  if (!role) throw notFound("Role");
  await prisma.application.create({
    data: {
      kind: "member",
      name: body.name,
      email: body.email.toLowerCase(),
      skills: [],
      hoursPerWeek: "5–10 hours",
      idea: `Applying for "${role.title}" at ${p.name}.${body.note ? ` ${body.note}` : ""}`,
    },
  });
  await logActivity(prisma, { kind: "member", text: `${body.name} applied for ${role.title} at ${p.name}.`, href: "/admin/applications", linkLabel: "Review" });
  await notify(await adminIds(prisma), {
    kind: "application",
    title: `${body.name} applied for ${role.title} at ${p.name}`,
    body: body.note || null,
    href: "/admin/applications",
  });
  res.status(201).json({ ok: true });
});

// ---------- investor room ----------

// Access codes are short, so guessing is throttled hard.
const investorLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: "draft-8", legacyHeaders: false });

const codeSchema = z.object({ code: z.string().trim().min(1).max(60) });

function codeMatches(code: string, hash: string) {
  const a = Buffer.from(createHash("sha256").update(code).digest("hex"));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Metrics, documents and the cap table for invited investors. The code is sent with each request. */
startupsPublicRouter.post("/:slug/investors", investorLimiter, async (req, res) => {
  const { code } = codeSchema.parse(req.body);
  const p = await prisma.project.findUnique({ where: { slug: String(req.params.slug) } });
  if (!p || !p.investorCodeHash || !codeMatches(code, p.investorCodeHash)) {
    throw new HttpError(401, "That access code doesn't open this room");
  }
  const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 6, 1));
  const [team, points, hours, monthly, docs, proofs] = await Promise.all([
    teamOf(p.id),
    projectPoints(prisma, p.id),
    prisma.timeLog.aggregate({ where: { projectId: p.id, status: "approved" }, _sum: { hours: true } }),
    prisma.$queryRaw<{ month: Date; hours: number }[]>`
      SELECT date_trunc('month', "date") AS month, SUM(hours)::float AS hours
      FROM time_logs WHERE "projectId" = ${p.id} AND status = 'approved' AND "date" >= ${since}
      GROUP BY 1 ORDER BY 1`,
    prisma.document.findMany({ where: { projectId: p.id, forInvestors: true }, select: { id: true, title: true, subtitle: true } }),
    prisma.milestoneProof.findMany({ where: { projectId: p.id, status: "confirmed" }, orderBy: { decidedAt: "asc" } }),
  ]);
  const names = new Map(team.map((t) => [t.memberId, t.name]));
  const byMonth = new Map(monthly.map((m) => [m.month.toISOString().slice(0, 7), m.hours]));
  res.json({
    name: p.name,
    tagline: p.tagline,
    stage: p.stage,
    lastMonthProfit: p.lastMonthProfitCents / 100,
    budgetLeft: p.budgetCents / 100,
    hoursBuilt: round2(hours._sum.hours ?? 0),
    teamSize: team.length,
    milestonesHit: proofs.map((x) => ({ title: x.milestone, date: x.decidedAt })),
    hoursPerMonth: Array.from({ length: 7 }, (_, i) => {
      const key = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + i, 1)).toISOString().slice(0, 7);
      return { month: key, hours: round2(byMonth.get(key) ?? 0) };
    }),
    capTable: {
      team: sharesOf(points).map((r) => ({ name: names.get(r.memberId) ?? "Former member", ownership: r.share * OWNERSHIP.team })),
      memberPool: OWNERSHIP.allMembers,
      growth: OWNERSHIP.growth,
    },
    documents: docs,
  });
});

/** Download an investor document (plain text), with the access code. */
startupsPublicRouter.post("/:slug/investors/documents/:id", investorLimiter, async (req, res) => {
  const { code } = codeSchema.parse(req.body);
  const p = await prisma.project.findUnique({ where: { slug: String(req.params.slug) } });
  if (!p || !p.investorCodeHash || !codeMatches(code, p.investorCodeHash)) {
    throw new HttpError(401, "That access code doesn't open this room");
  }
  const doc = await prisma.document.findFirst({ where: { id: String(req.params.id), projectId: p.id, forInvestors: true } });
  if (!doc) throw notFound("Document");
  res.json({ title: doc.title, body: doc.body });
});
