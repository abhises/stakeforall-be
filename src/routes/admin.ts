import { createHash, randomBytes } from "node:crypto";
import { Router } from "express";
import { disconnectMember } from "../realtime.js";
import { notify, teamIds } from "../services/notifications.js";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { hashPassword, me, requireAdmin } from "../auth.js";
import { MilestoneType, RULES } from "../config/rules.js";
import { prisma } from "../db.js";
import { badRequest, conflict, notFound } from "../middleware/errors.js";
import { PERMISSIONS, ROLES, permissionMatrix, requirePermission } from "../services/permissions.js";
import { activeProjectsOf, getProject, logActivity, memberCards, projectDetail } from "../services/queries.js";
import { serializable } from "./projects.js";

/** The admin area. Each action checks its permission (admins have all of them). */
export const adminRouter = Router();

/** Shared budget a startup gets when an admin confirms its first milestone. */
export const MILESTONE_BUDGET_CENTS = 150000;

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
  const [applications, proofs, expenses] = await Promise.all([
    prisma.application.count({ where: { status: "pending" } }),
    prisma.milestoneProof.count({ where: { status: "waiting" } }),
    prisma.expense.count({ where: { status: "waiting" } }),
  ]);
  res.json({ applications, proofs, expenses });
});

// ---------- members ----------

adminRouter.get("/members", async (req, res) => {
  await requirePermission(prisma, me(req), "manage_members");
  const q = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const pg = pageParams(req.query);
  const where = {
    leftAt: null,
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

/**
 * Approving creates the member with a one-time password the admin passes on.
 * It is returned once and never stored in plain text.
 */
adminRouter.post("/applications/:id/approve", async (req, res) => {
  await requirePermission(prisma, me(req), "approve_applications");
  const app = await pendingApplication(req.params.id);
  if (await prisma.member.findUnique({ where: { email: app.email } })) {
    throw conflict("A member with this email already exists");
  }
  const tempPassword = randomBytes(9).toString("base64url");
  const member = await prisma.$transaction(async (tx) => {
    const created = await tx.member.create({
      data: {
        name: app.name,
        email: app.email,
        passwordHash: await hashPassword(tempPassword),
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
  res.json({ memberId: member.id, email: member.email, tempPassword });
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
    if ((await activeProjectsOf(tx, lead.id)).length >= RULES.maxActiveProjectsPerMember) {
      throw conflict(`${lead.name} is already on ${RULES.maxActiveProjectsPerMember} startups`, "leadId");
    }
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
