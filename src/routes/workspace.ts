import { Router, type Request } from "express";
import { z } from "zod";
import { adminIds, notify } from "../services/notifications.js";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import { HttpError, notFound } from "../middleware/errors.js";
import { can } from "../services/permissions.js";
import { activeMembership, getProject, logActivity } from "../services/queries.js";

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

workspaceRouter.get("/", async (req, res) => {
  const { project, onTeam, isLead } = await context(req, "view");
  const [roadmap, experiments, feedback, openRoles, proofs] = await Promise.all([
    prisma.roadmapItem.findMany({ where: { projectId: project.id }, include: { owner: ownerSelect }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] }),
    prisma.experiment.findMany({ where: { projectId: project.id }, include: { owner: ownerSelect }, orderBy: { createdAt: "desc" } }),
    prisma.feedback.findMany({ where: { projectId: project.id, status: { not: "archived" } }, orderBy: { createdAt: "desc" } }),
    prisma.openRole.findMany({ where: { projectId: project.id } }),
    prisma.milestoneProof.findMany({ where: { projectId: project.id }, orderBy: { createdAt: "desc" }, include: { sentBy: { select: { name: true } } } }),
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
  });
});

// ---------- roadmap ----------

const roadmapSchema = z.object({
  title: z.string().trim().min(1).max(200),
  column: z.enum(["now", "next", "later"]).default("next"),
  ownerId: z.string().nullable().default(null),
  isPublic: z.boolean().default(false),
});

workspaceRouter.post("/roadmap", async (req, res) => {
  const { project } = await context(req, "team");
  const body = roadmapSchema.parse(req.body);
  const position = await prisma.roadmapItem.count({ where: { projectId: project.id, column: body.column } });
  res.status(201).json(await prisma.roadmapItem.create({ data: { ...body, projectId: project.id, position } }));
});

const roadmapPatch = z.object({
  column: z.enum(["now", "next", "later"]).optional(),
  isPublic: z.boolean().optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

workspaceRouter.patch("/roadmap/:id", async (req, res) => {
  const { project } = await context(req, "team");
  const body = roadmapPatch.parse(req.body);
  const item = await prisma.roadmapItem.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!item) throw notFound("Roadmap item");
  res.json(await prisma.roadmapItem.update({ where: { id: item.id }, data: body }));
});

workspaceRouter.delete("/roadmap/:id", async (req, res) => {
  const { project } = await context(req, "team");
  await prisma.roadmapItem.deleteMany({ where: { id: String(req.params.id), projectId: project.id } });
  res.status(204).end();
});

// ---------- experiments ----------

const experimentSchema = z.object({
  title: z.string().trim().min(1).max(120),
  belief: z.string().trim().min(1).max(300),
  test: z.string().trim().min(1).max(300),
  success: z.string().trim().min(1).max(200),
});

workspaceRouter.post("/experiments", async (req, res) => {
  const { project, member } = await context(req, "team");
  const body = experimentSchema.parse(req.body);
  res.status(201).json(await prisma.experiment.create({ data: { ...body, projectId: project.id, ownerId: member.id } }));
});

const experimentResult = z.object({ status: z.enum(["worked", "failed"]), learned: z.string().trim().min(1).max(500) });

workspaceRouter.post("/experiments/:id/result", async (req, res) => {
  const { project } = await context(req, "team");
  const body = experimentResult.parse(req.body);
  const exp = await prisma.experiment.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!exp) throw notFound("Experiment");
  res.json(await prisma.experiment.update({ where: { id: exp.id }, data: { ...body, endedAt: new Date() } }));
});

// ---------- customer feedback ----------

const feedbackSchema = z.object({
  quote: z.string().trim().min(1).max(500),
  source: z.string().trim().min(1).max(60).default("Customer"),
  channel: z.string().trim().min(1).max(60).default("Email"),
  tag: z.string().trim().max(40).default(""),
});

workspaceRouter.post("/feedback", async (req, res) => {
  const { project } = await context(req, "team");
  res.status(201).json(await prisma.feedback.create({ data: { ...feedbackSchema.parse(req.body), projectId: project.id } }));
});

const feedbackAction = z.object({ action: z.enum(["make_task", "archive"]) });

/** "Make it a task" adds a milestone task (unowned) and marks the feedback as handled. */
workspaceRouter.post("/feedback/:id", async (req, res) => {
  const { project } = await context(req, "team");
  const { action } = feedbackAction.parse(req.body);
  const fb = await prisma.feedback.findFirst({ where: { id: String(req.params.id), projectId: project.id } });
  if (!fb) throw notFound("Feedback");
  if (action === "archive") {
    await prisma.feedback.update({ where: { id: fb.id }, data: { status: "archived" } });
  } else {
    if (project.stage === "vote") throw new HttpError(409, "Tasks are locked while members vote");
    const position = await prisma.task.count({ where: { projectId: project.id } });
    await prisma.$transaction([
      prisma.task.create({ data: { projectId: project.id, title: `Feedback: ${fb.quote.replace(/^"|"$/g, "").slice(0, 180)}`, position } }),
      prisma.feedback.update({ where: { id: fb.id }, data: { status: "task_created" } }),
    ]);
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
