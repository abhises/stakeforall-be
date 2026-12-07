import express, { Router } from "express";
import { fullName, splitName } from "../services/names.js";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { notify } from "../services/notifications.js";
import { me } from "../auth.js";
import { RULES, SKILL_NAMES, SkillLevel, skillFamily } from "../config/rules.js";
import { prisma } from "../db.js";
import { levelFromReviews } from "../domain/points.js";
import type { Prisma } from "../generated/prisma/client.js";
import { badRequest, notFound } from "../middleware/errors.js";
import { loadAvatar, removeAvatar, saveAvatar } from "../services/imageStore.js";
import { activeMonthsOf, avatarUrlOf, getMember, memberCards } from "../services/queries.js";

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
    deletedAt: null,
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
  const overall = () => prisma.member.count({ where: { leftAt: q.status === "alumni" ? { not: null } : null, deletedAt: null } });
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

/** How well a member speaks a language, best first. */
export const LANGUAGE_LEVELS = ["native", "fluent", "professional", "conversational", "basic"] as const;

const profileSchema = z.object({
  firstName: z.string().trim().min(1, "First name is required").max(40).optional(),
  lastName: z.string().trim().max(40).optional(),
  headline: z.string().trim().max(120).optional(),
  bio: z.string().trim().max(2000).optional(),
  funTitle: z.string().trim().max(40).optional(),
  linkedinUrl: z
    .string()
    .trim()
    .max(200)
    .refine((u) => u === "" || /^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/.+/i.test(u), "Use your https://linkedin.com/… profile link")
    .optional(),
  showOnAbout: z.boolean().optional(),
  discordUsername: z
    .string()
    .trim()
    .max(37)
    .refine((u) => u === "" || /^[\w.]{2,32}(#\d{4})?$/.test(u), "That doesn't look like a Discord username (letters, numbers, _ and .)")
    .optional(),
  freeHours: z.number().int().min(0).max(60).optional(),
  /** Each language with how well the member speaks it; stored as the name list (for the directory filter) plus levels. */
  languages: z
    .array(z.object({ name: z.string().trim().min(1).max(40), level: z.enum(LANGUAGE_LEVELS) }))
    .max(8)
    .optional(),
  /** The full list of the member's skills. New ones start at "starter"; existing levels are kept. */
  skills: z.array(z.enum(SKILL_NAMES as [string, ...string[]])).min(1).max(12).optional(),
});

/** Members keep their own profile up to date: name, headline, about, free hours, languages and skills. */
membersRouter.patch("/me", async (req, res) => {
  const { skills, languages, ...rest } = profileSchema.parse(req.body);
  const memberId = me(req).id;
  // One entry per language, whatever the capitals: the last one wins.
  const langs = languages && [...new Map(languages.map((l) => [l.name.toLowerCase(), l])).values()];
  const named =
    rest.firstName !== undefined || rest.lastName !== undefined
      ? await (async () => {
          const cur = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { name: true, firstName: true, lastName: true } });
          const parts = splitName(cur.name);
          const firstName = rest.firstName ?? (cur.firstName || parts.firstName);
          const lastName = rest.lastName ?? (cur.firstName ? cur.lastName : parts.lastName);
          return { firstName, lastName, name: fullName(firstName, lastName) };
        })()
      : {};
  const body = {
    ...rest,
    ...named,
    ...(langs ? { languages: langs.map((l) => l.name), languageLevels: Object.fromEntries(langs.map((l) => [l.name, l.level])) } : {}),
  };
  await prisma.$transaction(async (tx) => {
    await tx.member.update({ where: { id: memberId }, data: body });
    if (skills) {
      const wanted = [...new Set(skills)];
      await tx.memberSkill.deleteMany({ where: { memberId, skill: { notIn: wanted } } });
      await tx.memberSkill.createMany({ data: wanted.map((skill) => ({ memberId, skill })), skipDuplicates: true });
    }
  });
  res.status(204).end();
});

// ---------- profile picture ----------

const AVATAR_TYPES: Record<string, (b: Buffer) => boolean> = {
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};

/** Upload a profile picture as the raw image body (the browser resizes it first). */
membersRouter.put("/me/avatar", express.raw({ type: Object.keys(AVATAR_TYPES), limit: "1mb" }), async (req, res) => {
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim();
  const data = req.body;
  if (!Buffer.isBuffer(data) || data.length === 0 || !AVATAR_TYPES[type]?.(data)) {
    throw badRequest("Upload a JPEG, PNG or WebP image");
  }
  const memberId = me(req).id;
  const now = new Date();
  await saveAvatar(memberId, data, type);
  await prisma.member.update({ where: { id: memberId }, data: { avatarUpdatedAt: now } });
  res.json({ avatarUrl: avatarUrlOf(memberId, now) });
});

membersRouter.delete("/me/avatar", async (req, res) => {
  const memberId = me(req).id;
  await prisma.member.update({ where: { id: memberId }, data: { avatarUpdatedAt: null } });
  await removeAvatar(memberId);
  res.status(204).end();
});

membersRouter.get("/:id/avatar", async (req, res) => {
  const avatar = await loadAvatar(req.params.id);
  if (!avatar) throw notFound("Picture");
  // The URL carries ?v=<updatedAt>, so a new picture gets a new URL and this one can be cached.
  res.set({ "content-type": avatar.type, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
  res.send(Buffer.from(avatar.data));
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
