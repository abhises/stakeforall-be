import { Router } from "express";
import { z } from "zod";
import { me } from "../auth.js";
import { prisma } from "../db.js";

/** One search box across people, startups, pitches, documents and the rest. */
export const searchRouter = Router();

const TYPES = ["members", "startups", "pitches", "documents", "proposals", "help", "events", "marketplace", "tools"] as const;

const schema = z.object({
  q: z.string().trim().min(1).max(100),
  type: z.enum(TYPES).optional(),
});

export interface SearchHit {
  type: (typeof TYPES)[number];
  id: string;
  title: string;
  detail: string;
  href: string;
}

searchRouter.get("/", async (req, res) => {
  const { q, type } = schema.parse(req.query);
  const viewer = me(req);
  const has = { contains: q, mode: "insensitive" as const };
  const want = (t: (typeof TYPES)[number]) => !type || type === t;
  const take = type ? 30 : 6;
  const myProjects = (await prisma.projectMembership.findMany({ where: { memberId: viewer.id, leftAt: null }, select: { projectId: true } })).map(
    (m) => m.projectId,
  );

  const [members, startups, pitches, documents, proposals, help, events, offers, tools] = await Promise.all([
    want("members")
      ? prisma.member.findMany({
          where: { leftAt: null, deletedAt: null, suspended: false, OR: [{ name: has }, { headline: has }, { skills: { some: { skill: has } } }, { languages: { has: q } }] },
          include: { skills: true },
          take,
        })
      : [],
    want("startups") ? prisma.project.findMany({ where: { OR: [{ name: has }, { tagline: has }, { description: has }] }, take }) : [],
    want("pitches") ? prisma.pitch.findMany({ where: { OR: [{ title: has }, { summary: has }, { needs: { has: q } }] }, take }) : [],
    want("documents")
      ? prisma.document.findMany({
          where: { AND: [{ OR: [{ title: has }, { subtitle: has }, { body: has }] }, { OR: [{ projectId: null }, { projectId: { in: myProjects } }] }] },
          take,
        })
      : [],
    want("proposals") ? prisma.proposal.findMany({ where: { OR: [{ title: has }, { body: has }] }, take }) : [],
    want("help")
      ? prisma.helpRequest.findMany({ where: { status: { not: "done" }, OR: [{ title: has }, { skill: has }] }, include: { project: { select: { name: true } } }, take })
      : [],
    want("events") ? prisma.event.findMany({ where: { OR: [{ title: has }, { description: has }] }, take }) : [],
    want("marketplace")
      ? prisma.marketplaceOffer.findMany({ where: { OR: [{ title: has }, { description: has }] }, include: { project: { select: { name: true } } }, take })
      : [],
    want("tools") ? prisma.tool.findMany({ where: { OR: [{ name: has }, { description: has }] }, take }) : [],
  ]);

  const hits: SearchHit[] = [
    ...members.map((m) => ({ type: "members" as const, id: m.id, title: m.name, detail: [m.headline, m.skills.map((s) => s.skill).join(", ")].filter(Boolean).join(" · "), href: `/members?q=${encodeURIComponent(m.name)}` })),
    ...startups.map((p) => ({ type: "startups" as const, id: p.id, title: p.name, detail: p.tagline, href: `/projects/${p.slug}` })),
    ...pitches.map((p) => ({ type: "pitches" as const, id: p.id, title: p.title, detail: p.summary, href: `/pitches/${p.id}` })),
    ...documents.map((d) => ({ type: "documents" as const, id: d.id, title: d.title, detail: d.subtitle, href: "/community?tab=documents" })),
    ...proposals.map((p) => ({ type: "proposals" as const, id: p.id, title: p.title, detail: p.body.slice(0, 120), href: "/community?tab=proposals" })),
    ...help.map((h) => ({ type: "help" as const, id: h.id, title: h.title, detail: `${h.project.name} · ${h.skill}`, href: "/help" })),
    ...events.map((e) => ({ type: "events" as const, id: e.id, title: e.title, detail: e.startsAt.toISOString().slice(0, 10), href: "/events" })),
    ...offers.map((o) => ({ type: "marketplace" as const, id: o.id, title: o.title, detail: `${o.project.name} · ${o.price}`, href: "/community?tab=marketplace" })),
    ...tools.map((t) => ({ type: "tools" as const, id: t.id, title: t.name, detail: t.description, href: "/community?tab=tools" })),
  ];
  res.json({ q, hits });
});
