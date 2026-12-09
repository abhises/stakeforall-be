import type { Db } from "../db.js";

export type LogArea = "tasks" | "backlog" | "hours" | "team" | "experiments" | "roadmap" | "documents" | "feedback" | "project";

/** "4h", "2.5h" */
export const hoursText = (h: number) => `${Math.round(h * 100) / 100}h`;

/** A name shown in bold in the Log. Stray ** in titles would break the bold, so they are dropped. */
export const b = (name: string) => `**${name.replace(/\*\*/g, "")}**`;

/**
 * One line in a project's Log tab, e.g. "marked **Set up staging server** as done".
 * When someone changes another person's item, pass whose it was: the Log marks it.
 */
export async function projectLog(
  db: Db,
  entry: { projectId: string; actorId: string; area: LogArea; text: string; itemOwnerId?: string | null },
) {
  const itemOwnerId = entry.itemOwnerId && entry.itemOwnerId !== entry.actorId ? entry.itemOwnerId : null;
  await db.projectLog.create({ data: { ...entry, itemOwnerId } });
}
