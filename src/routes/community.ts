import { Router } from "express";
import { notify } from "../services/notifications.js";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { me } from "../auth.js";
import { SKILL_NAMES, skillFamily } from "../config/rules.js";
import { prisma } from "../db.js";
import { requirePermission } from "../services/permissions.js";
import { calculatePoints } from "../domain/points.js";
import { badRequest, conflict, HttpError, notFound } from "../middleware/errors.js";
import { activeMonthsOf, checkDayTotal, getProject, MAX_HOURS_PER_DAY, initials, lifetimePoints, logActivity, totalOf } from "../services/queries.js";

export const communityRouter = Router();

/** Badge counts for the tabs. */
communityRouter.get("/counts", async (req, res) => {
  const viewer = me(req);
  const [proposals, help] = await Promise.all([
    prisma.proposal.count({ where: { closesAt: { gt: new Date() }, votes: { none: { memberId: viewer.id } } } }),
    prisma.helpRequest.count({ where: { status: "open" } }),
  ]);
  res.json({ proposals, help });
});

// ---------- activity ----------

const activitySchema = z.object({ kind: z.enum(["milestone", "member", "vote", "startup"]).optional() });

communityRouter.get("/activity", async (req, res) => {
  const { kind } = activitySchema.parse(req.query);
  const pg = pageParams(req.query);
  const where = kind ? { kind } : {};
  const [rows, total] = await Promise.all([
    prisma.activity.findMany({
      where,
      include: { actor: { select: { name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.activity.count({ where }),
  ]);
  res.json(page(rows.map((a) => ({ ...a, actorInitials: a.actor ? initials(a.actor.name) : null })), total, pg));
});

// ---------- proposals ----------

communityRouter.get("/proposals", async (req, res) => {
  const viewer = me(req);
  const pg = pageParams(req.query);
  const [proposals, total, lifetime] = await Promise.all([
    prisma.proposal.findMany({
      include: { votes: true, createdBy: { select: { name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.proposal.count(),
    lifetimePoints(prisma),
  ]);
  const all = totalOf(lifetime);
  const weight = (id: string) => lifetime.get(id) ?? 0;
  const items = proposals.map(({ votes, createdBy, ...p }) => {
      const forW = votes.filter((v) => v.inFavour).reduce((a, v) => a + weight(v.memberId), 0);
      const againstW = votes.filter((v) => !v.inFavour).reduce((a, v) => a + weight(v.memberId), 0);
      const voted = forW + againstW;
      const open = p.closesAt > new Date();
      return {
        ...p,
        createdByName: createdBy.name,
        open,
        outcome: open ? null : forW > againstW ? "passed" : "rejected",
        forShare: voted > 0 ? forW / voted : 0,
        againstShare: voted > 0 ? againstW / voted : 0,
        voters: votes.length,
        turnout: all > 0 ? voted / all : 0,
        yourVote: votes.find((v) => v.memberId === viewer.id)?.inFavour ?? null,
      };
    });
  res.json({ ...page(items, total, pg), yourWeight: all > 0 ? weight(viewer.id) / all : 0 });
});

const proposalSchema = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(2000),
  days: z.number().int().min(3).max(30).default(14),
});

/** Any member can propose a change to how the cooperative works. */
communityRouter.post("/proposals", async (req, res) => {
  const body = proposalSchema.parse(req.body);
  const viewer = me(req);
  await requirePermission(prisma, viewer, "pitch_ideas");
  const proposal = await prisma.proposal.create({
    data: { title: body.title, body: body.body, createdById: viewer.id, closesAt: new Date(Date.now() + body.days * 864e5) },
  });
  await logActivity(prisma, { kind: "vote", text: `Proposal "${proposal.title}" is open for voting.`, href: "/community?tab=proposals", linkLabel: "Vote", actorId: viewer.id });
  res.status(201).json({ id: proposal.id });
});

const voteSchema = z.object({ inFavour: z.boolean() });

communityRouter.post("/proposals/:id/votes", async (req, res) => {
  const { inFavour } = voteSchema.parse(req.body);
  const viewer = me(req);
  await requirePermission(prisma, viewer, "pitch_ideas");
  const proposal = await prisma.proposal.findUnique({ where: { id: req.params.id } });
  if (!proposal) throw notFound("Proposal");
  if (proposal.closesAt <= new Date()) throw conflict("Voting has closed");
  await prisma.proposalVote.upsert({
    where: { proposalId_memberId: { proposalId: proposal.id, memberId: viewer.id } },
    create: { proposalId: proposal.id, memberId: viewer.id, inFavour },
    update: { inFavour, createdAt: new Date() },
  });
  res.json({ ok: true });
});

// ---------- help requests ----------

const helpListSchema = z.object({ matches: z.enum(["true", "false"]).optional() });

/** Small jobs from any startup. Helping earns points, even on startups you're not on. */
communityRouter.get("/help", async (req, res) => {
  const viewer = me(req);
  const q = helpListSchema.parse(req.query);
  const pg = pageParams(req.query);
  const [rows, skills, activeMonths] = await Promise.all([
    prisma.helpRequest.findMany({
      where: { status: { in: ["open", "helping"] } },
      include: {
        project: { select: { slug: true, name: true } },
        askedBy: { select: { id: true, name: true } },
        helper: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }),
    prisma.memberSkill.findMany({ where: { memberId: viewer.id } }),
    activeMonthsOf(prisma, viewer),
  ]);
  const families = new Map(skills.map((s) => [skillFamily(s.skill), s.level]));
  const views = rows.map((h) => {
    const level = skills.find((s) => s.skill === h.skill)?.level ?? families.get(skillFamily(h.skill)) ?? "starter";
    return {
      ...h,
      matchesYou: families.has(skillFamily(h.skill)),
      // What you would earn, at your level for that skill.
      estimatedPoints: calculatePoints(h.hours, level, activeMonths).points,
      askedByYou: h.askedById === viewer.id,
      helpingYou: h.helperId === viewer.id,
    };
  });
  // "Matches my skills" depends on skill families, so that filter (and the page) is cut in memory.
  res.json(pageOf(q.matches === "true" ? views.filter((v) => v.matchesYou) : views, pg));
});

const helpSchema = z.object({
  project: z.string().min(1).max(80),
  skill: z.enum(SKILL_NAMES as [string, ...string[]]),
  title: z.string().trim().min(1).max(200),
  hours: z.number().positive().max(MAX_HOURS_PER_DAY, `At most ${MAX_HOURS_PER_DAY} h`),
});

communityRouter.post("/help", async (req, res) => {
  const body = helpSchema.parse(req.body);
  const viewer = me(req);
  const project = await getProject(prisma, body.project);
  const onTeam = await prisma.projectMembership.findFirst({ where: { projectId: project.id, memberId: viewer.id, leftAt: null } });
  if (!onTeam) throw new HttpError(403, "Ask for help on a startup you're on");
  const help = await prisma.helpRequest.create({
    data: { projectId: project.id, skill: body.skill, title: body.title, hours: body.hours, askedById: viewer.id },
  });
  res.status(201).json({ id: help.id });
});

communityRouter.post("/help/:id/take", async (req, res) => {
  const viewer = me(req);
  const help = await prisma.helpRequest.findUnique({ where: { id: req.params.id } });
  if (!help) throw notFound("Help request");
  if (help.status !== "open") throw conflict("Someone is already helping");
  if (help.askedById === viewer.id) throw badRequest("You asked for this one");
  if (viewer.role === "observer") throw badRequest("Observers can't take help requests");
  const taken = await prisma.helpRequest.updateMany({
    where: { id: help.id, status: "open" },
    data: { status: "helping", helperId: viewer.id },
  });
  if (taken.count === 0) throw conflict("Someone just took it");
  await notify(help.askedById, {
    kind: "help",
    title: `${viewer.name} is helping with your request`,
    body: help.title,
    href: "/help",
    actorId: viewer.id,
  });
  res.json({ ok: true });
});

/** The person who asked confirms it's done; the helper's hours go into the ledger, approved. */
communityRouter.post("/help/:id/done", async (req, res) => {
  const viewer = me(req);
  const done = await prisma.$transaction(async (tx) => {
    const help = await tx.helpRequest.findUnique({ where: { id: req.params.id }, include: { helper: true, project: true } });
    if (!help) throw notFound("Help request");
    if (help.askedById !== viewer.id) throw new HttpError(403, "Only the person who asked can mark it done");
    if (help.status !== "helping" || !help.helper) throw conflict("Nobody is helping yet");
    const skills = await tx.memberSkill.findMany({ where: { memberId: help.helper.id } });
    const level =
      skills.find((s) => s.skill === help.skill)?.level ??
      skills.find((s) => skillFamily(s.skill) === skillFamily(help.skill))?.level ??
      "starter";
    await checkDayTotal(tx, help.helper.id, new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`), help.hours);
    const calc = calculatePoints(help.hours, level, await activeMonthsOf(tx, help.helper));
    await tx.timeLog.create({
      data: {
        projectId: help.projectId,
        memberId: help.helper.id,
        kind: "help",
        skill: help.skill,
        date: new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`),
        hours: help.hours,
        note: help.title,
        skillMultiplier: calc.skillMultiplier,
        tenureMultiplier: calc.tenureMultiplier,
        points: calc.points,
        status: "approved",
        approvedById: viewer.id,
      },
    });
    await tx.helpRequest.update({ where: { id: help.id }, data: { status: "done" } });
    await logActivity(tx, {
      kind: "member",
      text: `${help.helper.name} helped ${help.project.name}: ${help.title}.`,
      href: `/projects/${help.project.slug}`,
      linkLabel: "Open",
      actorId: help.helper.id,
    });
    return { helperId: help.helper.id, title: help.title, hours: help.hours, points: calc.points, project: help.project.name };
  });
  await notify(done.helperId, {
    kind: "help",
    title: `${viewer.name} marked your help on ${done.project} as done`,
    body: `+${done.points} points for ${done.hours} h · ${done.title}`,
    href: "/wallet",
    actorId: viewer.id,
  });
  res.json({ ok: true });
});

// ---------- kudos ----------

export const KUDOS_TAGS = ["Team player", "Taught me something", "Great work", "Helpful"] as const;

communityRouter.get("/kudos", async (req, res) => {
  const viewer = me(req);
  const pg = pageParams(req.query);
  const [rows, total] = await Promise.all([
    prisma.kudos.findMany({
      include: { from: { select: { id: true, name: true } }, to: { select: { id: true, name: true } }, plusOnes: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.kudos.count(),
  ]);
  const items = rows.map(({ plusOnes, ...k }) => ({ ...k, plusOnes: plusOnes.length, plusOnedByYou: plusOnes.some((p) => p.memberId === viewer.id) }));
  res.json({ ...page(items, total, pg), tags: KUDOS_TAGS });
});

const kudosSchema = z.object({
  toId: z.string().min(1),
  message: z.string().trim().min(1).max(280),
  tag: z.enum(KUDOS_TAGS),
});

communityRouter.post("/kudos", async (req, res) => {
  const body = kudosSchema.parse(req.body);
  const viewer = me(req);
  if (body.toId === viewer.id) throw badRequest("Kudos are for someone else");
  const to = await prisma.member.findUnique({ where: { id: body.toId } });
  if (!to || to.leftAt) throw notFound("Member");
  await prisma.kudos.create({ data: { fromId: viewer.id, ...body } });
  await notify(to.id, { kind: "kudos", title: `${viewer.name} sent you kudos: ${body.tag}`, body: body.message, href: "/community", actorId: viewer.id });
  res.status(201).json({ ok: true });
});

communityRouter.post("/kudos/:id/plus-one", async (req, res) => {
  const viewer = me(req);
  const kudos = await prisma.kudos.findUnique({ where: { id: req.params.id } });
  if (!kudos) throw notFound("Kudos");
  const key = { kudosId_memberId: { kudosId: kudos.id, memberId: viewer.id } };
  const existing = await prisma.kudosPlusOne.findUnique({ where: key });
  if (existing) await prisma.kudosPlusOne.delete({ where: key });
  else await prisma.kudosPlusOne.create({ data: { kudosId: kudos.id, memberId: viewer.id } });
  res.json({ plusOned: !existing });
});
