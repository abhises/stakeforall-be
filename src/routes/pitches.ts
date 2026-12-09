import { Router } from "express";
import { notify } from "../services/notifications.js";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { me } from "../auth.js";
import { MilestoneType, RULES, SKILL_NAMES, skillFamily } from "../config/rules.js";
import { prisma } from "../db.js";
import { requirePermission } from "../services/permissions.js";
import type { Prisma } from "../generated/prisma/client.js";
import { badRequest, conflict, HttpError, notFound } from "../middleware/errors.js";
import { initials, logActivity } from "../services/queries.js";
import { serializable } from "./projects.js";

export const pitchesRouter = Router();

const include = {
  pitchedBy: { select: { id: true, name: true } },
  votes: { select: { memberId: true } },
  interests: { include: { member: { select: { name: true } } }, orderBy: { createdAt: "asc" as const } },
  _count: { select: { comments: true } },
  project: { select: { slug: true } },
} satisfies Prisma.PitchInclude;

type PitchRow = Prisma.PitchGetPayload<{ include: typeof include }>;

/** Ready once 5 people covering at least 2 different skills are interested. */
function readiness(p: PitchRow) {
  const families = new Set(p.interests.map((i) => skillFamily(i.skill)));
  return {
    interested: p.interests.length,
    target: RULES.pitchInterestTarget,
    skillFamilies: families.size,
    ready: p.interests.length >= RULES.pitchInterestTarget && families.size >= RULES.minDistinctSkills,
  };
}

function pitchView(p: PitchRow, viewerId: string, mySkills: string[]) {
  const myFamilies = new Set(mySkills.map(skillFamily));
  return {
    id: p.id,
    title: p.title,
    summary: p.summary,
    prototypeUrl: p.prototypeUrl,
    needs: p.needs.map((skill) => ({ skill, matchesYou: myFamilies.has(skillFamily(skill)) })),
    pitchedBy: p.pitchedBy,
    status: p.status,
    projectSlug: p.project?.slug ?? null,
    createdAt: p.createdAt,
    votes: p.votes.length,
    votedByYou: p.votes.some((v) => v.memberId === viewerId),
    interested: p.interests.map((i) => ({ memberId: i.memberId, initials: initials(i.member.name), name: i.member.name, skill: i.skill })),
    interestedByYou: p.interests.some((i) => i.memberId === viewerId),
    comments: p._count.comments,
    readiness: readiness(p),
  };
}

async function mySkills(memberId: string) {
  return (await prisma.memberSkill.findMany({ where: { memberId }, select: { skill: true } })).map((s) => s.skill);
}

const listSchema = z.object({
  sort: z.enum(["votes", "new", "interest"]).default("new"),
  matched: z.enum(["true", "false"]).optional(),
});

pitchesRouter.get("/", async (req, res) => {
  const q = listSchema.parse(req.query);
  const pg = pageParams(req.query);
  const viewer = me(req);
  const [pitches, skills] = await Promise.all([
    prisma.pitch.findMany({ where: { status: "open" }, include, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
    mySkills(viewer.id),
  ]);
  let views = pitches.map((p) => pitchView(p, viewer.id, skills));
  // "Matched for you": pitches that need a skill you have.
  if (q.matched === "true") views = views.filter((v) => v.needs.some((n) => n.matchesYou));
  if (q.sort === "votes") views.sort((a, b) => b.votes - a.votes);
  if (q.sort === "interest") views.sort((a, b) => b.interested.length - a.interested.length);
  // Votes and interest are computed, so the ranking (and the page) is cut in memory.
  res.json(pageOf(views, pg));
});

pitchesRouter.get("/:id", async (req, res) => {
  const viewer = me(req);
  const pitch = await prisma.pitch.findUnique({ where: { id: req.params.id }, include });
  if (!pitch) throw notFound("Pitch");
  const comments = await prisma.pitchComment.findMany({
    where: { pitchId: pitch.id },
    include: { member: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  });
  res.json({
    ...pitchView(pitch, viewer.id, await mySkills(viewer.id)),
    body: pitch.body,
    problem: pitch.problem,
    whyNow: pitch.whyNow,
    prototypeUrl: pitch.prototypeUrl,
    competitors: pitch.competitors,
    strengths: pitch.strengths,
    weaknesses: pitch.weaknesses,
    opportunities: pitch.opportunities,
    threats: pitch.threats,
    extra: pitch.extra,
    showOnWebsite: pitch.showOnWebsite,
    canEdit: pitch.pitchedById === viewer.id || viewer.role === "admin",
    canConvert: pitch.pitchedById === viewer.id || viewer.role === "admin",
    canDelete: pitch.pitchedById === viewer.id || viewer.role === "admin",
    comments: comments.map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: c.member.name, initials: initials(c.member.name) })),
  });
});

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const longText = z.string().trim().max(3000);

/** Every field of the "New pitch" window is optional; the same fields can be edited later by the pitcher. */
const pitchFields = {
  title: z.string().trim().max(80),
  summary: z.string().trim().max(1500).refine((s) => words(s) <= 150, "Keep it to 150 words"),
  problem: longText,
  whyNow: longText,
  prototypeUrl: z.union([z.literal(""), z.string().trim().max(500).regex(/^https?:\/\/\S+$/i, "Use a link starting with https://")]),
  competitors: longText,
  strengths: longText,
  weaknesses: longText,
  opportunities: longText,
  threats: longText,
  extra: longText,
  showOnWebsite: z.boolean(),
  body: z.string().trim().max(5000),
};
const pitchEditSchema = z.object(pitchFields).partial();
const pitchSchema = pitchEditSchema.extend({
  /** Older clients may still send these; the form no longer asks for them. */
  needs: z.array(z.enum(SKILL_NAMES as [string, ...string[]])).max(6).default([]),
  mySkill: z.string().min(1).max(60).optional(),
});

const UNTITLED = "Untitled pitch";

/** Anyone can pitch an idea, or bring an existing startup to the board. */
pitchesRouter.post("/", async (req, res) => {
  const { needs, mySkill: named, ...fields } = pitchSchema.parse(req.body);
  const viewer = me(req);
  await requirePermission(prisma, viewer, "pitch_ideas");
  // A member who pitches counts as the first interested person, with the skill they named or their first
  // profile skill. An admin can pitch without taking part (they can still say they're interested later).
  const mySkill = named ?? (await mySkills(viewer.id))[0] ?? "Generalist";
  const joins = viewer.role !== "admin";
  const pitch = await prisma.pitch.create({
    data: {
      ...fields,
      title: fields.title || UNTITLED,
      summary: fields.summary ?? "",
      needs,
      pitchedById: viewer.id,
      ...(joins ? { interests: { create: { memberId: viewer.id, skill: mySkill } } } : {}),
    },
  });
  await logActivity(prisma, {
    kind: "startup",
    text: `${viewer.name} pitched ${pitch.title}.`,
    href: `/pitches/${pitch.id}`,
    linkLabel: "View",
    actorId: viewer.id,
  });
  res.status(201).json({ id: pitch.id });
});

/** The pitcher can edit their pitch any time after posting; so can an admin, and the pitcher is told. */
pitchesRouter.patch("/:id", async (req, res) => {
  const body = pitchEditSchema.parse(req.body);
  const viewer = me(req);
  const pitch = await prisma.pitch.findUnique({ where: { id: req.params.id } });
  if (!pitch) throw notFound("Pitch");
  if (pitch.pitchedById !== viewer.id && viewer.role !== "admin") {
    throw new HttpError(403, "Only the person who pitched it can edit this pitch");
  }
  const updated = await prisma.pitch.update({
    where: { id: pitch.id },
    data: { ...body, ...(body.title !== undefined ? { title: body.title || UNTITLED } : {}) },
  });
  if (pitch.pitchedById !== viewer.id) {
    await notify(pitch.pitchedById, {
      kind: "pitch",
      title: `${viewer.name} edited your pitch ${updated.title}`,
      href: `/pitches/${pitch.id}`,
      actorId: viewer.id,
    });
  }
  res.json({ ok: true });
});

const deleteSchema = z.object({ feedback: z.string().trim().max(2000).default("") });

/**
 * The pitcher (or an admin) can take a pitch down; votes, interest and comments go with it.
 * An admin removing someone else's pitch writes feedback, which is sent to the pitcher.
 */
pitchesRouter.delete("/:id", async (req, res) => {
  const { feedback } = deleteSchema.parse(req.body ?? {});
  const viewer = me(req);
  const pitch = await prisma.pitch.findUnique({ where: { id: req.params.id } });
  if (!pitch) throw notFound("Pitch");
  if (pitch.pitchedById !== viewer.id && viewer.role !== "admin") {
    throw new HttpError(403, "Only the person who pitched it can delete this pitch");
  }
  if (pitch.status === "converted") throw conflict("This pitch is already a startup, so it can't be deleted");
  const byAdmin = pitch.pitchedById !== viewer.id;
  if (byAdmin && !feedback) throw badRequest("Tell the pitcher why it's being removed", "feedback");
  await prisma.pitch.delete({ where: { id: pitch.id } });
  if (byAdmin) {
    await notify(pitch.pitchedById, {
      kind: "pitch",
      title: `${viewer.name} removed your pitch ${pitch.title}`,
      body: feedback,
      href: "/pitches",
      actorId: viewer.id,
    });
  }
  res.status(204).end();
});

async function openPitch(id: string) {
  const pitch = await prisma.pitch.findUnique({ where: { id } });
  if (!pitch) throw notFound("Pitch");
  if (pitch.status !== "open") throw conflict("This pitch is no longer open");
  return pitch;
}

/** Upvote (toggle). */
pitchesRouter.post("/:id/vote", async (req, res) => {
  const viewer = me(req);
  const pitch = await openPitch(req.params.id);
  const key = { pitchId_memberId: { pitchId: pitch.id, memberId: viewer.id } };
  const existing = await prisma.pitchVote.findUnique({ where: key });
  if (existing) await prisma.pitchVote.delete({ where: key });
  else await prisma.pitchVote.create({ data: { pitchId: pitch.id, memberId: viewer.id } });
  res.json({ voted: !existing });
});

const interestSchema = z.object({ skill: z.string().min(1).max(60).optional() });

/** "I'm interested" (toggle), with the skill you'd bring. */
pitchesRouter.post("/:id/interest", async (req, res) => {
  const body = interestSchema.parse(req.body ?? {});
  const viewer = me(req);
  const pitch = await openPitch(req.params.id);
  const key = { pitchId_memberId: { pitchId: pitch.id, memberId: viewer.id } };
  const existing = await prisma.pitchInterest.findUnique({ where: key });
  if (existing) {
    // Members who pitch stay on the team; an admin can pitch without taking part.
    if (pitch.pitchedById === viewer.id && viewer.role !== "admin") throw badRequest("The pitcher is always on the team");
    await prisma.pitchInterest.delete({ where: key });
    res.json({ interested: false });
    return;
  }
  await requirePermission(prisma, viewer, "join_leave");
  const skills = await mySkills(viewer.id);
  const skill = body.skill ?? skills[0];
  if (!skill || !skills.includes(skill)) throw badRequest("Pick one of your skills");
  await prisma.pitchInterest.create({ data: { pitchId: pitch.id, memberId: viewer.id, skill } });
  await notify(pitch.pitchedById, {
    kind: "pitch",
    title: `${viewer.name} is interested in ${pitch.title}`,
    body: `Would bring ${skill}.`,
    href: `/pitches/${pitch.id}`,
    actorId: viewer.id,
  });

  const after = await prisma.pitch.findUniqueOrThrow({ where: { id: pitch.id }, include });
  const r = readiness(after);
  if (r.ready && after.interests.length === RULES.pitchInterestTarget) {
    await logActivity(prisma, {
      kind: "startup",
      text: `${pitch.title} reached ${r.target} interested people on the pitch board.`,
      href: `/pitches/${pitch.id}`,
      linkLabel: "View",
    });
    await notify(pitch.pitchedById, {
      kind: "pitch",
      title: `${pitch.title} is ready to become a startup`,
      body: `${r.target} people are in, covering enough skills. Start it from the pitch page.`,
      href: `/pitches/${pitch.id}`,
    });
  }
  res.json({ interested: true });
});

const commentSchema = z.object({ body: z.string().trim().min(1).max(2000) });

pitchesRouter.post("/:id/comments", async (req, res) => {
  const { body } = commentSchema.parse(req.body);
  const pitch = await prisma.pitch.findUnique({ where: { id: req.params.id } });
  if (!pitch) throw notFound("Pitch");
  const viewer = me(req);
  const earlier = await prisma.pitchComment.findMany({ where: { pitchId: pitch.id }, select: { memberId: true }, distinct: ["memberId"] });
  await prisma.pitchComment.create({ data: { pitchId: pitch.id, memberId: viewer.id, body } });
  // The pitcher and everyone who commented before hear about new comments.
  await notify([pitch.pitchedById, ...earlier.map((c) => c.memberId)], {
    kind: "pitch",
    title: `${viewer.name} commented on ${pitch.title}`,
    body: body.length > 160 ? `${body.slice(0, 157)}…` : body,
    href: `/pitches/${pitch.id}`,
    actorId: viewer.id,
  });
  res.status(201).json({ ok: true });
});

const convertSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{2,40}$/, "Use 2–40 lowercase letters, numbers and dashes"),
  milestoneType: z.enum(MilestoneType),
  milestoneTitle: z.string().trim().min(1).max(200),
});

/**
 * Turn a ready pitch into a startup: the interested people become the team,
 * the pitcher leads, and the first 6-month sprint starts.
 */
pitchesRouter.post("/:id/convert", async (req, res) => {
  const body = convertSchema.parse(req.body);
  const viewer = me(req);
  const project = await serializable(async (tx) => {
    const pitch = await tx.pitch.findUnique({ where: { id: req.params.id }, include });
    if (!pitch) throw notFound("Pitch");
    if (pitch.status !== "open") throw conflict("This pitch is no longer open");
    if (pitch.pitchedById !== viewer.id && viewer.role !== "admin") {
      throw new HttpError(403, "Only the person who pitched it can start it");
    }
    const r = readiness(pitch);
    if (!r.ready) {
      throw conflict(`Needs ${r.target} interested people covering ${RULES.minDistinctSkills}+ skills (now ${r.interested}, ${r.skillFamilies} skills)`);
    }
    if (await tx.project.findUnique({ where: { slug: body.slug } })) throw conflict("That web address is taken");

    // No caps: everyone who said they're in joins the team.
    const team = pitch.interests;

    const created = await tx.project.create({
      data: {
        slug: body.slug,
        name: pitch.title,
        tagline: pitch.summary,
        milestoneType: body.milestoneType,
        milestoneTitle: body.milestoneTitle,
        milestoneDeadline: new Date(Date.now() + RULES.sprintWeeks * 7 * 864e5),
        chatChannel: `#${body.slug}`,
        memberships: {
          // The pitcher leads; if they aren't on the team (an admin's pitch), the first person who joined does.
          create: team.map((i, n) => ({
            memberId: i.memberId,
            isLead: team.some((x) => x.memberId === pitch.pitchedById) ? i.memberId === pitch.pitchedById : n === 0,
          })),
        },
      },
    });
    await tx.pitch.update({ where: { id: pitch.id }, data: { status: "converted", projectId: created.id } });
    await logActivity(tx, {
      kind: "startup",
      text: `${pitch.title} became a startup. Sprint 1: ${body.milestoneTitle}.`,
      href: `/projects/${created.slug}`,
      linkLabel: "Open",
      actorId: viewer.id,
    });
    return { ...created, teamIds: team.map((i) => i.memberId) };
  });
  await notify(project.teamIds, {
    kind: "startup",
    title: `${project.name} is now a startup, and you're on the team`,
    body: `Sprint 1: ${project.milestoneTitle}`,
    href: `/projects/${project.slug}`,
    actorId: viewer.id,
  });
  res.status(201).json({ slug: project.slug });
});
