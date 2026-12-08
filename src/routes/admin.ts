import { createHash } from "node:crypto";
import { splitName } from "../services/names.js";
import { Router } from "express";
import { disconnectMember } from "../realtime.js";
import { notify, teamIds } from "../services/notifications.js";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { me, requireAdmin } from "../auth.js";
import { MilestoneType, RULES } from "../config/rules.js";
import { prisma } from "../db.js";
import { badRequest, conflict, notFound } from "../middleware/errors.js";
import { PERMISSIONS, ROLES, permissionMatrix, requirePermission } from "../services/permissions.js";
import { checkDayTotal, getProject, getSetting, logActivity, memberCards, projectDetail } from "../services/queries.js";
import { round2 } from "../domain/points.js";
import { serializable } from "./projects.js";
import { removeAvatar } from "../services/imageStore.js";
import { sendMail } from "../services/mailer.js";
import { createPasswordLink } from "../services/passwordTokens.js";
import { Prisma } from "../generated/prisma/client.js";

/** The admin area. Each action checks its permission (admins have all of them). */
export const adminRouter = Router();

/** Shared budget a startup gets when an admin confirms its first milestone. */
export const MILESTONE_BUDGET_CENTS = 150000;

// ---------- settings ----------

/** discord.gg/abc or discord.com/invite/abc (https added if missing); empty clears it. */
const discordInviteSchema = z.object({
  discordInvite: z
    .string()
    .trim()
    .transform((v) => (v && !/^https?:\/\//i.test(v) ? `https://${v}` : v))
    .refine((v) => v === "" || /^https:\/\/(discord\.gg|(www\.)?discord\.com\/invite)\/[\w-]{2,40}\/?$/i.test(v), {
      message: "Paste an invite link like https://discord.gg/AbC123",
    }),
});

adminRouter.get("/settings", requireAdmin, async (_req, res) => {
  res.json({ discordInvite: await getSetting(prisma, "discordInvite") });
});

adminRouter.put("/settings", requireAdmin, async (req, res) => {
  const { discordInvite } = discordInviteSchema.parse(req.body);
  await prisma.setting.upsert({ where: { key: "discordInvite" }, create: { key: "discordInvite", value: discordInvite }, update: { value: discordInvite } });
  res.json({ discordInvite });
});

// ---------- overview ----------

adminRouter.get("/overview", requireAdmin, async (_req, res) => {
  const [members, suspended, applications, projects, proofs, expenses, leads, pitchesForming] = await Promise.all([
    prisma.member.count({ where: { leftAt: null } }),
    prisma.member.count({ where: { suspended: true } }),
    prisma.application.count({ where: { status: "pending" } }),
    prisma.project.findMany({ where: { stage: { not: "stopped" } }, orderBy: { createdAt: "asc" } }),
    prisma.milestoneProof.findMany({ where: { status: "waiting" }, include: { project: true }, orderBy: { createdAt: "desc" } }),
    prisma.expense.count({ where: { status: "waiting" } }),
    prisma.projectMembership.findMany({ where: { isLead: true, leftAt: null }, distinct: ["memberId"], select: { memberId: true } }),
    prisma.pitch.findMany({ where: { status: "open" }, include: { _count: { select: { interests: true } } } }),
  ]);
  const votes = projects.filter((p) => p.stage === "vote");

  const attention: { tone: "alert" | "info" | "muted"; text: string; href: string; action: string }[] = [];
  if (applications) attention.push({ tone: "alert", text: `${applications} new application${applications === 1 ? " is" : "s are"} waiting for review.`, href: "/admin/applications", action: "Review" });
  for (const p of votes) {
    attention.push({
      tone: "alert",
      text: `${p.name} missed its milestone.${p.voteClosesAt ? ` The vote closes ${p.voteClosesAt.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}.` : ""}`,
      href: "/admin/startups",
      action: "Manage",
    });
  }
  for (const pitch of pitchesForming.filter((x) => x._count.interests >= 3)) {
    const full = pitch._count.interests >= RULES.pitchInterestTarget;
    attention.push({
      tone: "muted",
      text: full
        ? `${pitch.title} has ${pitch._count.interests} interested people and can become a startup.`
        : `${pitch.title} is still forming a team (${pitch._count.interests}/${RULES.pitchInterestTarget}).`,
      href: `/pitches/${pitch.id}`,
      action: "View",
    });
  }
  const seatRequests = await prisma.toolSeat.count({ where: { status: "requested" } });
  if (seatRequests) attention.push({ tone: "info", text: `${seatRequests} tool seat request${seatRequests === 1 ? "" : "s"} waiting.`, href: "/admin/startups#tools", action: "Open" });
  for (const proof of proofs) {
    attention.push({ tone: "info", text: `${proof.project.name} sent proof for "${proof.milestone}".`, href: "/admin/proofs", action: "Check" });
  }
  if (expenses) attention.push({ tone: "info", text: `${expenses} expense claim${expenses === 1 ? " is" : "s are"} waiting.`, href: "/admin/expenses", action: "Open" });

  res.json({
    stats: {
      members,
      suspended,
      applications,
      startups: projects.length,
      inSprint: projects.filter((p) => p.stage === "sprint").length,
      openVotes: votes.length,
      leads: leads.length,
      proofs: proofs.length,
      expenses,
    },
    attention,
  });
});

/** Badge counts for the admin sidebar. */
adminRouter.get("/counts", requireAdmin, async (_req, res) => {
  const [applications, proofs, expenses, hours] = await Promise.all([
    prisma.application.count({ where: { status: "pending" } }),
    prisma.milestoneProof.count({ where: { status: "waiting" } }),
    prisma.expense.count({ where: { status: "waiting" } }),
    flaggedHours(0, 0).then((r) => r.total),
  ]);
  res.json({ applications, proofs, expenses, hours });
});

// ---------- members ----------

adminRouter.get("/members", async (req, res) => {
  await requirePermission(prisma, me(req), "manage_members");
  const q = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const pg = pageParams(req.query);
  const where = {
    leftAt: null,
    deletedAt: null,
    ...(q.q
      ? { OR: [{ name: { contains: q.q, mode: "insensitive" as const } }, { skills: { some: { skill: { contains: q.q, mode: "insensitive" as const } } } }] }
      : {}),
  };
  const [members, total] = await Promise.all([
    prisma.member.findMany({ where, include: { skills: true }, orderBy: [{ joinedAt: "desc" }, { id: "desc" }], ...skipTake(pg) }),
    prisma.member.count({ where }),
  ]);
  const cards = await memberCards(prisma, members);
  const suspended = new Map(members.map((m) => [m.id, m.suspended]));
  res.json(page(cards.map((c) => ({ ...c, suspended: suspended.get(c.id) ?? false })), total, pg));
});

const memberPatch = z.object({
  role: z.enum(["admin", "member", "observer"]).optional(),
  suspended: z.boolean().optional(),
});

adminRouter.patch("/members/:id", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "manage_members");
  const body = memberPatch.parse(req.body);
  if (req.params.id === viewer.id) throw badRequest("You can't change your own role or suspend yourself");
  const target = await prisma.member.findUnique({ where: { id: req.params.id } });
  if (!target) throw notFound("Member");
  if (body.role === "admin" && viewer.role !== "admin") throw badRequest("Only admins can make someone an admin");
  if (target.role === "admin" && viewer.role !== "admin") throw badRequest("Only admins can change another admin");
  await prisma.$transaction(async (tx) => {
    await tx.member.update({ where: { id: target.id }, data: body });
    // Suspending logs them out everywhere.
    if (body.suspended) await tx.session.deleteMany({ where: { memberId: target.id } });
  });
  if (body.suspended) disconnectMember(target.id);
  if (body.role && body.role !== target.role) {
    const label = { admin: "admin", member: "member", observer: "observer" }[body.role];
    await notify(target.id, {
      kind: "account",
      title: `${viewer.name} made you ${body.role === "admin" ? "an" : "a"} ${label}`,
      body: body.role === "admin" ? "You can now open the admin area from the sidebar." : null,
      href: body.role === "admin" ? "/admin" : body.role === "observer" ? "/partner" : "/members",
      actorId: viewer.id,
    });
  }
  res.status(204).end();
});

/** Emails a member a fresh link to set their password (lost password, never got the welcome email). */
adminRouter.post("/members/:id/password-link", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "manage_members");
  const target = await prisma.member.findUnique({ where: { id: req.params.id } });
  if (!target || target.deletedAt) throw notFound("Member");
  // If the email can't be sent the link comes back in the response, so it would hand over the account.
  if (target.role === "admin" && viewer.role !== "admin") throw badRequest("Only admins can send an admin a password link");
  res.json(await mailPasswordLink(target, "reset"));
});

/**
 * Deletes a member. Someone with no history is removed completely. Someone who logged hours,
 * voted or pitched keeps an anonymous row ("Deleted member") so the startups' numbers still add up;
 * their name, email, profile, picture and logins are wiped, and the email can apply again.
 */
adminRouter.delete("/members/:id", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "manage_members");
  if (req.params.id === viewer.id) throw badRequest("You can't delete yourself");
  const target = await prisma.member.findUnique({ where: { id: req.params.id } });
  if (!target || target.deletedAt) throw notFound("Member");
  if (target.role === "admin" && viewer.role !== "admin") throw badRequest("Only admins can delete another admin");

  await removeAvatar(target.id).catch(() => undefined);
  let mode: "removed" | "anonymised" = "removed";
  try {
    await prisma.member.delete({ where: { id: target.id } });
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2003" || e.code === "P2014"))) throw e;
    mode = "anonymised";
    const now = new Date();
    await prisma.$transaction([
      prisma.session.deleteMany({ where: { memberId: target.id } }),
      prisma.passwordToken.deleteMany({ where: { memberId: target.id } }),
      prisma.memberSkill.deleteMany({ where: { memberId: target.id } }),
      prisma.member.update({
        where: { id: target.id },
        data: {
          name: "Deleted member",
          firstName: "Deleted",
          lastName: "member",
          email: `deleted-${target.id}@deleted.invalid`,
          passwordHash: "!deleted",
          role: "member",
          headline: "",
          bio: "",
          funTitle: "",
          linkedinUrl: "",
          showOnAbout: false,
          avatarUpdatedAt: null,
          languages: [],
          languageLevels: {},
          freeHours: 0,
          monthlyReport: false,
          leftAt: target.leftAt ?? now,
          deletedAt: now,
        },
      }),
    ]);
  }
  disconnectMember(target.id);
  res.json({ mode });
});

// ---------- applications ----------

adminRouter.get("/applications", async (req, res) => {
  await requirePermission(prisma, me(req), "approve_applications");
  const { status } = z.object({ status: z.enum(["pending", "handled", "all"]).default("all") }).parse(req.query);
  const pg = pageParams(req.query);
  const where = status === "pending" ? { status: "pending" as const } : status === "handled" ? { status: { not: "pending" as const } } : {};
  const [rows, total] = await Promise.all([
    prisma.application.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...skipTake(pg) }),
    prisma.application.count({ where }),
  ]);
  res.json(page(rows, total, pg));
});

async function pendingApplication(id: string) {
  const app = await prisma.application.findUnique({ where: { id } });
  if (!app) throw notFound("Application");
  if (app.status !== "pending") throw conflict(`Application was already ${app.status}`);
  return app;
}

/** Emails the member a one-time link to set their password. Returns the link only if the email failed. */
async function mailPasswordLink(member: { id: string; name: string; email: string }, kind: "welcome" | "reset") {
  const link = await createPasswordLink(prisma, member.id, kind);
  const first = member.name.split(" ")[0];
  const sent = await sendMail(
    member.email,
    kind === "welcome" ? "Welcome to Stakeforall: set your password" : "Set a new Stakeforall password",
    kind === "welcome"
      ? {
          heading: `Welcome to Stakeforall, ${first}!`,
          paragraphs: [
            "Your application was approved. You're now a member.",
            "Click the button to set your password. Then log in with this email address to see the startups, add your skills and log your hours.",
            `The link works once and expires in ${link.validHours / 24} days.`,
          ],
          button: { label: "Set my password", url: link.url },
        }
      : {
          heading: "Set a new password",
          paragraphs: [`Hi ${first}, an admin sent you a link to set a new Stakeforall password.`, `The link works once and expires in ${link.validHours} hours.`],
          button: { label: "Choose a new password", url: link.url },
        },
  );
  return { emailSent: sent, setupUrl: sent ? null : link.url };
}

/**
 * Approving creates the member and emails them a link to set their own password.
 * If the email can't be sent, the link is returned once so the admin can pass it on.
 */
adminRouter.post("/applications/:id/approve", async (req, res) => {
  await requirePermission(prisma, me(req), "approve_applications");
  const app = await pendingApplication(req.params.id);
  if (await prisma.member.findUnique({ where: { email: app.email } })) {
    throw conflict("A member with this email already exists");
  }
  const member = await prisma.$transaction(async (tx) => {
    const created = await tx.member.create({
      data: {
        name: app.name,
        ...splitName(app.name),
        email: app.email,
        // No password until they use the welcome link ("!" never matches a real hash).
        passwordHash: "!unset",
        freeHours: app.hoursPerWeek.startsWith("10") ? 10 : app.hoursPerWeek.startsWith("20") || app.hoursPerWeek === "Full-time" ? 20 : 5,
        skills: { create: app.skills.map((skill) => ({ skill })) },
      },
    });
    await tx.application.update({ where: { id: app.id }, data: { status: "approved" } });
    await logActivity(tx, {
      kind: "member",
      text: `${app.name} joined Stakeforall.`,
      href: "/members",
      linkLabel: "Profile",
      actorId: me(req).id,
    });
    return created;
  });
  res.json({ memberId: member.id, email: member.email, ...(await mailPasswordLink(member, "welcome")) });
});

adminRouter.post("/applications/:id/decline", async (req, res) => {
  await requirePermission(prisma, me(req), "approve_applications");
  const app = await pendingApplication(req.params.id);
  res.json(await prisma.application.update({ where: { id: app.id }, data: { status: "declined" } }));
});

// ---------- milestone proofs ----------

adminRouter.get("/proofs", async (req, res) => {
  await requirePermission(prisma, me(req), "confirm_milestones");
  const pg = pageParams(req.query);
  const [proofs, total] = await Promise.all([
    prisma.milestoneProof.findMany({
      include: { project: { select: { slug: true, name: true } }, sentBy: { select: { name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.milestoneProof.count(),
  ]);
  res.json(page(proofs, total, pg));
});

const proofDecision = z.object({ decision: z.enum(["confirm", "send_back"]), note: z.string().trim().max(500).default("") });

/**
 * Confirming a proof for the current sprint's milestone moves the startup on to "continuing"
 * and unlocks the shared budget the first time.
 */
adminRouter.post("/proofs/:id/decision", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "confirm_milestones");
  const { decision, note } = proofDecision.parse(req.body);
  const handled = await prisma.$transaction(async (tx) => {
    const proof = await tx.milestoneProof.findUnique({ where: { id: req.params.id }, include: { project: true } });
    if (!proof) throw notFound("Milestone proof");
    if (proof.status !== "waiting") throw conflict("This proof was already handled");
    if (decision === "send_back") {
      await tx.milestoneProof.update({ where: { id: proof.id }, data: { status: "sent_back", adminNote: note, decidedAt: new Date() } });
      return { proof, firstMilestone: false };
    }
    await tx.milestoneProof.update({ where: { id: proof.id }, data: { status: "confirmed", adminNote: note, decidedAt: new Date() } });
    const p = proof.project;
    const firstMilestone = (await tx.milestoneProof.count({ where: { projectId: p.id, status: "confirmed" } })) === 1;
    const current = p.stage === "sprint" && proof.sprintNumber === p.sprintNumber;
    await tx.project.update({
      where: { id: p.id },
      data: {
        ...(current ? { stage: "continuing" as const } : {}),
        ...(firstMilestone && p.budgetCents === 0 ? { budgetCents: MILESTONE_BUDGET_CENTS } : {}),
      },
    });
    await logActivity(tx, {
      kind: "milestone",
      text: `${p.name} hit "${proof.milestone}"${firstMilestone ? " and earned the shared budget" : ""}.`,
      href: `/projects/${p.slug}`,
      linkLabel: "Open",
      actorId: proof.sentById,
    });
    return { proof, firstMilestone };
  });
  const { proof, firstMilestone } = handled;
  await notify(decision === "confirm" ? await teamIds(prisma, proof.projectId) : proof.sentById, {
    kind: "milestone",
    title:
      decision === "confirm"
        ? `${proof.project.name} hit "${proof.milestone}"${firstMilestone ? " and earned the shared budget" : ""}`
        : `${viewer.name} sent back the milestone proof for ${proof.project.name}`,
    body: note || (decision === "confirm" ? "An admin confirmed the proof." : "Check the note and send it again."),
    href: `/projects/${proof.project.slug}`,
    actorId: viewer.id,
  });
  res.json({ ok: true });
});

// ---------- expenses ----------

adminRouter.get("/expenses", async (req, res) => {
  await requirePermission(prisma, me(req), "approve_all_expenses");
  const pg = pageParams(req.query);
  const [rows, total] = await Promise.all([
    prisma.expense.findMany({
      include: { project: { select: { slug: true, name: true, budgetCents: true } }, member: { select: { id: true, name: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.expense.count(),
  ]);
  res.json(page(rows.map((e) => ({ ...e, amount: e.amountCents / 100 })), total, pg));
});

// ---------- hours ----------

/** A day with more than this many hours logged (all startups together) is listed for an admin to look at. */
const FLAG_DAY_HOURS = 12;

/**
 * Entries on suspicious days that no admin has looked at yet: the member logged more than
 * FLAG_DAY_HOURS on that date. Paged by entry, newest day first.
 */
async function flaggedHours(skip: number, take: number) {
  const days = Prisma.sql`
    SELECT "memberId", "date" FROM time_logs WHERE status <> 'rejected'
    GROUP BY 1, 2 HAVING SUM(hours) > ${FLAG_DAY_HOURS}`;
  const where = Prisma.sql`
    FROM time_logs l JOIN (${days}) d ON d."memberId" = l."memberId" AND d."date" = l."date"
    WHERE l.status <> 'rejected' AND l."reviewedAt" IS NULL`;
  const [count] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n ${where}`;
  const ids = take
    ? (await prisma.$queryRaw<{ id: string }[]>`SELECT l.id ${where} ORDER BY l."date" DESC, l."memberId", l."createdAt" LIMIT ${take} OFFSET ${skip}`).map((r) => r.id)
    : [];
  return { ids, total: Number(count?.n ?? 0) };
}

const hoursQuery = z.object({ view: z.enum(["flagged", "questioned", "all"]).default("flagged") });

adminRouter.get("/hours", requireAdmin, async (req, res) => {
  const { view } = hoursQuery.parse(req.query);
  const pg = pageParams(req.query);
  const include = {
    member: { select: { id: true, name: true } },
    project: { select: { slug: true, name: true } },
  } as const;
  let rows;
  let total: number;
  if (view === "flagged") {
    const f = await flaggedHours(pg.offset, pg.limit);
    total = f.total;
    const found = await prisma.timeLog.findMany({ where: { id: { in: f.ids } }, include });
    rows = f.ids.map((id) => found.find((r) => r.id === id)!).filter(Boolean);
  } else {
    const where = view === "questioned" ? { status: "questioned" as const } : {};
    [rows, total] = await Promise.all([
      prisma.timeLog.findMany({ where, include, orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }], ...skipTake(pg) }),
      prisma.timeLog.count({ where }),
    ]);
  }
  // Each entry's day total (all startups, rejected hours left out), so a 36-hour day stands out.
  const sums = rows.length
    ? await prisma.timeLog.groupBy({
        by: ["memberId", "date"],
        where: { status: { not: "rejected" }, OR: rows.map((r) => ({ memberId: r.memberId, date: r.date })) },
        _sum: { hours: true },
      })
    : [];
  const dayTotal = (memberId: string, date: Date) =>
    sums.find((s) => s.memberId === memberId && s.date.getTime() === date.getTime())?._sum.hours ?? 0;
  res.json(
    page(
      rows.map((r) => ({
        id: r.id,
        member: r.member,
        project: r.project,
        date: r.date.toISOString().slice(0, 10),
        hours: r.hours,
        points: r.points,
        note: r.note,
        kind: r.kind,
        status: r.status,
        adminNote: r.adminNote,
        reviewed: r.reviewedAt !== null,
        dayTotal: round2(dayTotal(r.memberId, r.date)),
        flagged: dayTotal(r.memberId, r.date) > FLAG_DAY_HOURS,
      })),
      total,
      pg,
    ),
  );
});

const hoursReview = z
  .object({
    /** approve: the hours count (with any change); question: points paused and the member is asked; reject: no points. */
    action: z.enum(["approve", "question", "reject"]),
    hours: z.number().positive().max(24).optional(),
    note: z.string().trim().max(1000).default(""),
  })
  .refine((b) => b.action === "approve" || b.note, { message: "Write the question or reason for the member", path: ["note"] });

/** An admin approves (optionally changing the hours), questions or rejects any logged hours. The member is told. */
adminRouter.post("/hours/:id", requireAdmin, async (req, res) => {
  const viewer = me(req);
  const body = hoursReview.parse(req.body);
  const log = await prisma.timeLog.findUnique({ where: { id: String(req.params.id) }, include: { project: { select: { name: true, slug: true } } } });
  if (!log) throw notFound("Time log entry");
  if (log.memberId === viewer.id) throw badRequest("You can't review your own hours");
  const hours = body.hours ?? log.hours;
  const changed = hours !== log.hours;
  if (changed && body.action !== "reject") await checkDayTotal(prisma, log.memberId, log.date, hours, log.id);
  const status = { approve: "approved", question: "questioned", reject: "rejected" }[body.action] as "approved" | "questioned" | "rejected";
  await prisma.timeLog.update({
    where: { id: log.id },
    data: {
      status,
      hours,
      // Same snapshot multipliers (always 1.0 now), so 1 hour stays 1 point.
      points: round2(hours * log.skillMultiplier * log.tenureMultiplier),
      adminNote: body.note,
      reviewedAt: new Date(),
      approvedById: viewer.id,
    },
  });
  const day = log.date.toISOString().slice(0, 10);
  const what = `your ${log.hours} h on ${log.project.name} (${day})`;
  await notify(log.memberId, {
    kind: "hours",
    title:
      body.action === "question"
        ? `${viewer.name} has a question about ${what}`
        : body.action === "reject"
          ? `${viewer.name} rejected ${what}`
          : changed
            ? `${viewer.name} changed ${what} to ${hours} h`
            : `${viewer.name} approved ${what}`,
    body: body.note || null,
    href: "/wallet",
    actorId: viewer.id,
  });
  res.status(204).end();
});

// ---------- startups ----------

adminRouter.get("/startups", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "manage_startups");
  const pg = pageParams(req.query);
  // Health and team need a full project detail each, so only this page's startups are worked out.
  const [projects, total] = await Promise.all([
    prisma.project.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...skipTake(pg) }),
    prisma.project.count(),
  ]);
  const rows = await Promise.all(
    projects.map(async (p) => {
      const d = await projectDetail(prisma, p, viewer.id);
      const lead = d.team.find((t) => t.isLead);
      const week = Math.min(
        RULES.sprintWeeks,
        Math.max(1, RULES.sprintWeeks - Math.ceil((p.milestoneDeadline.getTime() - Date.now()) / (7 * 864e5)) + 1),
      );
      return {
        slug: p.slug,
        name: p.name,
        tagline: p.tagline,
        stage: p.stage,
        lead: lead?.name ?? null,
        milestone: p.milestoneTitle,
        sprintWeek: p.stage === "sprint" ? week : null,
        teamSize: d.team.length,
        health: d.health,
        isPublic: p.isPublic,
        hasInvestorRoom: !!p.investorCodeHash,
        voteOutcome:
          p.stage === "vote"
            ? d.continuationVote.continueWeight >= d.continuationVote.stopWeight
              ? "continue"
              : "stop"
            : null,
      };
    }),
  );
  res.json(page(rows, total, pg));
});

const newStartup = z.object({
  name: z.string().trim().min(1, "Enter a name").max(80, "Keep the name under 80 characters"),
  slug: z
    .string()
    .trim()
    .min(2, "Use at least 2 characters")
    .max(40, "Use at most 40 characters")
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, numbers and single dashes, with no dash at the start or end"),
  tagline: z.string().trim().min(1, "Enter a one-line description").max(200, "Keep it under 200 characters"),
  leadId: z.string().min(1, "Pick a lead"),
  milestoneType: z.enum(MilestoneType),
  milestoneTitle: z.string().trim().min(1, "Enter the first milestone").max(200, "Keep it under 200 characters"),
});

/** Admins can start a startup directly, e.g. one brought in from outside. */
adminRouter.post("/startups", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "manage_startups");
  const body = newStartup.parse(req.body);
  const created = await serializable(async (tx) => {
    if (await tx.project.findUnique({ where: { slug: body.slug } })) throw conflict("That web address is taken", "slug");
    const lead = await tx.member.findUnique({ where: { id: body.leadId } });
    if (!lead || lead.leftAt || lead.role === "observer") throw badRequest("Pick an active member as lead", "leadId");
    const project = await tx.project.create({
      data: {
        slug: body.slug,
        name: body.name,
        tagline: body.tagline,
        milestoneType: body.milestoneType,
        milestoneTitle: body.milestoneTitle,
        milestoneDeadline: new Date(Date.now() + RULES.sprintWeeks * 7 * 864e5),
        chatChannel: `#${body.slug}`,
        broughtIn: true,
        memberships: { create: { memberId: lead.id, isLead: true } },
      },
    });
    await logActivity(tx, { kind: "startup", text: `${project.name} joined Stakeforall, led by ${lead.name}.`, href: `/projects/${project.slug}`, linkLabel: "Open", actorId: viewer.id });
    return project;
  });
  await notify(body.leadId, {
    kind: "startup",
    title: `${viewer.name} made you lead of ${created.name}`,
    body: `First milestone: ${created.milestoneTitle}`,
    href: `/projects/${created.slug}`,
    actorId: viewer.id,
  });
  res.status(201).json({ slug: created.slug });
});

const startupPatch = z.object({
  isPublic: z.boolean().optional(),
  /** New investor room access code; empty string closes the room. */
  investorCode: z.string().trim().max(60).optional(),
});

adminRouter.patch("/startups/:slug", async (req, res) => {
  await requirePermission(prisma, me(req), "manage_startups");
  const body = startupPatch.parse(req.body);
  const project = await getProject(prisma, req.params.slug);
  if (body.investorCode !== undefined && body.investorCode !== "" && body.investorCode.length < 8) {
    throw badRequest("Use an access code of at least 8 characters");
  }
  await prisma.project.update({
    where: { id: project.id },
    data: {
      ...(body.isPublic === undefined ? {} : { isPublic: body.isPublic }),
      ...(body.investorCode === undefined
        ? {}
        : { investorCodeHash: body.investorCode ? createHash("sha256").update(body.investorCode).digest("hex") : null }),
    },
  });
  res.status(204).end();
});

// ---------- roles & permissions ----------

adminRouter.get("/permissions", requireAdmin, async (_req, res) => {
  const [matrix, counts, leads] = await Promise.all([
    permissionMatrix(prisma),
    prisma.member.groupBy({ by: ["role"], where: { leftAt: null }, _count: true }),
    prisma.projectMembership.findMany({ where: { isLead: true, leftAt: null }, distinct: ["memberId"], select: { memberId: true } }),
  ]);
  const count = (r: string) => counts.find((c) => c.role === r)?._count ?? 0;
  res.json({
    permissions: PERMISSIONS,
    matrix,
    people: { admin: count("admin"), lead: leads.length, member: count("member"), observer: count("observer") },
  });
});

const permissionPatch = z.object({
  role: z.enum(ROLES),
  permission: z.enum(PERMISSIONS.map((p) => p.id) as [string, ...string[]]),
  allowed: z.boolean(),
});

adminRouter.put("/permissions", requireAdmin, async (req, res) => {
  const body = permissionPatch.parse(req.body);
  await prisma.rolePermission.upsert({
    where: { role_permission: { role: body.role, permission: body.permission } },
    create: body,
    update: { allowed: body.allowed },
  });
  res.json(await permissionMatrix(prisma));
});
