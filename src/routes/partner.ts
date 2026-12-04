import { Router } from "express";
import { z } from "zod";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import { round2 } from "../domain/points.js";
import { HttpError } from "../middleware/errors.js";
import { OWNERSHIP, skillFamily } from "../config/rules.js";

/**
 * Impact report for partner programmes (cities, employment programmes, funders).
 * Observers and admins only. Numbers are aggregated; individual members are never shown.
 */
export const partnerRouter = Router();

partnerRouter.use((req, _res, next) => {
  const m = me(req);
  if (m.role !== "observer" && m.role !== "admin") throw new HttpError(403, "The partner portal is for partner observers");
  next();
});

const rangeSchema = z.object({ range: z.enum(["month", "3months", "all"]).default("3months") });

partnerRouter.get("/report", async (req, res) => {
  const { range } = rangeSchema.parse(req.query);
  const now = new Date();
  const from =
    range === "month"
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
      : range === "3months"
        ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1))
        : new Date(0);
  const chartFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1));
  const threeMonthsAgo = new Date(now.getTime() - 91 * 864e5);

  const firstLog = await prisma.timeLog.aggregate({ _min: { date: true } });
  const [members, hours, projects, monthly, skills, perProject, joinedEarlier, activeEarlier] = await Promise.all([
    prisma.member.findMany({ where: { leftAt: null, role: { not: "observer" } }, select: { id: true, unemployedAtJoin: true, foundWorkAt: true } }),
    prisma.timeLog.aggregate({ where: { status: "approved", date: { gte: from } }, _sum: { hours: true } }),
    prisma.project.findMany({ where: { stage: { not: "stopped" } }, orderBy: { createdAt: "asc" }, include: { _count: { select: { memberships: { where: { leftAt: null } } } } } }),
    prisma.$queryRaw<{ month: Date; hours: number }[]>`
      SELECT date_trunc('month', "date") AS month, SUM(hours)::float AS hours
      FROM time_logs WHERE status = 'approved' AND "date" >= ${chartFrom} GROUP BY 1 ORDER BY 1`,
    prisma.memberSkill.findMany({ where: { member: { leftAt: null, role: { not: "observer" } } } }),
    prisma.timeLog.groupBy({ by: ["projectId"], where: { status: "approved" }, _sum: { hours: true } }),
    prisma.member.findMany({ where: { joinedAt: { lte: threeMonthsAgo }, role: { not: "observer" } }, select: { id: true, leftAt: true } }),
    prisma.timeLog.findMany({ where: { status: "approved", date: { gte: new Date(now.getTime() - 30 * 864e5) } }, distinct: ["memberId"], select: { memberId: true } }),
  ]);

  const totalHours = hours._sum.hours ?? 0;
  const start = range === "all" ? (firstLog._min.date ?? now) : from;
  const weeks = Math.max(1, (now.getTime() - start.getTime()) / (7 * 864e5));
  const byMonth = new Map(monthly.map((m) => [m.month.toISOString().slice(0, 7), m.hours]));

  // Skills mix: people per skill family (each person counted once per family).
  const families = new Map<string, Set<string>>();
  for (const s of skills) {
    const f = skillFamily(s.skill);
    if (!families.has(f)) families.set(f, new Set());
    families.get(f)!.add(s.memberId);
  }
  const company = projects.filter((p) => p.stage === "company");
  const profit = company.reduce((a, p) => a + p.lastMonthProfitCents / 100, 0);
  const activeIds = new Set(activeEarlier.map((a) => a.memberId));
  const retention = joinedEarlier.length ? joinedEarlier.filter((m) => !m.leftAt && activeIds.has(m.id)).length / joinedEarlier.length : 0;
  const hoursBy = new Map(perProject.map((p) => [p.projectId, p._sum.hours ?? 0]));

  res.json({
    range,
    stats: {
      activeMembers: members.length,
      unemployedAtJoin: members.filter((m) => m.unemployedAtJoin).length,
      hoursWorked: round2(totalHours),
      startups: projects.length,
      companies: company.length,
      foundWork: members.filter((m) => m.foundWorkAt && m.foundWorkAt >= from).length,
      avgHoursPerMemberWeek: members.length ? round2(totalHours / members.length / weeks) : 0,
    },
    hoursPerMonth: Array.from({ length: 7 }, (_, i) => {
      const key = new Date(Date.UTC(chartFrom.getUTCFullYear(), chartFrom.getUTCMonth() + i, 1)).toISOString().slice(0, 7);
      return { month: key, hours: round2(byMonth.get(key) ?? 0) };
    }),
    outcomes: {
      foundWork: members.filter((m) => m.foundWorkAt).length,
      companies: company.map((p) => p.name),
      monthlyProfit: profit,
      split: OWNERSHIP,
      retention,
    },
    skillsMix: [...families.entries()]
      .map(([family, ids]) => ({ family: family.charAt(0).toUpperCase() + family.slice(1), people: ids.size }))
      .sort((a, b) => b.people - a.people),
    startups: projects.map((p) => ({
      slug: p.slug,
      name: p.name,
      stage: p.stage,
      team: p._count.memberships,
      hours: round2(hoursBy.get(p.id) ?? 0),
      isPublic: p.isPublic,
    })),
    monthlyReport: me(req).monthlyReport,
    email: me(req).email,
  });
});

partnerRouter.patch("/settings", async (req, res) => {
  const { monthlyReport } = z.object({ monthlyReport: z.boolean() }).parse(req.body);
  await prisma.member.update({ where: { id: me(req).id }, data: { monthlyReport } });
  res.status(204).end();
});
