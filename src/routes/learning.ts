import { Router } from "express";
import { z } from "zod";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { badRequest, HttpError, notFound } from "../middleware/errors.js";
import { notify } from "../services/notifications.js";
import { page, pageParams, skipTake } from "../services/paging.js";
import { activeMembership, getProject, initials } from "../services/queries.js";

/** Learning center: what members learned, quick tips, and screencasts of what they can do or plan to build. */
export const learningRouter = Router();

const include = {
  author: { select: { id: true, name: true } },
  project: { select: { slug: true, name: true } },
  likes: { select: { memberId: true } },
  _count: { select: { comments: true } },
} satisfies Prisma.LearningPostInclude;

type PostRow = Prisma.LearningPostGetPayload<{ include: typeof include }>;

function postView(p: PostRow, viewerId: string) {
  return {
    id: p.id,
    title: p.title,
    description: p.description,
    links: p.links,
    skills: p.skills,
    project: p.project,
    author: { id: p.author.id, name: p.author.name, initials: initials(p.author.name) },
    createdAt: p.createdAt,
    likes: p.likes.length,
    likedByYou: p.likes.some((l) => l.memberId === viewerId),
    comments: p._count.comments,
  };
}

/** Tag spelling is kept as typed, but "seo" and "SEO" are one tag: the first spelling used wins. */
const sameTag = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;

const listSchema = z.object({
  q: z.string().trim().max(100).optional(),
  skill: z.string().trim().max(40).optional(),
  project: z.string().trim().max(60).optional(),
  sort: z.enum(["new", "liked"]).default("new"),
});

learningRouter.get("/", async (req, res) => {
  const viewer = me(req);
  const q = listSchema.parse(req.query);
  const pg = pageParams(req.query);
  const where: Prisma.LearningPostWhereInput = {
    AND: [
      q.skill ? { skills: { has: q.skill } } : {},
      q.project ? { project: { slug: q.project } } : {},
      q.q
        ? {
            OR: [
              { title: { contains: q.q, mode: "insensitive" } },
              { description: { contains: q.q, mode: "insensitive" } },
              { skills: { hasSome: await tagsMatching(q.q) } },
            ],
          }
        : {},
    ],
  };
  const [rows, total] = await Promise.all([
    prisma.learningPost.findMany({
      where,
      include,
      orderBy: q.sort === "liked" ? [{ likes: { _count: "desc" } }, { createdAt: "desc" }, { id: "desc" }] : [{ createdAt: "desc" }, { id: "desc" }],
      ...skipTake(pg),
    }),
    prisma.learningPost.count({ where }),
  ]);
  res.json(page(rows.map((p) => postView(p, viewer.id)), total, pg));
});

/** Every tag in use whose name contains the search text (tags are an array column, so search them here). */
async function tagsMatching(text: string) {
  const needle = text.toLowerCase();
  return (await allTags()).filter((t) => t.toLowerCase().includes(needle)).slice(0, 50);
}

async function allTags() {
  const rows = await prisma.$queryRaw<{ tag: string }[]>`SELECT DISTINCT unnest(skills) AS tag FROM learning_posts`;
  return rows.map((r) => r.tag);
}

/** Filter options: tags in use (most used first), the startups posts are about, and the popular chips. */
learningRouter.get("/filters", async (_req, res) => {
  const [tagRows, projectRows] = await Promise.all([
    prisma.$queryRaw<{ tag: string; n: bigint }[]>`
      SELECT unnest(skills) AS tag, count(*) AS n FROM learning_posts GROUP BY tag ORDER BY n DESC, tag ASC LIMIT 200`,
    prisma.learningPost.groupBy({ by: ["projectId"], where: { projectId: { not: null } }, _count: { _all: true } }),
  ]);
  const projects = await prisma.project.findMany({
    where: { id: { in: projectRows.map((r) => r.projectId!) } },
    select: { id: true, slug: true, name: true },
  });
  const count = new Map(projectRows.map((r) => [r.projectId, r._count._all]));
  projects.sort((a, b) => (count.get(b.id) ?? 0) - (count.get(a.id) ?? 0) || a.name.localeCompare(b.name));
  const tags = tagRows.map((r) => r.tag);
  res.json({
    skills: [...tags].sort((a, b) => a.localeCompare(b)),
    projects: projects.map(({ slug, name }) => ({ slug, name })),
    popular: [
      ...tags.slice(0, 5).map((t) => ({ kind: "skill" as const, value: t, label: t })),
      ...projects.slice(0, 2).map((p) => ({ kind: "project" as const, value: p.slug, label: p.name })),
    ],
  });
});

const postSchema = z.object({
  title: z.string().trim().min(1, "Give it a title").max(120),
  project: z.string().trim().max(60).optional(),
  description: z.string().trim().max(2000).default(""),
  links: z
    .array(z.string().trim().max(500).regex(/^https?:\/\/\S+$/i, "Use links starting with https://"))
    .max(5, "Up to 5 links")
    .default([]),
  skills: z.array(z.string().trim().min(1).max(40)).max(8, "Up to 8 skills").default([]),
});

learningRouter.post("/", async (req, res) => {
  const viewer = me(req);
  if (viewer.role === "observer") throw new HttpError(403, "Observers can read the learning center but can't post");
  const body = postSchema.parse(req.body);
  let projectId: string | null = null;
  if (body.project) {
    const project = await getProject(prisma, body.project);
    if (!(await activeMembership(prisma, project.id, viewer.id)) && viewer.role !== "admin") {
      throw badRequest("Pick a startup you're on, or Any project", "project");
    }
    projectId = project.id;
  }
  // Reuse the spelling already in use for a tag, and drop repeats.
  const existing = await allTags();
  const skills: string[] = [];
  for (const s of body.skills) {
    const tag = existing.find((t) => sameTag(t, s)) ?? s;
    if (!skills.some((t) => sameTag(t, tag))) skills.push(tag);
  }
  const post = await prisma.learningPost.create({
    data: { title: body.title, description: body.description, links: [...new Set(body.links)], skills, projectId, authorId: viewer.id },
  });
  res.status(201).json({ id: post.id });
});

learningRouter.get("/:id", async (req, res) => {
  const viewer = me(req);
  const post = await prisma.learningPost.findUnique({ where: { id: req.params.id }, include });
  if (!post) throw notFound("Post");
  const comments = await prisma.learningComment.findMany({
    where: { postId: post.id },
    include: { member: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  });
  res.json({
    ...postView(post, viewer.id),
    canDelete: post.authorId === viewer.id || viewer.role === "admin",
    commentList: comments.map((c) => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: c.member.name, initials: initials(c.member.name) })),
  });
});

/** The author or an admin can take a post down. */
learningRouter.delete("/:id", async (req, res) => {
  const viewer = me(req);
  const post = await prisma.learningPost.findUnique({ where: { id: req.params.id } });
  if (!post) throw notFound("Post");
  if (post.authorId !== viewer.id && viewer.role !== "admin") throw new HttpError(403, "Only the author or an admin can delete this post");
  await prisma.learningPost.delete({ where: { id: post.id } });
  res.status(204).end();
});

/** Like (toggle). */
learningRouter.post("/:id/like", async (req, res) => {
  const viewer = me(req);
  const post = await prisma.learningPost.findUnique({ where: { id: req.params.id } });
  if (!post) throw notFound("Post");
  const key = { postId_memberId: { postId: post.id, memberId: viewer.id } };
  const existing = await prisma.learningLike.findUnique({ where: key });
  if (existing) await prisma.learningLike.delete({ where: key });
  else await prisma.learningLike.create({ data: { postId: post.id, memberId: viewer.id } });
  res.json({ liked: !existing });
});

const commentSchema = z.object({ body: z.string().trim().min(1).max(2000) });

learningRouter.post("/:id/comments", async (req, res) => {
  const { body } = commentSchema.parse(req.body);
  const viewer = me(req);
  const post = await prisma.learningPost.findUnique({ where: { id: req.params.id } });
  if (!post) throw notFound("Post");
  const earlier = await prisma.learningComment.findMany({ where: { postId: post.id }, select: { memberId: true }, distinct: ["memberId"] });
  await prisma.learningComment.create({ data: { postId: post.id, memberId: viewer.id, body } });
  // The author and everyone who commented before hear about new comments.
  await notify([post.authorId, ...earlier.map((c) => c.memberId)], {
    kind: "learning",
    title: `${viewer.name} commented on ${post.title}`,
    body: body.length > 160 ? `${body.slice(0, 157)}…` : body,
    href: `/learning/${post.id}`,
    actorId: viewer.id,
  });
  res.status(201).json({ ok: true });
});
