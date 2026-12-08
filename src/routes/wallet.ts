import { Router } from "express";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { me } from "../auth.js";
import { OWNERSHIP } from "../config/rules.js";
import { prisma } from "../db.js";
import { nextTenureStep, round2, sharesOf, tenureMultiplier } from "../domain/points.js";
import type { Prisma } from "../generated/prisma/client.js";
import { activeMonthsOf, getProject, initials, lifetimePoints, projectPoints, totalOf } from "../services/queries.js";

/** The logged-in member's points, stakes, ledger and expense claims. */
export const walletRouter = Router();

walletRouter.get("/", async (req, res) => {
  const member = me(req);
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const sevenMonthsAgo = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() - 6, 1));

  const [lifetime, mine, thisMonth, monthly, projects, activeMonths, skillAvg] = await Promise.all([
    lifetimePoints(prisma),
    prisma.timeLog.aggregate({
      where: { memberId: member.id, status: "approved" },
      _sum: { points: true, hours: true },
    }),
    prisma.timeLog.aggregate({
      where: { memberId: member.id, status: "approved", date: { gte: monthStart } },
      _sum: { points: true },
    }),
    prisma.$queryRaw<{ month: Date; points: number }[]>`
      SELECT date_trunc('month', "date") AS month, SUM(points)::float AS points
      FROM time_logs
      WHERE "memberId" = ${member.id} AND status = 'approved' AND "date" >= ${sevenMonthsAgo}
      GROUP BY 1 ORDER BY 1`,
    prisma.project.findMany({ where: { stage: { not: "stopped" } }, orderBy: { createdAt: "asc" } }),
    activeMonthsOf(prisma, member),
    // Hours-weighted average skill multiplier across your approved ledger.
    prisma.$queryRaw<{ avg: number | null }[]>`
      SELECT SUM(hours * "skillMultiplier") / NULLIF(SUM(hours), 0) AS avg
      FROM time_logs WHERE "memberId" = ${member.id} AND status = 'approved'`,
  ]);

  const own = lifetime.get(member.id) ?? 0;
  const lifeTotal = totalOf(lifetime);
  const lifetimeShare = lifeTotal > 0 ? own / lifeTotal : 0;
  const hours = mine._sum.hours ?? 0;

  // Points per month for the last 7 months, zero-filled.
  const byMonth = new Map(monthly.map((m) => [m.month.toISOString().slice(0, 7), m.points]));
  const months = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(Date.UTC(sevenMonthsAgo.getUTCFullYear(), sevenMonthsAgo.getUTCMonth() + i, 1));
    const key = d.toISOString().slice(0, 7);
    return { month: key, points: round2(byMonth.get(key) ?? 0) };
  });

  // Your stake in each startup: team share of the 40% plus member pool share of the 30%.
  const stakes = await Promise.all(
    projects.map(async (p) => {
      const team = await projectPoints(prisma, p.id);
      const teamTotal = totalOf(team);
      const yours = team.get(member.id) ?? 0;
      const teamShare = teamTotal > 0 ? (yours / teamTotal) * OWNERSHIP.team : 0;
      const memberPool = lifetimeShare * OWNERSHIP.allMembers;
      return {
        slug: p.slug,
        name: p.name,
        stage: p.stage,
        yourPoints: round2(yours),
        teamShare,
        memberPool,
        youOwn: teamShare + memberPool,
      };
    }),
  );

  const step = nextTenureStep(activeMonths);
  res.json({
    lifetimePoints: round2(own),
    thisMonth: round2(thisMonth._sum.points ?? 0),
    platformShare: lifetimeShare,
    hours: round2(hours),
    avgSkill: round2(Number(skillAvg[0]?.avg ?? 1)),
    activeMonths,
    tenure: tenureMultiplier(activeMonths),
    nextTenure: step
      ? {
          multiplier: step.multiplier,
          on: new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + step.inMonths, 1)),
          afterMonths: activeMonths + step.inMonths,
        }
      : null,
    months,
    stakes: stakes.sort((a, b) => b.youOwn - a.youOwn),
    split: OWNERSHIP,
  });
});

/** Who owns a startup: the team's 40% by project points, then the member pool and growth. */
walletRouter.get("/cap-table/:slug", async (req, res) => {
  const project = await getProject(prisma, req.params.slug);
  const points = await projectPoints(prisma, project.id);
  const members = await prisma.member.findMany({ where: { id: { in: [...points.keys()] } }, select: { id: true, name: true } });
  const names = new Map(members.map((m) => [m.id, m.name]));
  res.json({
    project: { slug: project.slug, name: project.name, lastMonthProfit: project.lastMonthProfitCents / 100 },
    rows: sharesOf(points).map((r) => ({
      memberId: r.memberId,
      name: names.get(r.memberId) ?? "Former member",
      initials: initials(names.get(r.memberId) ?? "?"),
      points: r.points,
      ownership: r.share * OWNERSHIP.team,
      isYou: r.memberId === me(req).id,
    })),
    memberPool: OWNERSHIP.allMembers,
    growth: OWNERSHIP.growth,
  });
});

const ledgerSchema = z.object({
  q: z.string().trim().max(100).optional(),
  project: z.string().max(80).optional(),
  kind: z.enum(["hours", "help", "review", "prior_work"]).optional(),
  format: z.enum(["json", "csv"]).default("json"),
});

/** Every point you earned, and how. */
walletRouter.get("/ledger", async (req, res) => {
  const q = ledgerSchema.parse(req.query);
  const where: Prisma.TimeLogWhereInput = {
    memberId: me(req).id,
    ...(q.project ? { project: { slug: q.project } } : {}),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(q.q ? { note: { contains: q.q, mode: "insensitive" } } : {}),
  };
  const csv = q.format === "csv";
  const pg = pageParams(req.query);
  const rows = await prisma.timeLog.findMany({
    where,
    include: { project: { select: { slug: true, name: true } }, approvedBy: { select: { name: true } } },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    ...(csv ? { skip: 0, take: 5000 } : skipTake(pg)),
  });
  const ledger = rows.map((r) => ({
    id: r.id,
    date: r.date,
    project: r.project,
    note: r.note,
    kind: r.kind,
    skill: r.skill,
    hours: r.hours,
    skillMultiplier: r.skillMultiplier,
    tenureMultiplier: r.tenureMultiplier,
    points: r.points,
    status: r.status,
    adminNote: r.adminNote,
    approvedBy: r.status === "approved" ? (r.approvedBy?.name ?? "Auto") : null,
  }));

  if (q.format === "csv") {
    const esc = (v: unknown) => `"${String(v).replaceAll('"', '""')}"`;
    const header = "date,startup,what,type,skill,hours,skill_x,tenure_x,points,status,approved_by";
    const lines = ledger.map((l) =>
      [l.date.toISOString().slice(0, 10), l.project.name, l.note, l.kind, l.skill, l.hours, l.skillMultiplier, l.tenureMultiplier, l.points, l.status, l.approvedBy ?? ""]
        .map(esc)
        .join(","),
    );
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", 'attachment; filename="stakeforall-points.csv"');
    res.send([header, ...lines].join("\n"));
    return;
  }
  // Totals cover every matching entry, not just this page.
  const [total, sums] = await Promise.all([
    prisma.timeLog.count({ where }),
    prisma.timeLog.aggregate({ where: { ...where, status: "approved" }, _sum: { hours: true, points: true } }),
  ]);
  res.json({
    ...page(ledger, total, pg),
    totals: { hours: round2(sums._sum.hours ?? 0), points: round2(sums._sum.points ?? 0) },
  });
});

walletRouter.get("/expenses", async (req, res) => {
  const pg = pageParams(req.query);
  const where = { memberId: me(req).id };
  const [rows, total] = await Promise.all([
    prisma.expense.findMany({
      where,
      include: { project: { select: { slug: true, name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.expense.count({ where }),
  ]);
  res.json(page(rows.map((e) => ({ ...e, amount: e.amountCents / 100 })), total, pg));
});
