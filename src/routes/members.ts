import { Router } from "express";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { notify } from "../services/notifications.js";
import { me } from "../auth.js";
import { RULES, SKILL_NAMES, SkillLevel, skillFamily } from "../config/rules.js";
import { prisma } from "../db.js";
import { levelFromReviews } from "../domain/points.js";
import type { Prisma } from "../generated/prisma/client.js";
import { badRequest, notFound } from "../middleware/errors.js";
import { activeMonthsOf, getMember, memberCards } from "../services/queries.js";

export const membersRouter = Router();

const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  skill: z.string().max(60).optional(),
  language: z.string().max(40).optional(),
  status: z.enum(["current", "alumni"]).default("current"),
  open: z.enum(["true", "false"]).optional(),
});

/** Member directory with search and filters. */
membersRouter.get("/", async (req, res) => {
  const q = listSchema.parse(req.query);
  const where: Prisma.MemberWhereInput = {
    leftAt: q.status === "alumni" ? { not: null } : null,
    ...(q.skill ? { skills: { some: { skill: q.skill } } } : {}),
    ...(q.language ? { languages: { has: q.language } } : {}),
    ...(q.open === "true" ? { freeHours: { gt: 0 } } : {}),
    ...(q.q
      ? {
          OR: [
            { name: { contains: q.q, mode: "insensitive" } },
            { headline: { contains: q.q, mode: "insensitive" } },
            { skills: { some: { skill: { contains: q.q, mode: "insensitive" } } } },
          ],
        }
      : {}),
  };
  const overall = () => prisma.member.count({ where: { leftAt: q.status === "alumni" ? { not: null } : null } });
  if (req.query.limit !== undefined) {
    // The directory: newest members first, one page at a time.
    const pg = pageParams(req.query);
    const [members, matching, total] = await Promise.all([
      prisma.member.findMany({ where, include: { skills: true }, orderBy: [{ joinedAt: "desc" }, { id: "desc" }], ...skipTake(pg) }),
      prisma.member.count({ where }),
      overall(),
    ]);
    res.json({ ...page(await memberCards(prisma, members), matching, pg), overall: total });
    return;
  }
  // Pickers (kudos, startup lead) want everyone.
  const [members, total] = await Promise.all([
    prisma.member.findMany({ where, include: { skills: true }, orderBy: { joinedAt: "asc" } }),
    overall(),
  ]);
  const cards = await memberCards(prisma, members);
  res.json({ members: cards.sort((a, b) => b.lifetimePoints - a.lifetimePoints), total });
});

/** Filter options for the directory. */
membersRouter.get("/filters", async (_req, res) => {
  const [skills, members] = await Promise.all([
    prisma.memberSkill.findMany({ distinct: ["skill"], select: { skill: true }, orderBy: { skill: "asc" } }),
    prisma.member.findMany({ where: { leftAt: null }, select: { languages: true } }),
  ]);
  const languages = [...new Set(members.flatMap((m) => m.languages))].sort();
  res.json({ skills: skills.map((s) => s.skill), languages });
});

/**
 * Skill gaps: skills that open pitches and live startups need,
 * against how many members have them and how many free hours they have.
 */
membersRouter.get("/skill-gaps", async (_req, res) => {
  const [pitches, skills] = await Promise.all([
    prisma.pitch.findMany({ where: { status: "open" }, select: { title: true, needs: true } }),
    prisma.memberSkill.findMany({
      where: { member: { leftAt: null } },
      select: { skill: true, member: { select: { freeHours: true } } },
    }),
  ]);
  const demand = new Map<string, string[]>();
  for (const p of pitches) for (const need of p.needs) demand.set(need, [...(demand.get(need) ?? []), p.title]);

  const rows = [...demand.entries()].map(([skill, wantedBy]) => {
    const family = skillFamily(skill);
    const holders = skills.filter((s) => skillFamily(s.skill) === family);
    const freeHours = holders.reduce((a, s) => a + s.member.freeHours, 0);
    return { skill, wantedBy, members: holders.length, freeHours, gap: wantedBy.length * RULES.minWeeklyHoursPerProject - freeHours };
  });
  res.json(rows.sort((a, b) => b.gap - a.gap));
});

/** Who has free hours this week. */
membersRouter.get("/availability", async (_req, res) => {
  const members = await prisma.member.findMany({
    where: { leftAt: null },
    include: { skills: true },
    orderBy: { freeHours: "desc" },
  });
  res.json(await memberCards(prisma, members));
});

membersRouter.get("/:id", async (req, res) => {
  const member = await prisma.member.findUnique({ where: { id: req.params.id }, include: { skills: true } });
  if (!member) throw notFound("Member");
  const [card] = await memberCards(prisma, [member]);
  const kudos = await prisma.kudos.findMany({
    where: { toId: member.id },
    include: { from: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
  res.json({ ...card, kudos });
});

const availabilitySchema = z.object({
  freeHours: z.number().int().min(0).max(60),
  headline: z.string().trim().max(120).optional(),
  languages: z.array(z.string().trim().min(1).max(40)).max(8).optional(),
});

/** Members keep their own free hours, headline and languages up to date. */
membersRouter.patch("/me", async (req, res) => {
  const body = availabilitySchema.parse(req.body);
  await prisma.member.update({ where: { id: me(req).id }, data: body });
  res.status(204).end();
});

const reviewSchema = z.object({
  skill: z.enum(SKILL_NAMES as [string, ...string[]]),
  level: z.enum(SkillLevel),
});

/**
 * Peer review: a skill's level is set by teammates who shared a startup, never self-declared,
 * after the member's first 3 active months. It becomes the median of reviewers' latest reviews.
 */
membersRouter.post("/:id/reviews", async (req, res) => {
  const body = reviewSchema.parse(req.body);
  const reviewer = me(req);
  const reviewed = await prisma.$transaction(async (tx) => {
    const member = await getMember(tx, req.params.id);
    if (member.id === reviewer.id) throw badRequest("Skill levels are never self-declared");
    const has = await tx.memberSkill.findUnique({ where: { memberId_skill: { memberId: member.id, skill: body.skill } } });
    if (!has) throw badRequest(`${member.name} doesn't list ${body.skill}`);
    const shared = await tx.project.count({
      where: {
        AND: [
          { memberships: { some: { memberId: member.id } } },
          { memberships: { some: { memberId: reviewer.id } } },
        ],
      },
    });
    if (shared === 0) throw badRequest("Only teammates who have shared a startup can review each other");
    const months = await activeMonthsOf(tx, member);
    if (months < RULES.peerReviewAfterMonths) {
      throw badRequest(`Peer review opens after ${RULES.peerReviewAfterMonths} active months (now ${months})`);
    }
    await tx.peerReview.create({ data: { memberId: member.id, reviewerId: reviewer.id, ...body } });
    const reviews = await tx.peerReview.findMany({ where: { memberId: member.id, skill: body.skill } });
    const level = levelFromReviews(reviews) ?? has.level;
    await tx.memberSkill.update({ where: { memberId_skill: { memberId: member.id, skill: body.skill } }, data: { level } });
    return { memberId: member.id, level };
  });
  await notify(reviewed.memberId, {
    kind: "review",
    title: `${reviewer.name} reviewed your ${body.skill} skill`,
    body: `Your ${body.skill} level is now ${reviewed.level}.`,
    href: "/members",
    actorId: reviewer.id,
  });
  res.status(201).json({ ok: true });
});
