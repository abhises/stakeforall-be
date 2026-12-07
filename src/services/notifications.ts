import { prisma, type Db } from "../db.js";
import type { NotificationKind } from "../generated/prisma/client.js";
import { emitToMember } from "../realtime.js";
import { initials } from "./queries.js";

export type NotificationInput = {
  kind: NotificationKind;
  title: string;
  body?: string | null;
  href?: string | null;
  /** Who caused it. They never get notified about their own action. */
  actorId?: string | null;
};

export const actorSelect = { select: { id: true, name: true } } as const;

/** The shape the web app gets, over REST and over the socket. */
export function toView(n: {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string | null;
  href: string | null;
  readAt: Date | null;
  createdAt: Date;
  actor: { id: string; name: string } | null;
}) {
  const actor = n.actor ? { ...n.actor, initials: initials(n.actor.name) } : null;
  return { id: n.id, kind: n.kind, title: n.title, body: n.body, href: n.href, read: !!n.readAt, createdAt: n.createdAt, actor };
}

export const unreadCount = (db: Db, memberId: string) => db.notification.count({ where: { memberId, readAt: null } });

/**
 * Saves a notification for each recipient and pushes it to their open tabs.
 * Call it after the change it reports has been committed, so nobody is told about something that rolled back.
 * It never throws: a failed notification must not fail the request that caused it.
 */
export async function notify(recipients: string | (string | null | undefined)[], data: NotificationInput) {
  const ids = [...new Set((Array.isArray(recipients) ? recipients : [recipients]).filter((id): id is string => !!id))].filter(
    (id) => id !== data.actorId,
  );
  if (ids.length === 0) return;
  try {
    const rows = await prisma.notification.createManyAndReturn({
      data: ids.map((memberId) => ({
        memberId,
        kind: data.kind,
        title: data.title,
        body: data.body ?? null,
        href: data.href ?? null,
        actorId: data.actorId ?? null,
      })),
      include: { actor: actorSelect },
    });
    await Promise.all(
      rows.map(async (row) => {
        emitToMember(row.memberId, "notification:new", { notification: toView(row), unread: await unreadCount(prisma, row.memberId) });
      }),
    );
  } catch (err) {
    console.error("notify failed", err);
  }
}

/** Active leads of a startup, to notify about things waiting for them. */
export async function leadIds(db: Db, projectId: string) {
  const rows = await db.projectMembership.findMany({ where: { projectId, isLead: true, leftAt: null }, select: { memberId: true } });
  return rows.map((r) => r.memberId);
}

/** Active team members of a startup. */
export async function teamIds(db: Db, projectId: string) {
  const rows = await db.projectMembership.findMany({ where: { projectId, leftAt: null }, select: { memberId: true } });
  return rows.map((r) => r.memberId);
}

/** Active admins, for things only admins act on (applications, proofs, seat requests). */
export async function adminIds(db: Db) {
  const rows = await db.member.findMany({ where: { role: "admin", leftAt: null, deletedAt: null, suspended: false }, select: { id: true } });
  return rows.map((r) => r.id);
}

