import { z } from "zod";
import { prisma } from "../db.js";
import { round2 } from "../domain/points.js";
import type { Member } from "../generated/prisma/client.js";
import { notFound } from "../middleware/errors.js";
import { notify } from "./notifications.js";
import { checkDayTotal, MAX_HOURS_PER_DAY } from "./queries.js";

export const hoursReviewSchema = z
  .object({
    /** approve: the hours count (with any change); question: points paused and the member is asked; reject: no points. */
    action: z.enum(["approve", "question", "reject"]),
    hours: z.number().positive().max(MAX_HOURS_PER_DAY).optional(),
    note: z.string().trim().max(1000).default(""),
  })
  .refine((b) => b.action === "approve" || b.note, { message: "Write the question or reason for the member", path: ["note"] });

export type HoursReview = z.infer<typeof hoursReviewSchema>;

/**
 * Approve (optionally changing the hours), question or reject one logged-hours entry; the member is told.
 * Who may do it is checked by the caller: admins for any entry, a project lead for their own startup's.
 * With `projectId`, the entry must belong to that startup.
 */
export async function reviewHours(viewer: Member, logId: string, body: HoursReview, projectId?: string) {
  const log = await prisma.timeLog.findUnique({ where: { id: logId }, include: { project: { select: { name: true, slug: true } } } });
  if (!log || (projectId && log.projectId !== projectId)) throw notFound("Time log entry");
  const hours = body.hours ?? log.hours;
  const changed = hours !== log.hours;
  if (changed && body.action !== "reject") await checkDayTotal(prisma, log.memberId, log.date, hours, log.id);
  const status = ({ approve: "approved", question: "questioned", reject: "rejected" } as const)[body.action];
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
  const what = `your ${log.hours} h on ${log.project.name} (${log.date.toISOString().slice(0, 10)})`;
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
}
