import { Router } from "express";
import { z } from "zod";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import { notFound } from "../middleware/errors.js";
import { emitToMember } from "../realtime.js";
import { actorSelect, toView, unreadCount } from "../services/notifications.js";

/** The logged-in member's own notifications. Nobody can see or change anyone else's. */
export const notificationsRouter = Router();

const listSchema = z.object({
  /** Id of the last notification already shown; returns the ones after it. */
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  unread: z.enum(["true", "false"]).optional(),
});

notificationsRouter.get("/", async (req, res) => {
  const viewer = me(req);
  const q = listSchema.parse(req.query);
  const rows = await prisma.notification.findMany({
    where: { memberId: viewer.id, ...(q.unread === "true" ? { readAt: null } : {}) },
    include: { actor: actorSelect },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1,
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, q.limit);
  res.json({
    items: page.map(toView),
    nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
    unread: await unreadCount(prisma, viewer.id),
  });
});

notificationsRouter.get("/unread-count", async (req, res) => {
  res.json({ unread: await unreadCount(prisma, me(req).id) });
});

/** Tells all of the member's tabs what changed, so their lists and badges stay in step. */
async function sync(memberId: string, ids: string[] | "all", change: "read" | "unread" | "deleted") {
  const unread = await unreadCount(prisma, memberId);
  emitToMember(memberId, "notification:sync", { ids, change, unread });
  return unread;
}

notificationsRouter.post("/read-all", async (req, res) => {
  const viewer = me(req);
  await prisma.notification.updateMany({ where: { memberId: viewer.id, readAt: null }, data: { readAt: new Date() } });
  res.json({ unread: await sync(viewer.id, "all", "read") });
});

const readSchema = z.object({ read: z.boolean().default(true) });

/** Mark one notification read, or unread again with { read: false }. */
notificationsRouter.post("/:id/read", async (req, res) => {
  const viewer = me(req);
  const { read } = readSchema.parse(req.body ?? {});
  const updated = await prisma.notification.updateMany({
    where: { id: req.params.id, memberId: viewer.id },
    data: { readAt: read ? new Date() : null },
  });
  if (updated.count === 0) throw notFound("Notification");
  res.json({ unread: await sync(viewer.id, [req.params.id], read ? "read" : "unread") });
});

notificationsRouter.delete("/:id", async (req, res) => {
  const viewer = me(req);
  const deleted = await prisma.notification.deleteMany({ where: { id: req.params.id, memberId: viewer.id } });
  if (deleted.count === 0) throw notFound("Notification");
  res.json({ unread: await sync(viewer.id, [req.params.id], "deleted") });
});
