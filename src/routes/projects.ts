import { Router } from "express";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { me } from "../auth.js";
import { ProjectStage, RULES, STAGE_TRANSITIONS } from "../config/rules.js";
import { prisma, type Db } from "../db.js";
import { calculatePoints, memberPayout, round2 } from "../domain/points.js";
import { Prisma, type Member, type Project } from "../generated/prisma/client.js";
import { HttpError, badRequest, conflict, notFound } from "../middleware/errors.js";
import { can, requirePermission, type Permission } from "../services/permissions.js";
import { adminIds, leadIds, notify, teamIds } from "../services/notifications.js";
import { hoursReviewSchema, reviewHours } from "../services/hoursReview.js";
import { b, hoursText, projectLog } from "../services/projectLog.js";

const eur = (c: number) => `€${(c / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
import {
  activeMembership,
  avatarUrlOf,
  activeMonthsOf,
  checkDayTotal,
  MAX_HOURS_PER_DAY,
  getProject,
  lifetimePoints,
  logActivity,
  projectDetail,
  projectPoints,
  totalOf,
} from "../services/queries.js";

export const projectsRouter = Router();

/** Team-size and project-count limits are check-then-insert, so they run serializable. */
export async function serializable<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2034") {
      throw conflict("Someone else changed this at the same time. Please try again.");
    }
    throw e;
  }
}

/** Lead-only actions, as set in Roles & permissions (admins can always). */
async function requireLead(db: Db, project: Project, member: Member, permission: Permission) {
  if (member.role === "admin") return;
  const pm = await activeMembership(db, project.id, member.id);
  if (!pm?.isLead) throw new HttpError(403, "Only the project lead can do this");
  await requirePermission(db, member, permission, project);
}

async function requireTeam(db: Db, project: Project, member: Member) {
  const pm = await activeMembership(db, project.id, member.id);
  if (!pm) throw new HttpError(403, "Only team members can do this");
  return pm;
}

/** All startups, for the "Show all projects" list. */
/** All startups, newest first, one page at a time. */
projectsRouter.get("/", async (req, res) => {
  const pg = pageParams(req.query);
  const [projects, total] = await Promise.all([
    prisma.project.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: { memberships: { where: { leftAt: null }, select: { memberId: true } } },
      ...skipTake(pg),
    }),
    prisma.project.count(),
  ]);
  const viewerId = me(req).id;
  res.json(
    page(
    projects.map(({ memberships, ...p }) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      tagline: p.tagline,
      stage: p.stage,
      teamSize: memberships.length,
      onTeam: memberships.some((m) => m.memberId === viewerId),
    })),
    total,
    pg,
    ),
  );
});

projectsRouter.get("/:slug", async (req, res) => {
  const project = await getProject(prisma, req.params.slug);
  res.json(await projectDetail(prisma, project, me(req).id));
});

// ---------- Discord channel ----------

/** Discord usernames: 2–32 of a–z, 0–9, "_" and "." (older ones may have capitals or a #1234 tag). */
const discordUsername = z
  .string()
  .trim()
  .min(2, "Enter your Discord username")
  .max(37)
  .regex(/^[\w.]{2,32}(#\d{4})?$/, "That doesn't look like a Discord username (letters, numbers, _ and .)");

/**
 * "Request Access" to the startup's Discord channel: saves the member's Discord username on their profile and
 * notifies admins and the startup's lead, who add them in Discord. Asking again doesn't notify anyone twice.
 */
projectsRouter.post("/:slug/channel-request", async (req, res) => {
  const { discordUsername: username } = z.object({ discordUsername: discordUsername }).parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const key = { projectId_memberId: { projectId: project.id, memberId: member.id } };
  const earlier = await prisma.channelRequest.findUnique({ where: key });
  await prisma.$transaction([
    prisma.member.update({ where: { id: member.id }, data: { discordUsername: username } }),
    prisma.channelRequest.upsert({
      where: key,
      create: { projectId: project.id, memberId: member.id, discordUsername: username },
      update: { discordUsername: username },
    }),
  ]);
  if (!earlier || earlier.discordUsername !== username) {
    await notify([...(await adminIds(prisma)), ...(await leadIds(prisma, project.id))], {
      kind: "startup",
      title: `${member.name} asks to join ${project.chatChannel} on Discord`,
      body: `Discord username: ${username}. Add them to the ${project.name} channel.`,
      href: `/members/${member.id}`,
      actorId: member.id,
    });
  }
  res.status(204).end();
});

// ---------- team ----------

const joinSchema = z.object({ weeklyHours: z.number().int().min(1).max(168).default(5) });

projectsRouter.post("/:slug/join", async (req, res) => {
  const { weeklyHours } = joinSchema.parse(req.body ?? {});
  const member = me(req);
  const project = await serializable(async (tx) => {
    const project = await getProject(tx, req.params.slug);
    if (project.stage === "stopped" || project.stage === "vote") {
      throw conflict(`${project.name} isn't taking new people while it's ${project.stage === "vote" ? "up for a vote" : "stopped"}`);
    }
    await requirePermission(tx, member, "join_leave");
    if (await activeMembership(tx, project.id, member.id)) throw conflict("You're already on this team");
    await tx.projectMembership.create({ data: { projectId: project.id, memberId: member.id, weeklyHours } });
    await projectLog(tx, { projectId: project.id, actorId: member.id, area: "team", text: `joined the team (${weeklyHours} h a week)` });
    await logActivity(tx, {
      kind: "member",
      text: `${member.name} joined ${project.name}.`,
      href: `/projects/${project.slug}`,
      linkLabel: "Open",
      actorId: member.id,
    });
    return project;
  });
  await notify(await leadIds(prisma, project.id), {
    kind: "startup",
    title: `${member.name} joined ${project.name}`,
    body: `Your team now has another ${weeklyHours} h a week.`,
    href: `/projects/${project.slug}`,
    actorId: member.id,
  });
  res.json(await projectDetail(prisma, project, member.id));
});

/** Leave a startup; every point earned stays yours. */
projectsRouter.post("/:slug/leave", async (req, res) => {
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const pm = await requireTeam(prisma, project, member);
  await requirePermission(prisma, member, "join_leave");
  await prisma.projectMembership.update({ where: { id: pm.id }, data: { leftAt: new Date(), isLead: false } });
  await projectLog(prisma, { projectId: project.id, actorId: member.id, area: "team", text: "left the team" });
  res.json(await projectDetail(prisma, project, member.id));
});

// ---------- stage and votes ----------

const stageSchema = z.object({
  stage: z.enum(ProjectStage),
  /** Required when restarting a sprint: the next milestone. */
  milestoneTitle: z.string().trim().min(1).max(200).optional(),
});

projectsRouter.post("/:slug/stage", async (req, res) => {
  const body = stageSchema.parse(req.body);
  const member = me(req);
  const updated = await serializable(async (tx) => {
    const project = await getProject(tx, req.params.slug);
    await requireLead(tx, project, member, "set_milestones");
    if (!STAGE_TRANSITIONS[project.stage].includes(body.stage)) {
      throw conflict(`Can't move from "${project.stage}" to "${body.stage}"`);
    }
    const data: Prisma.ProjectUpdateInput = { stage: body.stage };

    if (project.stage === "vote") {
      const [votes, lifetime] = await Promise.all([
        tx.continuationVote.findMany({ where: { projectId: project.id } }),
        lifetimePoints(tx),
      ]);
      const w = (yes: boolean) => votes.filter((v) => v.continue === yes).reduce((a, v) => a + (lifetime.get(v.memberId) ?? 0), 0);
      if (body.stage === "sprint" && w(true) <= w(false)) throw conflict("The members' vote hasn't chosen to continue");
      if (body.stage === "stopped" && w(false) <= w(true)) throw conflict("The members' vote hasn't chosen to stop");
    }
    if (body.stage === "sprint") {
      if (!body.milestoneTitle) throw badRequest("Set the next sprint's milestone");
      await tx.continuationVote.deleteMany({ where: { projectId: project.id } });
      await tx.task.deleteMany({ where: { projectId: project.id } });
      Object.assign(data, {
        sprintNumber: project.sprintNumber + 1,
        milestoneTitle: body.milestoneTitle,
        milestoneDeadline: new Date(Date.now() + RULES.sprintWeeks * 7 * 864e5),
        voteClosesAt: null,
      });
    }
    if (body.stage === "vote") data.voteClosesAt = new Date(Date.now() + 7 * 864e5);

    const text = {
      continuing: `${project.name} hit "${project.milestoneTitle}" and earned the shared budget.`,
      vote: `${project.name} missed its "${project.milestoneTitle}" milestone. Members vote on what happens next.`,
      sprint: `${project.name} starts sprint ${project.sprintNumber + 1}: ${body.milestoneTitle ?? ""}.`,
      company: `${project.name} became its own company under the umbrella.`,
      stopped: `${project.name} stopped. Everyone keeps the points they earned.`,
    }[body.stage];
    await logActivity(tx, {
      kind: body.stage === "vote" ? "vote" : body.stage === "company" ? "startup" : "milestone",
      text,
      href: `/projects/${project.slug}`,
      linkLabel: "Open",
      actorId: member.id,
    });
    const stageLine = {
      continuing: `marked the milestone ${b(project.milestoneTitle)} as hit`,
      vote: `marked the milestone ${b(project.milestoneTitle)} as missed and opened a vote`,
      sprint: `started sprint ${project.sprintNumber + 1}: ${b(body.milestoneTitle ?? "")}`,
      company: "spun the startup out as a company",
      stopped: "stopped the startup",
    }[body.stage];
    await projectLog(tx, { projectId: project.id, actorId: member.id, area: "project", text: stageLine });
    return { project: await tx.project.update({ where: { id: project.id }, data }), text };
  });
  await notify(await teamIds(prisma, updated.project.id), {
    kind: body.stage === "company" ? "startup" : "milestone",
    title: {
      continuing: `${updated.project.name} hit its milestone`,
      vote: `${updated.project.name} is up for a vote`,
      sprint: `${updated.project.name} started sprint ${updated.project.sprintNumber}`,
      company: `${updated.project.name} became a company`,
      stopped: `${updated.project.name} stopped`,
    }[body.stage],
    body: updated.text,
    href: `/projects/${updated.project.slug}`,
    actorId: member.id,
  });
  res.json(await projectDetail(prisma, updated.project, member.id));
});

const continuationSchema = z.object({ continue: z.boolean() });

/** Missed the milestone? All members vote, weighted by lifetime points. */
projectsRouter.post("/:slug/continuation-votes", async (req, res) => {
  const body = continuationSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  if (project.stage !== "vote") throw conflict("This startup isn't up for a vote");
  await requirePermission(prisma, member, "vote_milestones");
  await prisma.continuationVote.upsert({
    where: { projectId_memberId: { projectId: project.id, memberId: member.id } },
    create: { projectId: project.id, memberId: member.id, continue: body.continue },
    update: { continue: body.continue, createdAt: new Date() },
  });
  res.json(await projectDetail(prisma, project, member.id));
});

// ---------- tasks ----------
// Anyone on the team adds tasks, picks them up, moves them through Open → In progress → Done and archives them.

/** Team members (and admins) may work with the project's tasks. */
async function requireTeamOrAdmin(db: Db, project: Project, member: Member) {
  if (member.role === "admin") return;
  await requireTeam(db, project, member);
}

async function requireOnTeam(db: Db, projectId: string, memberId: string | null | undefined) {
  if (memberId && !(await activeMembership(db, projectId, memberId))) throw badRequest("That person isn't on the team");
}

const STATUS_LABEL = { todo: "Open", in_progress: "In progress", done: "Done", missed: "Dropped" } as const;
const PRIORITY_LABEL = { high: "High", medium: "Medium", low: "Low", trivial: "Trivial" } as const;

/** A line in the task's history, e.g. "changed the status to In progress" (shown after the person's name). */
const taskEvent = (db: Db, taskId: string, actorId: string, text: string) => db.taskEvent.create({ data: { taskId, actorId, text } });

const tagList = z.array(z.string().trim().min(1).max(60)).max(12);
const dueDate = z.iso.date().nullable();
const day = (d: string | null | undefined) => (d ? new Date(`${d}T00:00:00Z`) : d);

const taskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  comment: z.string().trim().max(5000).default(""),
  ownerId: z.string().min(1).nullable().default(null),
  /** Who reported it; defaults to whoever adds it. */
  reporterId: z.string().min(1).nullable().optional(),
  estimateHours: z.number().positive().max(500).nullable().default(null),
  status: z.enum(["todo", "in_progress"]).default("todo"),
  priority: z.enum(["high", "medium", "low", "trivial"]).default("medium"),
  skills: tagList.default([]),
  languages: tagList.default([]),
  dueDate: dueDate.default(null),
  inBacklog: z.boolean().default(false),
});

projectsRouter.post("/:slug/tasks", async (req, res) => {
  const body = taskSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireTeamOrAdmin(prisma, project, member);
  await requireOnTeam(prisma, project.id, body.ownerId);
  const reporterId = body.reporterId ?? member.id;
  if (reporterId !== member.id) await requireOnTeam(prisma, project.id, reporterId);
  const count = await prisma.task.count({ where: { projectId: project.id } });
  await prisma.$transaction(async (tx) => {
    const task = await tx.task.create({
      data: {
        projectId: project.id,
        title: body.title,
        comment: body.comment,
        ownerId: body.ownerId,
        reporterId,
        estimateHours: body.estimateHours,
        status: body.status,
        priority: body.priority,
        skills: body.skills,
        languages: body.languages,
        dueDate: day(body.dueDate),
        inBacklog: body.inBacklog,
        position: count,
      },
    });
    await taskEvent(tx, task.id, member.id, body.inBacklog ? "created the task in the backlog" : "created the task");
    await projectLog(tx, {
      projectId: project.id,
      actorId: member.id,
      area: body.inBacklog ? "backlog" : "tasks",
      text: body.inBacklog ? `added ${b(task.title)} to the backlog` : `created the task ${b(task.title)}`,
    });
  });
  if (body.ownerId && body.ownerId !== member.id) {
    await notify(body.ownerId, {
      kind: "task",
      title: `${member.name} gave you a task on ${project.name}`,
      body: body.title,
      href: `/projects/${project.slug}?tab=tasks`,
      actorId: member.id,
    });
  }
  res.status(201).json(await projectDetail(prisma, project, member.id));
});

/** One task with its history, comments and the hours logged on it, for the task panel. */
projectsRouter.get("/:slug/tasks/:taskId", async (req, res) => {
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({
    where: { id: req.params.taskId, projectId: project.id },
    include: {
      owner: { select: { id: true, name: true } },
      reporter: { select: { id: true, name: true } },
      doneBy: { select: { id: true, name: true } },
      events: { include: { actor: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
      comments: { include: { author: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
      timeLogs: {
        where: { status: { in: ["approved", "pending", "questioned"] } },
        include: { member: { select: { name: true } } },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      },
    },
  });
  if (!task) throw notFound("Task");
  const { events, comments, timeLogs, ...rest } = task;
  res.json({
    ...rest,
    loggedHours: round2(timeLogs.filter((l) => l.status !== "questioned").reduce((a, l) => a + l.hours, 0)),
    events: events.map((e) => ({ id: e.id, text: e.text, actor: e.actor, createdAt: e.createdAt })),
    comments: comments.map((c) => ({ id: c.id, body: c.body, author: c.author, createdAt: c.createdAt })),
    hours: timeLogs.map((l) => ({ id: l.id, memberName: l.member.name, date: l.date, hours: l.hours, note: l.note, status: l.status })),
  });
});

const taskUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    comment: z.string().trim().max(5000).optional(),
    status: z.enum(["todo", "in_progress", "done", "missed"]).optional(),
    ownerId: z.string().min(1).nullable().optional(),
    reporterId: z.string().min(1).nullable().optional(),
    estimateHours: z.number().positive().max(500).nullable().optional(),
    priority: z.enum(["high", "medium", "low", "trivial"]).optional(),
    skills: tagList.optional(),
    languages: tagList.optional(),
    dueDate: dueDate.optional(),
    inBacklog: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "Nothing to change");

type TaskUpdate = z.infer<typeof taskUpdateSchema>;
type TaskRow = Prisma.TaskGetPayload<{ include: { owner: { select: { name: true } } } }>;

/** The changes and history lines for one task. Shared by single edits and bulk actions. */
async function applyTaskUpdate(tx: Db, task: TaskRow, body: TaskUpdate, member: Member) {
  const { archived, dueDate: due, ...fields } = body;
  const data: Prisma.TaskUncheckedUpdateInput = { ...fields };
  if (due !== undefined) data.dueDate = day(due);
  /** [the task's history line, the project Log line] */
  const events: [string, string][] = [];
  const t = b(body.title ?? task.title);
  if (body.status && body.status !== task.status) {
    const finished = (st: string) => st === "done" || st === "missed";
    if (finished(body.status)) {
      data.doneAt = new Date();
      data.doneById = member.id;
      events.push(body.status === "done" ? ["marked it done", `marked ${t} as done`] : ["dropped it", `dropped ${t}`]);
    } else {
      if (finished(task.status)) {
        data.doneAt = null;
        data.doneById = null;
      }
      events.push([`changed the status to ${STATUS_LABEL[body.status]}`, `changed the status of ${t} to ${STATUS_LABEL[body.status]}`]);
    }
  }
  if (archived !== undefined && archived !== !!task.archivedAt) {
    data.archivedAt = archived ? new Date() : null;
    if (!archived) data.inBacklog = body.inBacklog ?? false;
    events.push(archived ? ["archived it", `archived ${t}`] : ["restored it from the Archive", `restored ${t} from the Archive`]);
  }
  if (body.inBacklog !== undefined && body.inBacklog !== task.inBacklog && archived === undefined) {
    events.push(body.inBacklog ? ["moved it to the backlog", `moved ${t} to the backlog`] : ["moved it to the tasks", `moved ${t} to the tasks`]);
  }
  if (body.ownerId !== undefined && body.ownerId !== task.ownerId) {
    if (body.ownerId === member.id) events.push(["picked it up", `picked up ${t}`]);
    else if (body.ownerId) {
      const who = (await tx.member.findUnique({ where: { id: body.ownerId }, select: { name: true } }))?.name ?? "someone";
      events.push([`gave it to ${who}`, `gave ${t} to ${who}`]);
    } else events.push([`unassigned ${task.owner?.name ?? "it"}`, task.owner ? `unassigned ${task.owner.name} from ${t}` : `unassigned ${t}`]);
  }
  if (body.priority && body.priority !== task.priority) {
    events.push([`set the priority to ${PRIORITY_LABEL[body.priority]}`, `changed the priority of ${t} from ${PRIORITY_LABEL[task.priority]} to ${PRIORITY_LABEL[body.priority]}`]);
  }
  const edited =
    (body.title !== undefined && body.title !== task.title) ||
    (body.comment !== undefined && body.comment !== task.comment) ||
    (body.estimateHours !== undefined && body.estimateHours !== task.estimateHours) ||
    (body.skills !== undefined && body.skills.join() !== task.skills.join()) ||
    (body.languages !== undefined && body.languages.join() !== task.languages.join()) ||
    (due !== undefined && (due ?? "") !== (task.dueDate?.toISOString().slice(0, 10) ?? ""));
  if (edited) events.push(["edited the task", `edited ${t}`]);
  await tx.task.update({ where: { id: task.id }, data });
  const inBacklog = data.inBacklog !== undefined ? !!data.inBacklog : task.inBacklog;
  for (const [history, line] of events) {
    await taskEvent(tx, task.id, member.id, history);
    await projectLog(tx, { projectId: task.projectId, actorId: member.id, area: inBacklog ? "backlog" : "tasks", text: line, itemOwnerId: task.ownerId });
  }
}

async function notifyNewOwner(project: Project, member: Member, ownerId: string | null | undefined, previous: string | null, title: string) {
  if (!ownerId || ownerId === previous || ownerId === member.id) return;
  await notify(ownerId, {
    kind: "task",
    title: `${member.name} gave you a task on ${project.name}`,
    body: title,
    href: `/projects/${project.slug}?tab=tasks`,
    actorId: member.id,
  });
}

/** Edit a task: its fields, status (Open → In progress → Done), the backlog and the Archive. */
projectsRouter.patch("/:slug/tasks/:taskId", async (req, res) => {
  const body = taskUpdateSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({ where: { id: req.params.taskId, projectId: project.id }, include: { owner: { select: { name: true } } } });
  if (!task) throw notFound("Task");
  await requireTeamOrAdmin(prisma, project, member);
  await requireOnTeam(prisma, project.id, body.ownerId);
  if (body.reporterId && body.reporterId !== task.reporterId && body.reporterId !== member.id) await requireOnTeam(prisma, project.id, body.reporterId);
  await prisma.$transaction((tx) => applyTaskUpdate(tx, task, body, member));
  await notifyNewOwner(project, member, body.ownerId, task.ownerId, body.title ?? task.title);
  res.json(await projectDetail(prisma, project, member.id));
});

const bulkTaskSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(200),
  action: z.enum(["todo", "in_progress", "done", "backlog", "tasks", "archive", "restore", "delete"]),
});

/** The bulk action bar: the same change for every ticked task. */
projectsRouter.post("/:slug/tasks/bulk", async (req, res) => {
  const { ids, action } = bulkTaskSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireTeamOrAdmin(prisma, project, member);
  const tasks = await prisma.task.findMany({ where: { id: { in: ids }, projectId: project.id }, include: { owner: { select: { name: true } } } });
  if (action === "delete") {
    const isLead = member.role === "admin" || !!(await activeMembership(prisma, project.id, member.id))?.isLead;
    if (!isLead && tasks.some((t) => t.reporterId !== member.id)) {
      await requireLead(prisma, project, member, "edit_all_tasks");
    }
    await prisma.$transaction(async (tx) => {
      await tx.task.deleteMany({ where: { id: { in: tasks.map((t) => t.id) } } });
      for (const t of tasks) {
        await projectLog(tx, { projectId: project.id, actorId: member.id, area: t.inBacklog ? "backlog" : "tasks", text: `deleted ${b(t.title)}`, itemOwnerId: t.ownerId });
      }
    });
  } else {
    const change: TaskUpdate = {
      todo: { status: "todo" as const },
      in_progress: { status: "in_progress" as const },
      done: { status: "done" as const },
      backlog: { inBacklog: true },
      tasks: { inBacklog: false },
      archive: { archived: true },
      restore: { archived: false },
    }[action];
    await prisma.$transaction(async (tx) => {
      for (const t of tasks) await applyTaskUpdate(tx, t, change, member);
    });
  }
  res.json(await projectDetail(prisma, project, member.id));
});

const commentSchema = z.object({ body: z.string().trim().min(1).max(3000) });

/** A comment in the task panel. The person doing the task (and whoever reported it) hears about it. */
projectsRouter.post("/:slug/tasks/:taskId/comments", async (req, res) => {
  const { body } = commentSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireTeamOrAdmin(prisma, project, member);
  const task = await prisma.task.findFirst({ where: { id: req.params.taskId, projectId: project.id }, select: { id: true, title: true, ownerId: true, reporterId: true, inBacklog: true } });
  if (!task) throw notFound("Task");
  await prisma.taskComment.create({ data: { taskId: task.id, authorId: member.id, body } });
  await projectLog(prisma, { projectId: project.id, actorId: member.id, area: task.inBacklog ? "backlog" : "tasks", text: `commented on ${b(task.title)}` });
  const to = [task.ownerId, task.reporterId].filter((id): id is string => !!id && id !== member.id);
  if (to.length) {
    await notify([...new Set(to)], {
      kind: "task",
      title: `${member.name} commented on "${task.title}"`,
      body: body.slice(0, 200),
      href: `/projects/${project.slug}?tab=tasks&task=${task.id}`,
      actorId: member.id,
    });
  }
  res.status(201).json({ ok: true });
});

/** The person who added a task, the lead or an admin can remove it. */
projectsRouter.delete("/:slug/tasks/:taskId", async (req, res) => {
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({ where: { id: req.params.taskId, projectId: project.id } });
  if (!task) throw notFound("Task");
  if (task.reporterId !== member.id) await requireLead(prisma, project, member, "edit_all_tasks");
  await prisma.task.delete({ where: { id: task.id } });
  await projectLog(prisma, { projectId: project.id, actorId: member.id, area: task.inBacklog ? "backlog" : "tasks", text: `deleted ${b(task.title)}`, itemOwnerId: task.ownerId });
  res.json(await projectDetail(prisma, project, member.id));
});

// ---------- time log ----------

const logSchema = z.object({
  hours: z.number().positive().max(MAX_HOURS_PER_DAY, `At most ${MAX_HOURS_PER_DAY} h a day`),
  date: z.iso.date(),
  note: z.string().trim().max(2000).default(""),
  /** Optional: the task the hours went into. */
  taskId: z.string().min(1).nullable().default(null),
  /** Optional: points are 1 per hour, so the skill is only a label. */
  skill: z.string().max(60).default(""),
}).refine((b) => b.note || b.taskId, { message: "Say what you did, or pick the task", path: ["note"] });

/**
 * One log the whole team can see. Hours earn points once a teammate approves them: anyone on the team
 * except the person who logged them (the lead's own hours too).
 */
projectsRouter.post("/:slug/timelogs", async (req, res) => {
  const body = logSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  if (project.stage === "stopped") throw conflict(`${project.name} has stopped`);
  await requireTeam(prisma, project, member);
  await requirePermission(prisma, member, "log_hours", project);
  if (body.date > new Date().toISOString().slice(0, 10)) throw badRequest("Hours can't be logged in the future");
  const task = body.taskId ? await prisma.task.findFirst({ where: { id: body.taskId, projectId: project.id }, select: { id: true, title: true } }) : null;
  if (body.taskId && !task) throw badRequest("That task isn't on this startup", "taskId");
  const skills = await prisma.memberSkill.findMany({ where: { memberId: member.id }, orderBy: { skill: "asc" } });
  const skill = body.skill ? skills.find((sk) => sk.skill === body.skill) : skills[0];
  if (body.skill && !skill) throw badRequest(`${body.skill} isn't one of your skills`);

  await checkDayTotal(prisma, member.id, new Date(`${body.date}T00:00:00Z`), body.hours);
  // Multipliers are snapshotted now, so later level or tenure changes never rewrite history.
  const calc = calculatePoints(body.hours, skill?.level ?? "starter", await activeMonthsOf(prisma, member));
  const log = await prisma.timeLog.create({
    data: {
      projectId: project.id,
      memberId: member.id,
      kind: "hours",
      skill: skill?.skill ?? "",
      date: new Date(`${body.date}T00:00:00Z`),
      hours: body.hours,
      // Hours logged only against a task describe themselves with its title (wallet, notifications…).
      note: body.note || task!.title,
      taskId: task?.id ?? null,
      skillMultiplier: calc.skillMultiplier,
      tenureMultiplier: calc.tenureMultiplier,
      points: calc.points,
      status: "pending",
    },
  });
  await projectLog(prisma, { projectId: project.id, actorId: member.id, area: "hours", text: `logged ${b(hoursText(body.hours))} on ${b(task?.title ?? body.note)}` });
  const teammates = (await teamIds(prisma, project.id)).filter((id) => id !== member.id);
  if (teammates.length) {
    await notify(teammates, {
      kind: "hours",
      title: `${member.name} logged ${body.hours} h on ${project.name}`,
      body: `${body.note || task?.title || ""} · a teammate needs to approve it`,
      href: `/projects/${project.slug}?tab=hours`,
      actorId: member.id,
    });
  }
  res.status(201).json(log);
});

/** Anyone on the team (or an admin) may approve or reject hours, except the person who logged them. */
async function decideLogs(project: Project, member: Member, ids: string[], approve: boolean) {
  await requireTeamOrAdmin(prisma, project, member);
  const logs = await prisma.timeLog.findMany({
    where: { id: { in: ids }, projectId: project.id },
    include: { member: { select: { name: true } }, task: { select: { title: true } } },
  });
  if (logs.length !== new Set(ids).size) throw notFound("Time log entry");
  if (logs.some((l) => l.memberId === member.id)) throw badRequest("A teammate has to approve your own hours");
  const decided = logs.find((l) => l.status !== "pending");
  if (decided) throw conflict(`Already ${decided.status}`);
  await prisma.timeLog.updateMany({
    where: { id: { in: logs.map((l) => l.id) }, status: "pending" },
    data: { status: approve ? "approved" : "rejected", approvedById: member.id },
  });
  for (const log of logs) {
    await projectLog(prisma, {
      projectId: project.id,
      actorId: member.id,
      area: "hours",
      text: `${approve ? "approved" : "rejected"} ${b(hoursText(log.hours))} from ${log.member.name} on ${b(log.task?.title ?? log.note)}`,
    });
    await notify(log.memberId, {
      kind: "hours",
      title: `${member.name} ${approve ? "approved" : "rejected"} your ${log.hours} h on ${project.name}`,
      body: approve ? `+${log.points} points · ${log.note}` : log.note,
      href: approve ? "/wallet" : `/projects/${project.slug}?tab=hours`,
      actorId: member.id,
    });
  }
}

const decisionSchema = z.object({ approve: z.boolean() });

projectsRouter.post("/:slug/timelogs/:logId/decision", async (req, res) => {
  const { approve } = decisionSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await decideLogs(project, member, [String(req.params.logId)], approve);
  res.json(await projectDetail(prisma, project, member.id));
});

const bulkDecisionSchema = z.object({ ids: z.array(z.string().min(1)).min(1).max(200), approve: z.boolean() });

/** Bulk approve or reject from the Hours tab. */
projectsRouter.post("/:slug/timelogs/decisions", async (req, res) => {
  const { ids, approve } = bulkDecisionSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await decideLogs(project, member, ids, approve);
  res.json(await projectDetail(prisma, project, member.id));
});

const archivedHoursSchema = z.object({
  q: z.string().trim().max(100).default(""),
  memberId: z.string().max(60).default(""),
  /** Only hours on or after this day. */
  from: z.iso.date().optional(),
});

/** Archive → Hours: approved hours, newest first, one page at a time. */
projectsRouter.get("/:slug/timelogs", async (req, res) => {
  const q = archivedHoursSchema.parse(req.query);
  const pg = pageParams(req.query);
  const project = await getProject(prisma, req.params.slug);
  const where: Prisma.TimeLogWhereInput = {
    projectId: project.id,
    kind: "hours",
    status: "approved",
    ...(q.memberId ? { memberId: q.memberId } : {}),
    ...(q.from ? { date: { gte: new Date(`${q.from}T00:00:00Z`) } } : {}),
    ...(q.q
      ? {
          OR: [
            { note: { contains: q.q, mode: "insensitive" } },
            { task: { title: { contains: q.q, mode: "insensitive" } } },
            { member: { name: { contains: q.q, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const [rows, total, sum] = await Promise.all([
    prisma.timeLog.findMany({
      where,
      include: { member: { select: { name: true } }, approvedBy: { select: { name: true } }, task: { select: { id: true, title: true } } },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.timeLog.count({ where }),
    prisma.timeLog.aggregate({ where, _sum: { hours: true } }),
  ]);
  res.json({
    ...page(
      rows.map((l) => ({
        id: l.id,
        memberId: l.memberId,
        memberName: l.member.name,
        date: l.date,
        hours: l.hours,
        note: l.note,
        task: l.task,
        approvedBy: l.approvedBy?.name ?? null,
      })),
      total,
      pg,
    ),
    totalHours: round2(sum._sum.hours ?? 0),
  });
});

const logQuery = z.object({
  q: z.string().trim().max(100).default(""),
  memberId: z.string().max(60).default(""),
  area: z.enum(["", "tasks", "backlog", "hours", "team", "experiments", "roadmap", "documents", "feedback", "project"]).default(""),
  /** Last 7, 30 or 90 days; 0 for all time. */
  days: z.coerce.number().int().refine((d) => [0, 7, 30, 90].includes(d)).default(7),
  /** "others": only changes someone made to another person's item. */
  changes: z.enum(["all", "others"]).default("all"),
});

/** The Log tab: everything that happened on the startup, newest first, 15 at a time. */
projectsRouter.get("/:slug/log", async (req, res) => {
  const q = logQuery.parse(req.query);
  const pg = pageParams(req.query);
  const project = await getProject(prisma, req.params.slug);
  const where: Prisma.ProjectLogWhereInput = {
    projectId: project.id,
    ...(q.memberId ? { actorId: q.memberId } : {}),
    ...(q.area ? { area: q.area } : {}),
    ...(q.days ? { createdAt: { gte: new Date(Date.now() - q.days * 86_400_000) } } : {}),
    ...(q.changes === "others" ? { itemOwnerId: { not: null } } : {}),
    ...(q.q
      ? { OR: [{ text: { contains: q.q, mode: "insensitive" } }, { actor: { name: { contains: q.q, mode: "insensitive" } } }] }
      : {}),
  };
  const [rows, total, everything] = await Promise.all([
    prisma.projectLog.findMany({
      where,
      include: { actor: { select: { id: true, name: true, avatarUpdatedAt: true } }, itemOwner: { select: { id: true, name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.projectLog.count({ where }),
    prisma.projectLog.count({ where: { projectId: project.id } }),
  ]);
  res.json({
    ...page(
      rows.map((r) => ({
        id: r.id,
        createdAt: r.createdAt,
        area: r.area,
        text: r.text,
        actor: r.actor && { id: r.actor.id, name: r.actor.name, avatarUrl: avatarUrlOf(r.actor.id, r.actor.avatarUpdatedAt) },
        itemOwner: r.itemOwner,
      })),
      total,
      pg,
    ),
    everything,
  });
});

/**
 * The lead (or an admin) reviews any hours on the startup, like the admin Hours page: approve, change,
 * question or reject. A lead can't review their own hours; an admin can.
 */
projectsRouter.post("/:slug/timelogs/:logId/review", async (req, res) => {
  const body = hoursReviewSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireLead(prisma, project, member, "approve_hours");
  if (member.role !== "admin") {
    const own = await prisma.timeLog.findFirst({ where: { id: req.params.logId, projectId: project.id }, select: { memberId: true } });
    if (own?.memberId === member.id) throw badRequest("You can't review your own hours");
  }
  await reviewHours(member, String(req.params.logId), body, project.id);
  const log = await prisma.timeLog.findFirst({
    where: { id: req.params.logId, projectId: project.id },
    include: { member: { select: { name: true } }, task: { select: { title: true } } },
  });
  if (log) {
    const verb = { approve: "approved", question: "questioned", reject: "rejected" }[body.action];
    await projectLog(prisma, { projectId: project.id, actorId: member.id, area: "hours", text: `${verb} ${b(hoursText(log.hours))} from ${log.member.name} on ${b(log.task?.title ?? log.note)}` });
  }
  res.json(await projectDetail(prisma, project, member.id));
});

// ---------- expenses ----------

const expenseSchema = z.object({
  title: z.string().trim().min(1).max(200),
  receiptName: z.string().trim().min(1).max(200),
  amount: z.number().positive().max(100_000),
  date: z.iso.date(),
});

/** Paid for something yourself? Claim it from the startup's shared budget. */
projectsRouter.post("/:slug/expenses", async (req, res) => {
  const body = expenseSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireTeam(prisma, project, member);
  const expense = await prisma.expense.create({
    data: {
      projectId: project.id,
      memberId: member.id,
      title: body.title,
      receiptName: body.receiptName,
      amountCents: Math.round(body.amount * 100),
      date: new Date(`${body.date}T00:00:00Z`),
    },
  });
  await notify(await leadIds(prisma, project.id), {
    kind: "expense",
    title: `${member.name} claimed ${eur(expense.amountCents)} on ${project.name}`,
    body: `${body.title} · waiting for your approval`,
    href: `/projects/${project.slug}`,
    actorId: member.id,
  });
  res.status(201).json(expense);
});

projectsRouter.get("/:slug/expenses", async (req, res) => {
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireLead(prisma, project, member, "approve_team_expenses");
  res.json(
    await prisma.expense.findMany({
      where: { projectId: project.id },
      include: { member: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    }),
  );
});

const expenseDecisionSchema = z.object({ status: z.enum(["approved", "paid", "rejected"]) });

/** The lead approves (taking it from the budget), then marks it paid. */
projectsRouter.post("/:slug/expenses/:expenseId/status", async (req, res) => {
  const { status } = expenseDecisionSchema.parse(req.body);
  const member = me(req);
  const result = await serializable(async (tx) => {
    const project = await getProject(tx, req.params.slug);
    if (!(await can(tx, member, "approve_all_expenses"))) await requireLead(tx, project, member, "approve_team_expenses");
    const expense = await tx.expense.findFirst({ where: { id: req.params.expenseId, projectId: project.id } });
    if (!expense) throw notFound("Expense");
    const allowed: Record<string, string[]> = { waiting: ["approved", "rejected"], approved: ["paid"] };
    if (!allowed[expense.status]?.includes(status)) throw conflict(`Can't go from ${expense.status} to ${status}`);
    if (expense.memberId === member.id && member.role !== "admin") throw badRequest("Someone else has to approve your claim");
    if (status === "approved") {
      if (project.budgetCents < expense.amountCents) throw conflict("Not enough left in the shared budget");
      await tx.project.update({ where: { id: project.id }, data: { budgetCents: { decrement: expense.amountCents } } });
    }
    const updated = await tx.expense.update({ where: { id: expense.id }, data: { status, decidedById: member.id } });
    return { updated, project };
  });
  await notify(result.updated.memberId, {
    kind: "expense",
    title: `Your ${eur(result.updated.amountCents)} claim on ${result.project.name} was ${status === "paid" ? "paid" : status}`,
    body: result.updated.title,
    href: "/wallet",
    actorId: member.id,
  });
  res.json(result.updated);
});

// ---------- money ----------

const payoutSchema = z.object({ profit: z.coerce.number().min(0).max(1e9).optional() });

/** What the viewer would get from this startup's monthly profit. Defaults to last month's actual profit. */
projectsRouter.get("/:slug/payout", async (req, res) => {
  const q = payoutSchema.parse(req.query);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const [team, lifetime] = await Promise.all([projectPoints(prisma, project.id), lifetimePoints(prisma)]);
  const teamTotal = totalOf(team);
  const lifeTotal = totalOf(lifetime);
  const profit = q.profit ?? project.lastMonthProfitCents / 100;
  const teamShare = teamTotal > 0 ? (team.get(member.id) ?? 0) / teamTotal : 0;
  const lifetimeShare = lifeTotal > 0 ? (lifetime.get(member.id) ?? 0) / lifeTotal : 0;
  const payout = memberPayout(profit, teamShare, lifetimeShare);
  res.json({
    project: { slug: project.slug, name: project.name },
    lastMonthProfit: project.lastMonthProfitCents / 100,
    teamShare,
    lifetimeShare,
    ...payout,
    perYear: round2(payout.total * 12),
  });
});
