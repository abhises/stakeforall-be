import { Router, type Request } from "express";
import { z } from "zod";
import { adminIds, notify } from "../services/notifications.js";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import { HttpError, notFound } from "../middleware/errors.js";
import { can } from "../services/permissions.js";
import { activeMembership, getProject, logActivity } from "../services/queries.js";
import { b, projectLog, type LogArea } from "../services/projectLog.js";

/** A startup's workspace: roadmap, experiments, customer feedback, open roles and milestone proofs. */
export const workspaceRouter = Router({ mergeParams: true });

async function context(req: Request, need: "view" | "team" | "lead") {
  const member = me(req);
  // mergeParams: the slug comes from the parent route (/api/projects/:slug/workspace).
  const project = await getProject(prisma, String((req.params as Record<string, string>).slug));
  const pm = await activeMembership(prisma, project.id, member.id);
  const isLead = member.role === "admin" || !!pm?.isLead;
  const onTeam = member.role === "admin" || !!pm;
  if (need === "team" && !onTeam) throw new HttpError(403, "Only the team can change the workspace");
  if (need === "lead" && !(isLead && (await can(prisma, member, "set_milestones", project)))) {
    throw new HttpError(403, "Only the project lead can do this");
  }
  return { member, project, onTeam, isLead };
}

const ownerSelect = { select: { id: true, name: true } } as const;

const log = (projectId: string, actorId: string, area: LogArea, text: string, itemOwnerId?: string | null) =>
  projectLog(prisma, { projectId, actorId, area, text, itemOwnerId });

workspaceRouter.get("/", async (req, res) => {
  const { project, onTeam, isLead } = await context(req, "view");
  const [roadmap, experiments, feedback, openRoles, proofs, links] = await Promise.all([
    prisma.roadmapItem.findMany({ where: { projectId: project.id }, include: { owner: ownerSelect }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }),
    prisma.experiment.findMany({ where: { projectId: project.id }, include: { owner: ownerSelect }, orderBy: [{ startedOn: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }] }),
    prisma.feedback.findMany({ where: { projectId: project.id, status: { not: "archived" } }, orderBy: [{ receivedOn: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }] }),
    prisma.openRole.findMany({ where: { projectId: project.id } }),
    prisma.milestoneProof.findMany({ where: { projectId: project.id }, orderBy: { createdAt: "desc" }, include: { sentBy: { select: { name: true } } } }),
    prisma.projectLink.findMany({ where: { projectId: project.id }, include: { addedBy: ownerSelect }, orderBy: { updatedAt: "desc" } }),
  ]);
  res.json({
    project: {
      slug: project.slug,
      name: project.name,
      stage: project.stage,
      sprintNumber: project.sprintNumber,
      milestoneTitle: project.milestoneTitle,
      description: project.description,
      nextMilestone: project.nextMilestone,
      websiteUrl: project.websiteUrl,
      isPublic: project.isPublic,
    },
    viewer: { onTeam, isLead },
    roadmap,
    experiments,
    feedback,
    openRoles,
    proofs,
    links,
  });
});

// ---------- roadmap: Now / Next / Later ----------

const month = z.union([z.literal(""), z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Pick a month")]);

const roadmapSchema = z.object({
  title: z.string().trim().min(1).max(200),
  column: z.enum(["now", "next", "later"]).default("next"),
  ownerId: z.string().nullable().default(null),
  isPublic: z.boolean().default(false),
  /** Target month "2027-01", or "" for an idea. */
  target: month.default(""),
  done: z.boolean().default(false),
});

workspaceRouter.post("/roadmap", async (req, res) => {
  const { project, member } = await context(req, "team");
  const { done, ...body } = roadmapSchema.parse(req.body);
  const position = await prisma.roadmapItem.count({ where: { projectId: project.id, column: body.column } });
  const item = await prisma.roadmapItem.create({ data: { ...body, doneAt: done ? new Date() : null, projectId: project.id, position } });
  await log(project.id, member.id, "roadmap", `added the milestone ${b(item.title)}`);
  res.status(201).json(item);
});

const roadmapPatch = z.object({
  column: z.enum(["now", "next", "later"]).optional(),
  isPublic: z.boolean().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  target: month.optional(),
  done: z.boolean().optional(),
});

workspaceRouter.patch("/roadmap/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const { done, ...body } = roadmapPatch.parse(req.body);
  const item = await prisma.roadmapItem.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!item) throw notFound("Roadmap item");
  const doneAt = done === undefined ? undefined : done ? (item.doneAt ?? new Date()) : null;
  const updated = await prisma.roadmapItem.update({ where: { id: item.id }, data: { ...body, doneAt } });
  const t = b(updated.title);
  const line =
    done !== undefined && done !== !!item.doneAt
      ? done ? `marked the milestone ${t} as done` : `reopened the milestone ${t}`
      : body.column && body.column !== item.column
        ? `moved the milestone ${t} to ${{ now: "Now", next: "Next", later: "Later" }[body.column]}`
        : `edited the milestone ${t}`;
  await log(project.id, member.id, "roadmap", line, item.ownerId);
  res.json(updated);
});

workspaceRouter.delete("/roadmap/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const item = await prisma.roadmapItem.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (item) {
    await prisma.roadmapItem.delete({ where: { id: item.id } });
    await log(project.id, member.id, "roadmap", `deleted the milestone ${b(item.title)}`, item.ownerId);
  }
  res.status(204).end();
});

// ---------- experiments: name, hypothesis, owner, started, result ----------

const day = z.iso.date().nullable();
const toDate = (d: string | null | undefined) => (d === undefined ? undefined : d ? new Date(`${d}T00:00:00Z`) : null);

async function requireOnTeam(projectId: string, memberId: string) {
  if (!(await activeMembership(prisma, projectId, memberId))) throw new HttpError(400, "That person isn't on the team");
}

const experimentSchema = z.object({
  title: z.string().trim().min(1).max(120),
  belief: z.string().trim().min(1).max(500),
  ownerId: z.string().min(1).optional(),
  status: z.enum(["running", "finished"]).default("running"),
  startedOn: day.default(null),
  learned: z.string().trim().max(500).default(""),
  // Older workspace form fields, still accepted.
  test: z.string().trim().max(300).default(""),
  success: z.string().trim().max(200).default(""),
});

workspaceRouter.post("/experiments", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = experimentSchema.parse(req.body);
  const ownerId = body.ownerId ?? member.id;
  if (ownerId !== member.id) await requireOnTeam(project.id, ownerId);
  const exp = await prisma.experiment.create({
    data: {
      ...body,
      ownerId,
      startedOn: toDate(body.startedOn) ?? new Date(new Date().toISOString().slice(0, 10)),
      endedAt: body.status === "finished" ? new Date() : null,
      projectId: project.id,
    },
  });
  await log(project.id, member.id, "experiments", `started the experiment ${b(exp.title)}`);
  res.status(201).json(exp);
});

const experimentPatch = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  belief: z.string().trim().min(1).max(500).optional(),
  ownerId: z.string().min(1).optional(),
  status: z.enum(["running", "finished"]).optional(),
  startedOn: day.optional(),
  learned: z.string().trim().max(500).optional(),
});

workspaceRouter.patch("/experiments/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = experimentPatch.parse(req.body);
  const exp = await prisma.experiment.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!exp) throw notFound("Experiment");
  if (body.ownerId && body.ownerId !== exp.ownerId) await requireOnTeam(project.id, body.ownerId);
  const endedAt = body.status === undefined ? undefined : body.status === "finished" ? (exp.endedAt ?? new Date()) : null;
  const updated = await prisma.experiment.update({ where: { id: exp.id }, data: { ...body, startedOn: toDate(body.startedOn), endedAt } });
  const wasFinished = exp.status !== "running";
  const line =
    body.status && (body.status === "finished") !== wasFinished
      ? body.status === "finished" ? `finished the experiment ${b(updated.title)}` : `restarted the experiment ${b(updated.title)}`
      : `edited the experiment ${b(updated.title)}`;
  await log(project.id, member.id, "experiments", line, exp.ownerId);
  res.json(updated);
});

workspaceRouter.delete("/experiments/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const exp = await prisma.experiment.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (exp) {
    await prisma.experiment.delete({ where: { id: exp.id } });
    await log(project.id, member.id, "experiments", `deleted the experiment ${b(exp.title)}`, exp.ownerId);
  }
  res.status(204).end();
});

const experimentResult = z.object({ status: z.enum(["worked", "failed"]), learned: z.string().trim().min(1).max(500) });

workspaceRouter.post("/experiments/:id/result", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = experimentResult.parse(req.body);
  const exp = await prisma.experiment.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!exp) throw notFound("Experiment");
  await log(project.id, member.id, "experiments", `finished the experiment ${b(exp.title)}`, exp.ownerId);
  res.json(await prisma.experiment.update({ where: { id: exp.id }, data: { ...body, endedAt: new Date() } }));
});

// ---------- documents: links with a type ----------

const link = z.string().trim().max(500).regex(/^https?:\/\/\S+$/i, "Use a link starting with https://");
const linkSchema = z.object({
  name: z.string().trim().min(1).max(120),
  type: z.string().trim().min(1).max(30).default("Doc"),
  url: link,
});

workspaceRouter.post("/links", async (req, res) => {
  const { project, member } = await context(req, "team");
  const doc = await prisma.projectLink.create({ data: { ...linkSchema.parse(req.body), projectId: project.id, addedById: member.id } });
  await log(project.id, member.id, "documents", `added the document ${b(doc.name)}`);
  res.status(201).json(doc);
});

workspaceRouter.patch("/links/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = linkSchema.partial().parse(req.body);
  const doc = await prisma.projectLink.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!doc) throw notFound("Document");
  const updated = await prisma.projectLink.update({ where: { id: doc.id }, data: body });
  await log(project.id, member.id, "documents", `edited the document ${b(updated.name)}`, doc.addedById);
  res.json(updated);
});

workspaceRouter.delete("/links/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const doc = await prisma.projectLink.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (doc) {
    await prisma.projectLink.delete({ where: { id: doc.id } });
    await log(project.id, member.id, "documents", `deleted the document ${b(doc.name)}`, doc.addedById);
  }
  res.status(204).end();
});

/** The start of a quote, for the Log. */
const short = (quote: string) => {
  const q = quote.replace(/^["“]|["”]$/g, "");
  return q.length > 60 ? `${q.slice(0, 57)}…` : q;
};

// ---------- customer feedback: quote, from, source, date, New / Handled ----------

const feedbackSchema = z.object({
  quote: z.string().trim().min(1).max(500),
  /** Who said it, e.g. "Beta user". */
  source: z.string().trim().min(1).max(60).default("Customer"),
  /** Where it came in, e.g. Email or Discord. */
  channel: z.string().trim().min(1).max(60).default("Email"),
  tag: z.string().trim().max(40).default(""),
  receivedOn: day.default(null),
  status: z.enum(["new", "handled"]).default("new"),
});

workspaceRouter.post("/feedback", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = feedbackSchema.parse(req.body);
  const fb = await prisma.feedback.create({ data: { ...body, receivedOn: toDate(body.receivedOn) ?? new Date(new Date().toISOString().slice(0, 10)), projectId: project.id } });
  await log(project.id, member.id, "feedback", `added feedback from ${fb.source}: ${b(short(fb.quote))}`);
  res.status(201).json(fb);
});

const feedbackPatch = z.object({
  quote: z.string().trim().min(1).max(500).optional(),
  source: z.string().trim().min(1).max(60).optional(),
  channel: z.string().trim().min(1).max(60).optional(),
  receivedOn: day.optional(),
  status: z.enum(["new", "handled"]).optional(),
});

workspaceRouter.patch("/feedback/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = feedbackPatch.parse(req.body);
  const fb = await prisma.feedback.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!fb) throw notFound("Feedback");
  const updated = await prisma.feedback.update({ where: { id: fb.id }, data: { ...body, receivedOn: toDate(body.receivedOn) } });
  const q = b(short(updated.quote));
  const line =
    body.status && (body.status === "new") !== (fb.status === "new")
      ? body.status === "handled" ? `marked the feedback ${q} as handled` : `marked the feedback ${q} as new`
      : `edited the feedback ${q}`;
  await log(project.id, member.id, "feedback", line);
  res.json(updated);
});

workspaceRouter.delete("/feedback/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const fb = await prisma.feedback.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (fb) {
    await prisma.feedback.delete({ where: { id: fb.id } });
    await log(project.id, member.id, "feedback", `deleted the feedback ${b(short(fb.quote))}`);
  }
  res.status(204).end();
});

const feedbackAction = z.object({ action: z.enum(["make_task", "archive"]) });

/** "Make it a task" adds a milestone task (unowned) and marks the feedback as handled. */
workspaceRouter.post("/feedback/:id", async (req, res) => {
  const { project, member } = await context(req, "team");
  const { action } = feedbackAction.parse(req.body);
  const fb = await prisma.feedback.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!fb) throw notFound("Feedback");
  if (action === "archive") {
    await prisma.feedback.update({ where: { id: fb.id }, data: { status: "archived" } });
    await log(project.id, member.id, "feedback", `archived the feedback ${b(short(fb.quote))}`);
  } else {
    if (project.stage === "vote") throw new HttpError(409, "Tasks are locked while members vote");
    const position = await prisma.task.count({ where: { projectId: project.id } });
    await prisma.$transaction([
      prisma.task.create({ data: { projectId: project.id, title: `Feedback: ${fb.quote.replace(/^"|"$/g, "").slice(0, 180)}`, position } }),
      prisma.feedback.update({ where: { id: fb.id }, data: { status: "task_created" } }),
    ]);
    await log(project.id, member.id, "feedback", `made the feedback ${b(short(fb.quote))} into a task`);
  }
  res.json({ ok: true });
});

// ---------- public page details & open roles (lead) ----------

const detailsSchema = z.object({
  description: z.string().trim().max(3000).optional(),
  nextMilestone: z.string().trim().max(200).optional(),
  websiteUrl: z.union([z.literal(""), z.string().trim().max(300).regex(/^https?:\/\/\S+$/i, "Use a link starting with https://")]).optional(),
});

workspaceRouter.patch("/details", async (req, res) => {
  const { project } = await context(req, "lead");
  await prisma.project.update({ where: { id: project.id }, data: detailsSchema.parse(req.body) });
  res.status(204).end();
});

const roleSchema = z.object({
  title: z.string().trim().min(1).max(80),
  detail: z.string().trim().min(1).max(200),
  hoursPerWeek: z.string().trim().min(1).max(20),
});

workspaceRouter.post("/roles", async (req, res) => {
  const { project } = await context(req, "lead");
  res.status(201).json(await prisma.openRole.create({ data: { ...roleSchema.parse(req.body), projectId: project.id } }));
});

workspaceRouter.delete("/roles/:id", async (req, res) => {
  const { project } = await context(req, "lead");
  await prisma.openRole.deleteMany({ where: { id: String(req.params.id), projectId: project.id } });
  res.status(204).end();
});

// ---------- milestone proof ----------

const proofSchema = z.object({
  kind: z.enum(["Link to live product", "Screenshot", "Signup export", "Invoice or receipt", "Other"]),
  url: z.union([z.literal(""), z.string().trim().max(500).regex(/^https?:\/\/\S+$/i, "Use a link starting with https://")]).default(""),
  note: z.string().trim().min(1).max(500),
});

/** The lead sends proof that the sprint milestone is hit; an admin confirms it. */
workspaceRouter.post("/proofs", async (req, res) => {
  const { project, member } = await context(req, "lead");
  const body = proofSchema.parse(req.body);
  if (project.stage !== "sprint") throw new HttpError(409, "Send proof while the startup is in a sprint");
  const waiting = await prisma.milestoneProof.findFirst({ where: { projectId: project.id, status: "waiting" } });
  if (waiting) throw new HttpError(409, "Proof is already waiting for an admin");
  const proof = await prisma.milestoneProof.create({
    data: { ...body, projectId: project.id, sprintNumber: project.sprintNumber, milestone: project.milestoneTitle, sentById: member.id },
  });
  await logActivity(prisma, {
    kind: "milestone",
    text: `${project.name} sent proof for "${project.milestoneTitle}".`,
    href: `/projects/${project.slug}`,
    linkLabel: "Open",
    actorId: member.id,
  });
  await notify(await adminIds(prisma), {
    kind: "milestone",
    title: `${project.name} sent proof for its milestone`,
    body: `"${project.milestoneTitle}" · ${body.kind}`,
    href: "/admin/proofs",
    actorId: member.id,
  });
  res.status(201).json(proof);
});
