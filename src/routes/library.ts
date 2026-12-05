import { Router } from "express";
import { z } from "zod";
import { adminIds, notify } from "../services/notifications.js";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import { conflict, HttpError, notFound } from "../middleware/errors.js";
import { activeMembership, getProject } from "../services/queries.js";

/** Community extras: the startups' marketplace, the shared tools library and documents to read or sign. */
export const libraryRouter = Router();

// ---------- marketplace ----------

libraryRouter.get("/marketplace", async (req, res) => {
  const viewer = me(req);
  const offers = await prisma.marketplaceOffer.findMany({
    include: {
      project: { select: { slug: true, name: true } },
      offeredBy: { select: { name: true } },
      requests: { select: { memberId: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  res.json(
    offers.map(({ requests, ...o }) => ({ ...o, requests: requests.length, requestedByYou: requests.some((r) => r.memberId === viewer.id) })),
  );
});

const offerSchema = z.object({
  project: z.string().min(1),
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(300),
  price: z.string().trim().min(1).max(40),
});

/** A startup offers a service to the other startups at member prices. */
libraryRouter.post("/marketplace", async (req, res) => {
  const viewer = me(req);
  const body = offerSchema.parse(req.body);
  const project = await getProject(prisma, body.project);
  if (!(await activeMembership(prisma, project.id, viewer.id))) throw new HttpError(403, "Offer services from a startup you're on");
  const offer = await prisma.marketplaceOffer.create({
    data: { projectId: project.id, title: body.title, description: body.description, price: body.price, offeredById: viewer.id },
  });
  res.status(201).json({ id: offer.id });
});

libraryRouter.post("/marketplace/:id/request", async (req, res) => {
  const viewer = me(req);
  const offer = await prisma.marketplaceOffer.findUnique({ where: { id: req.params.id } });
  if (!offer) throw notFound("Offer");
  const key = { offerId_memberId: { offerId: offer.id, memberId: viewer.id } };
  const existing = await prisma.offerRequest.findUnique({ where: key });
  if (existing) await prisma.offerRequest.delete({ where: key });
  else await prisma.offerRequest.create({ data: { offerId: offer.id, memberId: viewer.id } });
  res.json({ requested: !existing });
});

// ---------- tools library ----------

libraryRouter.get("/tools", async (req, res) => {
  const viewer = me(req);
  const { category } = z.object({ category: z.enum(["design", "build", "grow", "run"]).optional() }).parse(req.query);
  const tools = await prisma.tool.findMany({
    where: category ? { category } : {},
    include: { seats: { where: { memberId: viewer.id } } },
    orderBy: { name: "asc" },
  });
  res.json(
    tools.map(({ seats, ...t }) => ({
      ...t,
      access: t.openToAll ? "granted" : (seats[0]?.status ?? null),
    })),
  );
});

/** Ask for a seat instead of buying your own. Admins grant seats. */
libraryRouter.post("/tools/:id/seat", async (req, res) => {
  const viewer = me(req);
  const tool = await prisma.tool.findUnique({ where: { id: req.params.id } });
  if (!tool) throw notFound("Tool");
  if (tool.openToAll) throw conflict("Everyone already has access");
  const key = { toolId_memberId: { toolId: tool.id, memberId: viewer.id } };
  const existing = await prisma.toolSeat.findUnique({ where: key });
  if (existing?.status === "granted") throw conflict("You already have a seat");
  if (existing) await prisma.toolSeat.delete({ where: key });
  else {
    await prisma.toolSeat.create({ data: { toolId: tool.id, memberId: viewer.id } });
    await notify(await adminIds(prisma), {
      kind: "tool",
      title: `${viewer.name} asked for a ${tool.name} seat`,
      href: "/admin#tools",
      actorId: viewer.id,
    });
  }
  res.json({ requested: !existing });
});

libraryRouter.get("/tools/requests", async (req, res) => {
  if (me(req).role !== "admin") throw new HttpError(403, "Admins only");
  const seats = await prisma.toolSeat.findMany({
    where: { status: "requested" },
    include: { tool: { select: { name: true } }, member: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  });
  res.json(seats);
});

libraryRouter.post("/tools/:id/seats/:memberId/grant", async (req, res) => {
  if (me(req).role !== "admin") throw new HttpError(403, "Admins only");
  const key = { toolId_memberId: { toolId: req.params.id, memberId: req.params.memberId } };
  const seat = await prisma.toolSeat.findUnique({ where: key, include: { tool: { select: { name: true } } } });
  if (!seat) throw notFound("Seat request");
  await prisma.toolSeat.update({ where: key, data: { status: "granted" } });
  await notify(seat.memberId, {
    kind: "tool",
    title: `You got a ${seat.tool.name} seat`,
    body: "Find the login details in the community library.",
    href: "/community",
    actorId: me(req).id,
  });
  res.json({ ok: true });
});

// ---------- documents ----------

/** Platform documents plus the documents of startups you're on. */
libraryRouter.get("/documents", async (req, res) => {
  const viewer = me(req);
  const memberships = await prisma.projectMembership.findMany({ where: { memberId: viewer.id, leftAt: null }, select: { projectId: true } });
  const docs = await prisma.document.findMany({
    where: { OR: [{ projectId: null }, { projectId: { in: memberships.map((m) => m.projectId) } }] },
    include: { project: { select: { slug: true, name: true } }, signatures: { where: { memberId: viewer.id } } },
    orderBy: [{ projectId: "asc" }, { createdAt: "asc" }],
  });
  res.json(
    docs.map(({ signatures, body: _body, ...d }) => ({
      ...d,
      signedAt: signatures[0]?.signedAt ?? null,
    })),
  );
});

async function visibleDocument(memberId: string, id: string) {
  const doc = await prisma.document.findUnique({ where: { id } });
  if (!doc) throw notFound("Document");
  if (doc.projectId && !(await activeMembership(prisma, doc.projectId, memberId))) throw new HttpError(403, "Only the team can see this document");
  return doc;
}

libraryRouter.get("/documents/:id", async (req, res) => {
  const doc = await visibleDocument(me(req).id, req.params.id);
  res.json({ title: doc.title, subtitle: doc.subtitle, body: doc.body });
});

libraryRouter.post("/documents/:id/sign", async (req, res) => {
  const viewer = me(req);
  const doc = await visibleDocument(viewer.id, req.params.id);
  if (!doc.requiresSignature) throw conflict("This document is for reading only");
  const key = { documentId_memberId: { documentId: doc.id, memberId: viewer.id } };
  if (await prisma.documentSignature.findUnique({ where: key })) throw conflict("You already signed it");
  await prisma.documentSignature.create({ data: { documentId: doc.id, memberId: viewer.id } });
  res.json({ ok: true });
});

/** Count of documents waiting for your signature (Documents tab badge). */
libraryRouter.get("/documents-to-sign", async (req, res) => {
  const viewer = me(req);
  const memberships = await prisma.projectMembership.findMany({ where: { memberId: viewer.id, leftAt: null }, select: { projectId: true } });
  const count = await prisma.document.count({
    where: {
      requiresSignature: true,
      OR: [{ projectId: null }, { projectId: { in: memberships.map((m) => m.projectId) } }],
      signatures: { none: { memberId: viewer.id } },
    },
  });
  res.json({ count });
});
