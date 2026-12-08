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

const eur = (c: number) => `€${(c / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
import {
  activeMembership,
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
// Kept deliberately simple: anyone on the team adds tasks, picks them up and closes them.

/** Team members (and admins) may work with the project's tasks. */
async function requireTeamOrAdmin(db: Db, project: Project, member: Member) {
  if (member.role === "admin") return;
  await requireTeam(db, project, member);
}

async function requireOnTeam(db: Db, projectId: string, memberId: string | null | undefined) {
  if (memberId && !(await activeMembership(db, projectId, memberId))) throw badRequest("That person isn't on the team");
}

const STATUS_LABEL = { todo: "Open", in_progress: "In progress", done: "Done", missed: "Dropped" } as const;
const isArchived = (st: string) => st === "done" || st === "missed";

/** A line in the task's history, e.g. "changed the status to In progress" (shown after the person's name). */
const taskEvent = (db: Db, taskId: string, actorId: string, text: string) => db.taskEvent.create({ data: { taskId, actorId, text } });

const taskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  comment: z.string().trim().max(5000).default(""),
  ownerId: z.string().min(1).nullable().default(null),
  /** Who reported it; defaults to whoever adds it. */
  reporterId: z.string().min(1).nullable().optional(),
  estimateHours: z.number().positive().max(500).nullable().default(null),
  status: z.enum(["todo", "in_progress"]).default("todo"),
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
        position: count,
      },
    });
    await taskEvent(tx, task.id, member.id, "created the task");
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

/** One task with its history and the hours logged on it, for the task window. */
projectsRouter.get("/:slug/tasks/:taskId", async (req, res) => {
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({
    where: { id: req.params.taskId, projectId: project.id },
    include: {
      owner: { select: { id: true, name: true } },
      reporter: { select: { id: true, name: true } },
      doneBy: { select: { id: true, name: true } },
      events: { include: { actor: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
    },
  });
  if (!task) throw notFound("Task");
  const logged = await prisma.timeLog.aggregate({ where: { taskId: task.id, status: { in: ["approved", "pending"] } }, _sum: { hours: true } });
  const { events, ...rest } = task;
  res.json({
    ...rest,
    loggedHours: logged._sum.hours ?? 0,
    events: events.map((e) => ({ id: e.id, text: e.text, actor: e.actor, createdAt: e.createdAt })),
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
  })
  .refine((b) => Object.keys(b).length > 0, "Nothing to change");

/** Edit a task. Done or dropped tasks go to the Archive; setting them back to Open restores them. */
projectsRouter.patch("/:slug/tasks/:taskId", async (req, res) => {
  const body = taskUpdateSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({ where: { id: req.params.taskId, projectId: project.id }, include: { owner: { select: { name: true } } } });
  if (!task) throw notFound("Task");
  await requireTeamOrAdmin(prisma, project, member);
  await requireOnTeam(prisma, project.id, body.ownerId);
  if (body.reporterId && body.reporterId !== task.reporterId && body.reporterId !== member.id) await requireOnTeam(prisma, project.id, body.reporterId);

  const events: string[] = [];
  const data: Prisma.TaskUncheckedUpdateInput = { ...body };
  if (body.status && body.status !== task.status) {
    const was = isArchived(task.status);
    const now = isArchived(body.status);
    if (now && !was) {
      data.doneAt = new Date();
      data.doneById = member.id;
      events.push(body.status === "done" ? "marked it done and archived it" : "dropped it and archived it");
    } else if (!now && was) {
      data.doneAt = null;
      data.doneById = null;
      events.push(`restored it to the tasks (${STATUS_LABEL[body.status]})`);
    } else {
      events.push(`changed the status to ${STATUS_LABEL[body.status]}`);
    }
  }
  if (body.ownerId !== undefined && body.ownerId !== task.ownerId) {
    if (body.ownerId === member.id) events.push("picked it up");
    else if (body.ownerId) {
      const who = await prisma.member.findUnique({ where: { id: body.ownerId }, select: { name: true } });
      events.push(`gave it to ${who?.name ?? "someone"}`);
    } else events.push(`unassigned ${task.owner?.name ?? "it"}`);
  }
  if ((body.title !== undefined && body.title !== task.title) || (body.comment !== undefined && body.comment !== task.comment) || (body.estimateHours !== undefined && body.estimateHours !== task.estimateHours)) {
    events.push("edited the task");
  }
  await prisma.$transaction(async (tx) => {
    await tx.task.update({ where: { id: task.id }, data });
    for (const text of events) await taskEvent(tx, task.id, member.id, text);
  });
  if (body.ownerId && body.ownerId !== task.ownerId && body.ownerId !== member.id) {
    await notify(body.ownerId, {
      kind: "task",
      title: `${member.name} gave you a task on ${project.name}`,
      body: body.title ?? task.title,
      href: `/projects/${project.slug}?tab=tasks`,
      actorId: member.id,
    });
  }
  res.json(await projectDetail(prisma, project, member.id));
});

/** The person who added a task, the lead or an admin can remove it. */
projectsRouter.delete("/:slug/tasks/:taskId", async (req, res) => {
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({ where: { id: req.params.taskId, projectId: project.id } });
  if (!task) throw notFound("Task");
  if (task.reporterId !== member.id) await requireLead(prisma, project, member, "edit_all_tasks");
  await prisma.task.delete({ where: { id: task.id } });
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
 * One log the whole team can see. The lead approves hours before they earn points;
 * a lead's own hours are approved automatically.
 */
projectsRouter.post("/:slug/timelogs", async (req, res) => {
  const body = logSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  if (project.stage === "stopped") throw conflict(`${project.name} has stopped`);
  const pm = await requireTeam(prisma, project, member);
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
      status: pm.isLead ? "approved" : "pending",
    },
  });
  if (!pm.isLead) {
    await notify(await leadIds(prisma, project.id), {
      kind: "hours",
      title: `${member.name} logged ${body.hours} h on ${project.name}`,
      body: `${body.note || task?.title || ""} · waiting for your approval`,
      href: `/projects/${project.slug}`,
      actorId: member.id,
    });
  }
  res.status(201).json(log);
});

const decisionSchema = z.object({ approve: z.boolean() });

projectsRouter.post("/:slug/timelogs/:logId/decision", async (req, res) => {
  const { approve } = decisionSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireLead(prisma, project, member, "approve_hours");
  const log = await prisma.timeLog.findFirst({ where: { id: req.params.logId, projectId: project.id } });
  if (!log) throw notFound("Time log entry");
  if (log.status !== "pending") throw conflict(`Already ${log.status}`);
  if (log.memberId === member.id) throw badRequest("You can't approve your own hours");
  await prisma.timeLog.update({
    where: { id: log.id },
    data: { status: approve ? "approved" : "rejected", approvedById: member.id },
  });
  await notify(log.memberId, {
    kind: "hours",
    title: `${member.name} ${approve ? "approved" : "rejected"} your ${log.hours} h on ${project.name}`,
    body: approve ? `+${log.points} points · ${log.note}` : log.note,
    href: approve ? "/wallet" : `/projects/${project.slug}`,
    actorId: member.id,
  });
  res.json(await projectDetail(prisma, project, member.id));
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
    const log = await prisma.timeLog.findFirst({ where: { id: req.params.logId, projectId: project.id }, select: { memberId: true } });
    if (log?.memberId === member.id) throw badRequest("You can't review your own hours");
  }
  await reviewHours(member, String(req.params.logId), body, project.id);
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
