import { ACTIVE_MONTH_HOURS, MILESTONE_LABELS, skillFamily } from "../config/rules.js";
import { namesOf } from "./names.js";
import type { Db } from "../db.js";
import { round2, sharesOf, skillMultiplier, tenureMultiplier } from "../domain/points.js";
import type { ActivityKind, Member, MemberSkill, Project } from "../generated/prisma/client.js";
import { HttpError, notFound } from "../middleware/errors.js";

// ---------- lookups ----------

export async function getMember(db: Db, id: string): Promise<Member> {
  const member = await db.member.findUnique({ where: { id } });
  if (!member) throw notFound(`Member ${id}`);
  return member;
}

/** Projects are addressed by slug in URLs; ids also work. */
export async function getProject(db: Db, slugOrId: string): Promise<Project> {
  const project = await db.project.findFirst({ where: { OR: [{ slug: slugOrId }, { id: slugOrId }] } });
  if (!project) throw notFound(`Startup ${slugOrId}`);
  return project;
}

export function activeMembership(db: Db, projectId: string, memberId: string) {
  return db.projectMembership.findFirst({ where: { projectId, memberId, leftAt: null } });
}

/** Startups a member currently works on (active membership, not stopped). */
export function activeProjectsOf(db: Db, memberId: string) {
  return db.project.findMany({
    where: { stage: { not: "stopped" }, memberships: { some: { memberId, leftAt: null } } },
    select: { id: true, slug: true, name: true, stage: true },
    orderBy: { createdAt: "asc" },
  });
}

export function logActivity(
  db: Db,
  data: { kind: ActivityKind; text: string; href?: string; linkLabel?: string; actorId?: string },
) {
  return db.activity.create({ data });
}

// ---------- points (approved ledger rows only) ----------

type Sum = { memberId: string; _sum: { points: number | null } };
const toMap = (rows: Sum[]) => new Map(rows.map((r) => [r.memberId, r._sum.points ?? 0]));

export async function projectPoints(db: Db, projectId: string) {
  const rows = await db.timeLog.groupBy({ by: ["memberId"], where: { projectId, status: "approved" }, _sum: { points: true } });
  return toMap(rows);
}

/** Lifetime points across every startup. Sets the members' 30% share and voting weight. */
export async function lifetimePoints(db: Db) {
  const rows = await db.timeLog.groupBy({ by: ["memberId"], where: { status: "approved" }, _sum: { points: true } });
  return toMap(rows);
}

export const totalOf = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

/** Logged months with 5+ hours a week, per member. Only active months count toward tenure. */
export async function loggedActiveMonths(db: Db, memberId?: string): Promise<Map<string, number>> {
  const rows = await db.$queryRaw<{ memberId: string; months: number }[]>`
    SELECT "memberId", COUNT(*)::int AS months
    FROM (
      SELECT "memberId", date_trunc('month', "date") AS month
      FROM time_logs
      WHERE status = 'approved'
        AND (${memberId ?? null}::text IS NULL OR "memberId" = ${memberId ?? null}::text)
      GROUP BY 1, 2
      HAVING SUM(hours) >= ${ACTIVE_MONTH_HOURS}
    ) m
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.memberId, r.months]));
}

export async function activeMonthsOf(db: Db, member: Member) {
  const logged = await loggedActiveMonths(db, member.id);
  return member.baseActiveMonths + (logged.get(member.id) ?? 0);
}

// ---------- member views ----------

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

/** Where the API serves a member's picture; the version makes a changed picture a new URL. */
export const avatarUrlOf = (memberId: string, updatedAt: Date | null) =>
  updatedAt ? `/members/${memberId}/avatar?v=${updatedAt.getTime()}` : null;

type MemberWithSkills = Member & { skills: MemberSkill[] };

/** Directory cards, built in bulk so a list costs a fixed number of queries. */
export async function memberCards(db: Db, members: MemberWithSkills[]) {
  const ids = members.map((m) => m.id);
  const [lifetime, logged, memberships] = await Promise.all([
    lifetimePoints(db),
    loggedActiveMonths(db),
    db.projectMembership.findMany({
      where: { memberId: { in: ids }, leftAt: null, project: { stage: { not: "stopped" } } },
      select: { memberId: true, isLead: true, project: { select: { slug: true, name: true, stage: true } } },
    }),
  ]);
  const total = totalOf(lifetime);

  return members.map((m) => {
    const mine = memberships.filter((pm) => pm.memberId === m.id);
    const leads = mine.filter((pm) => pm.isLead).map((pm) => pm.project.name);
    const own = lifetime.get(m.id) ?? 0;
    const activeMonths = m.baseActiveMonths + (logged.get(m.id) ?? 0);
    const roleLabel =
      m.role === "admin" ? "Admin" : m.role === "observer" ? "Observer" : leads.length ? "Project lead" : "Member";
    return {
      id: m.id,
      name: m.name,
      ...namesOf(m),
      discordUsername: m.discordUsername ?? "",
      initials: initials(m.name),
      headline: m.headline,
      bio: m.bio,
      funTitle: m.funTitle,
      linkedinUrl: m.linkedinUrl,
      showOnAbout: m.showOnAbout,
      avatarUrl: avatarUrlOf(m.id, m.avatarUpdatedAt),
      role: m.role,
      roleLabel,
      leadOn: leads,
      languages: m.languages,
      languageLevels: (m.languageLevels ?? {}) as Record<string, string>,
      freeHours: m.freeHours,
      skills: m.skills
        .map((s) => ({ skill: s.skill, level: s.level, multiplier: skillMultiplier(s.level) }))
        .sort((a, b) => b.multiplier - a.multiplier),
      startups: mine.map((pm) => pm.project),
      startupCount: mine.length,
      activeMonths,
      tenureMultiplier: tenureMultiplier(activeMonths),
      lifetimePoints: round2(own),
      lifetimeShare: total > 0 ? own / total : 0,
      joinedAt: m.joinedAt,
      alumni: m.leftAt !== null,
    };
  });
}

/** The logged-in member, with what the shell needs (sidebar projects, admin badge). */
export async function sessionView(db: Db, member: Member) {
  const withSkills = await db.member.findUniqueOrThrow({ where: { id: member.id }, include: { skills: true } });
  const [card] = await memberCards(db, [withSkills]);
  const [projects, pendingApplications] = await Promise.all([
    db.project.findMany({
      where: { memberships: { some: { memberId: member.id, leftAt: null } }, stage: { not: "stopped" } },
      select: { id: true, slug: true, name: true, stage: true },
      orderBy: { createdAt: "asc" },
    }),
    member.role === "admin" ? db.application.count({ where: { status: "pending" } }) : Promise.resolve(0),
  ]);
  return { ...card!, email: member.email, myProjects: projects, pendingApplications };
}

// ---------- project views ----------

function healthOf(input: { stage: Project["stage"]; hoursRatio: number; taskRatio: number }) {
  const score = Math.round(
    40 * Math.min(1, input.hoursRatio) + 30 * input.taskRatio + (input.stage === "vote" ? 0 : 30),
  );
  const label = score >= 75 ? "On track" : score >= 50 ? "Watch closely" : "Needs attention";
  return { score, label };
}

/** A site-wide setting ("" when not set). */
export async function getSetting(db: Db, key: string) {
  return (await db.setting.findUnique({ where: { key } }))?.value ?? "";
}

/** 00:00 UTC on this week's Monday. */
function mondayUtc() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d;
}

export async function projectDetail(db: Db, project: Project, viewerId: string) {
  const twoWeeksAgo = new Date(Date.now() - 14 * 864e5);
  const [memberships, tasks, points, hours, recentHours, votes, lifetime, pending, workLog] = await Promise.all([
    db.projectMembership.findMany({
      where: { projectId: project.id, leftAt: null },
      include: { member: { select: { name: true, skills: true, avatarUpdatedAt: true } } },
      orderBy: { joinedAt: "asc" },
    }),
    db.task.findMany({
      where: { projectId: project.id },
      include: {
        owner: { select: { id: true, name: true } },
        reporter: { select: { id: true, name: true } },
        doneBy: { select: { id: true, name: true } },
      },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    }),
    projectPoints(db, project.id),
    db.timeLog.aggregate({ where: { projectId: project.id, status: "approved" }, _sum: { hours: true } }),
    db.timeLog.groupBy({
      by: ["memberId"],
      where: { projectId: project.id, status: "approved", date: { gte: twoWeeksAgo } },
      _sum: { hours: true },
    }),
    db.continuationVote.findMany({ where: { projectId: project.id } }),
    lifetimePoints(db),
    db.timeLog.findMany({
      where: { projectId: project.id, status: "pending" },
      include: { member: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    db.timeLog.findMany({
      where: { projectId: project.id, kind: "hours", status: { in: ["approved", "pending", "questioned"] } },
      include: { member: { select: { name: true } }, task: { select: { id: true, title: true } } },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      take: 100,
    }),
  ]);
  const [taskHours, weekHours] = await Promise.all([
    db.timeLog.groupBy({
      by: ["taskId"],
      where: { projectId: project.id, taskId: { not: null }, status: { in: ["approved", "pending"] } },
      _sum: { hours: true },
    }),
    // This week = since Monday (UTC).
    db.timeLog.groupBy({
      by: ["status"],
      where: { projectId: project.id, kind: "hours", status: { in: ["approved", "pending"] }, date: { gte: mondayUtc() } },
      _sum: { hours: true },
    }),
  ]);
  const discordInvite = await getSetting(db, "discordInvite");
  const loggedOn = new Map(taskHours.map((r) => [r.taskId, r._sum.hours ?? 0]));
  const weekSum = (st: string) => weekHours.find((r) => r.status === st)?._sum.hours ?? 0;

  const shares = new Map(sharesOf(points).map((r) => [r.memberId, r]));
  const recentBy = new Map(recentHours.map((r) => [r.memberId, r._sum.hours ?? 0]));
  const weeklyCommitment = memberships.reduce((a, pm) => a + pm.weeklyHours, 0);
  const recentTotal = [...recentBy.values()].reduce((a, b) => a + b, 0);
  const doneTasks = tasks.filter((t) => t.status === "done").length;
  const viewer = memberships.find((pm) => pm.memberId === viewerId);
  const viewerIsAdmin = (await db.member.findUnique({ where: { id: viewerId }, select: { role: true } }))?.role === "admin";
  const channelRequest = await db.channelRequest.findUnique({ where: { projectId_memberId: { projectId: project.id, memberId: viewerId } }, select: { createdAt: true } });
  const weight = (id: string) => lifetime.get(id) ?? 0;

  const team = memberships.map((pm) => {
    const main = [...pm.member.skills].sort((a, b) => skillMultiplier(b.level) - skillMultiplier(a.level))[0];
    return {
      memberId: pm.memberId,
      name: pm.member.name,
      initials: initials(pm.member.name),
      avatarUrl: avatarUrlOf(pm.memberId, pm.member.avatarUpdatedAt),
      skill: main?.skill ?? "",
      isLead: pm.isLead,
      weeklyHours: pm.weeklyHours,
      hoursLast14Days: round2(recentBy.get(pm.memberId) ?? 0),
      points: shares.get(pm.memberId)?.points ?? 0,
      share: shares.get(pm.memberId)?.share ?? 0,
    };
  });

  return {
    ...project,
    milestoneLabel: MILESTONE_LABELS[project.milestoneType],
    health: healthOf({
      stage: project.stage,
      hoursRatio: weeklyCommitment > 0 ? recentTotal / (weeklyCommitment * 2) : 0,
      taskRatio: tasks.length ? doneTasks / tasks.length : 0,
    }),
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      owner: t.owner,
      reporter: t.reporter,
      estimateHours: t.estimateHours,
      comment: t.comment,
      priority: t.priority,
      skills: t.skills,
      languages: t.languages,
      dueDate: t.dueDate,
      inBacklog: t.inBacklog,
      archivedAt: t.archivedAt,
      createdAt: t.createdAt,
      doneAt: t.doneAt,
      doneBy: t.doneBy ?? t.owner,
      loggedHours: round2(loggedOn.get(t.id) ?? 0),
    })),
    /** What people did: the latest hours on this project, visible to everyone. */
    workLog: workLog.map((l) => ({
      id: l.id,
      memberId: l.memberId,
      memberName: l.member.name,
      date: l.date,
      hours: l.hours,
      note: l.note,
      task: l.task,
      pending: l.status === "pending",
      status: l.status,
      adminNote: l.adminNote,
    })),
    /** Invite to the community Discord server; startup channels inside it are private. */
    discordInvite,
    hoursThisWeek: { total: round2(weekSum("approved") + weekSum("pending")), pending: round2(weekSum("pending")) },
    tasksDone: doneTasks,
    tasksLocked: project.stage === "vote",
    hoursWorked: round2(hours._sum.hours ?? 0),
    totalPoints: round2(totalOf(points)),
    team,
    teamWeeklyHours: weeklyCommitment,
    skillFamilies: new Set(team.map((t) => skillFamily(t.skill))).size,
    viewer: { onTeam: !!viewer, isLead: !!viewer?.isLead, channelRequested: !!channelRequest },
    /** Hours waiting for a teammate: anyone on the team (or an admin) approves them, except whoever logged them. */
    pendingLogs: viewer || viewerIsAdmin
      ? pending.map((l) => ({
          id: l.id,
          memberId: l.memberId,
          memberName: l.member.name,
          date: l.date,
          hours: l.hours,
          note: l.note,
          skill: l.skill,
          points: l.points,
        }))
      : [],
    continuationVote: {
      votes: votes.length,
      myVote: votes.find((v) => v.memberId === viewerId)?.continue ?? null,
      continueWeight: round2(votes.filter((v) => v.continue).reduce((a, v) => a + weight(v.memberId), 0)),
      stopWeight: round2(votes.filter((v) => !v.continue).reduce((a, v) => a + weight(v.memberId), 0)),
      totalWeight: round2(totalOf(lifetime)),
    },
  };
}

/** At most 10 hours a day: what a member has logged on one date, on every startup (rejected hours don't count). */
export const MAX_HOURS_PER_DAY = 10;

export async function checkDayTotal(db: Db, memberId: string, date: Date, adding: number, ignoreLogId?: string) {
  const { _sum } = await db.timeLog.aggregate({
    where: { memberId, date, status: { not: "rejected" }, ...(ignoreLogId ? { id: { not: ignoreLogId } } : {}) },
    _sum: { hours: true },
  });
  const already = _sum.hours ?? 0;
  if (already + adding > MAX_HOURS_PER_DAY) {
    const left = Math.max(0, MAX_HOURS_PER_DAY - already);
    throw new HttpError(
      400,
      `That would make ${already + adding} h on ${date.toISOString().slice(0, 10)}. You can log at most ${MAX_HOURS_PER_DAY} h a day${already ? ` and ${already} h are already logged` : ""}, so at most ${left} h more.`,
      "hours",
    );
  }
}
