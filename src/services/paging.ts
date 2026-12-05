import { z } from "zod";

/**
 * Offset paging for list endpoints: `?limit=20&offset=40`.
 * Lists come newest first, with the id as a tie-breaker so pages never overlap or skip rows.
 */
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export type PageParams = z.infer<typeof pageSchema>;

export function pageParams(query: unknown): PageParams {
  const q = (query ?? {}) as Record<string, unknown>;
  return pageSchema.parse({ limit: q.limit, offset: q.offset });
}

/** Prisma's skip/take for a page. */
export const skipTake = (p: PageParams) => ({ skip: p.offset, take: p.limit });

/** The response for one page; `nextOffset` is null on the last page. */
export function page<T>(items: T[], total: number, p: PageParams) {
  const next = p.offset + items.length;
  return { items, total, nextOffset: next < total && items.length > 0 ? next : null };
}

/** For lists that are ranked in memory (computed scores): cut the page out of the full list. */
export function pageOf<T>(all: T[], p: PageParams) {
  return page(all.slice(p.offset, p.offset + p.limit), all.length, p);
}
