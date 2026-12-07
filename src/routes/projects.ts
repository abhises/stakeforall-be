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

const eur = (c: number) => `€${(c / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
import {
  activeMembership,
  activeMonthsOf,
  activeProjectsOf,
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

const joinSchema = z.object({ weeklyHours: z.number().int().min(RULES.minWeeklyHoursPerProject).max(40).default(5) });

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
    const teamSize = await tx.projectMembership.count({ where: { projectId: project.id, leftAt: null } });
    if (teamSize >= RULES.maxTeamSize) throw conflict(`Teams are capped at ${RULES.maxTeamSize} people`);
    const { maxActiveProjectsPerMember: max, minWeeklyHoursPerProject: min } = RULES;
    if ((await activeProjectsOf(tx, member.id)).length >= max) {
      throw conflict(`You're on ${max} startups already, the maximum (${max} × ${min} h a week)`);
    }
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
    body: `Your team now has another ${weeklyHours ?? RULES.minWeeklyHoursPerProject} h a week.`,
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

const taskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  ownerId: z.string().min(1).nullable().default(null),
  estimateHours: z.number().positive().max(500).nullable().default(null),
});

projectsRouter.post("/:slug/tasks", async (req, res) => {
  const body = taskSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  await requireTeamOrAdmin(prisma, project, member);
  await requireOnTeam(prisma, project.id, body.ownerId);
  const count = await prisma.task.count({ where: { projectId: project.id } });
  await prisma.task.create({
    data: {
      projectId: project.id,
      title: body.title,
      ownerId: body.ownerId,
      reporterId: member.id,
      estimateHours: body.estimateHours,
      position: count,
    },
  });
  if (body.ownerId && body.ownerId !== member.id) {
    await notify(body.ownerId, {
      kind: "task",
      title: `${member.name} gave you a task on ${project.name}`,
      body: body.title,
      href: `/projects/${project.slug}`,
      actorId: member.id,
    });
  }
  res.status(201).json(await projectDetail(prisma, project, member.id));
});

const taskUpdateSchema = z
  .object({
    status: z.enum(["todo", "done", "missed"]).optional(),
    ownerId: z.string().min(1).nullable().optional(),
    estimateHours: z.number().positive().max(500).nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "Nothing to change");

projectsRouter.patch("/:slug/tasks/:taskId", async (req, res) => {
  const body = taskUpdateSchema.parse(req.body);
  const member = me(req);
  const project = await getProject(prisma, req.params.slug);
  const task = await prisma.task.findFirst({ where: { id: req.params.taskId, projectId: project.id } });
  if (!task) throw notFound("Task");
  await requireTeamOrAdmin(prisma, project, member);
  await requireOnTeam(prisma, project.id, body.ownerId);
  await prisma.task.update({ where: { id: task.id }, data: body });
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
  hours: z.number().positive().max(24),
  date: z.iso.date(),
  note: z.string().trim().min(1).max(300),
  /** Optional: points are 1 per hour, so the skill is only a label. */
  skill: z.string().max(60).default(""),
});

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
  const skills = await prisma.memberSkill.findMany({ where: { memberId: member.id }, orderBy: { skill: "asc" } });
  const skill = body.skill ? skills.find((sk) => sk.skill === body.skill) : skills[0];
  if (body.skill && !skill) throw badRequest(`${body.skill} isn't one of your skills`);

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
      note: body.note,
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
      body: `${body.note} · waiting for your approval`,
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
