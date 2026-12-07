import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { me, requireAdmin } from "../auth.js";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { cleanJsonLd, cleanPostCss, cleanPostHtml, htmlWords } from "../lib/html.js";
import { badRequest, conflict, notFound } from "../middleware/errors.js";

export const BLOG_CATEGORIES = ["Sprints", "How it works", "Member stories", "AI & tools"] as const;
export const BLOG_COLORS = ["lime", "blue", "amber", "green", "rose", "gray"] as const;
/** Section types the post editor offers; the website renders each one (stakeforall-fe/src/components/sections). */
export const SECTION_TYPES = ["text", "image", "quote", "points", "stats", "faq", "cta"] as const;

// ---------- sections ----------

/** Field values: text, on/off, or a list of small text records (FAQ items, stats, points…). */
const fieldValue = z.union([
  z.string().max(20_000),
  z.boolean(),
  z.array(z.record(z.string().max(40), z.string().max(5000))).max(50),
]);
const sectionSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{4,20}$/i),
  type: z.enum(SECTION_TYPES),
  data: z.record(z.string().max(40), fieldValue).default({}),
  hidden: z.boolean().optional(),
});
const sectionsSchema = z.array(sectionSchema).max(100);
type Section = z.infer<typeof sectionSchema>;

const translationSchema = z.object({
  title: z.string().trim().max(160).default(""),
  excerpt: z.string().trim().max(300).default(""),
  sections: sectionsSchema.default([]),
  html: z.string().max(500_000).default(""),
  jsonLd: z.string().max(50_000).default(""),
  seoTitle: z.string().trim().max(160).default(""),
  seoDescription: z.string().trim().max(300).default(""),
});
type Translation = z.infer<typeof translationSchema>;

/** Every piece of text in the visible sections, for the reading time. */
function sectionWords(sections: Section[]) {
  let n = 0;
  const count = (v: unknown) => {
    if (typeof v === "string") n += v.trim().split(/\s+/).filter(Boolean).length;
    else if (Array.isArray(v)) v.forEach((r) => Object.values(r as object).forEach(count));
  };
  for (const s of sections) if (!s.hidden) Object.values(s.data).forEach(count);
  return n;
}
/** About 200 words a minute, at least one. */
const readMinutes = (words: number) => Math.max(1, Math.round(words / 200));

const asSections = (v: unknown): Section[] => (Array.isArray(v) ? (v as Section[]) : []);
const asTranslations = (v: unknown): Record<string, Partial<Translation>> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Partial<Translation>>) : {};

const authorSelect = { select: { id: true, name: true } } as const;
type PostRow = Prisma.BlogPostGetPayload<{ include: { author: typeof authorSelect } }>;

/** The post in one language: translated fields where they are filled in, English for the rest. */
function localize(p: PostRow, lang: string) {
  const tr = lang === "en" ? undefined : asTranslations(p.translations)[lang];
  // A post is either built from sections or written as HTML by hand (the English version decides).
  const html = p.html.trim() ? tr?.html?.trim() || p.html : "";
  const sections = html ? [] : tr?.sections?.length ? tr.sections : asSections(p.sections);
  return {
    slug: p.slug,
    title: tr?.title || p.title,
    excerpt: tr?.excerpt || p.excerpt,
    category: p.category,
    cover: p.cover,
    color: p.color,
    coverImage: p.coverImage,
    featured: p.featured,
    author: p.author?.name ?? "Stakeforall",
    publishedAt: p.publishedAt,
    readMinutes: readMinutes(html ? htmlWords(html) : sectionWords(sections)),
    sections,
    html,
    css: p.css,
    // Empty in a translation = the website's automatic data in that language (English JSON-LD would have English text).
    jsonLd: lang === "en" ? p.jsonLd : tr?.jsonLd?.trim() || "",
    seoTitle: tr?.seoTitle || p.seoTitle,
    seoDescription: tr?.seoDescription || p.seoDescription,
  };
}

// ---------- public ----------

/** The public blog: published posts only. `?lang=fi` returns the Finnish text where there is one. */
export const blogPublicRouter = Router();
const langOf = (q: unknown) => (typeof q === "string" && /^[a-z]{2}$/.test(q) ? q : "en");

blogPublicRouter.get("/", async (req, res) => {
  const lang = langOf(req.query.lang);
  const posts = await prisma.blogPost.findMany({
    where: { publishedAt: { not: null, lte: new Date() } },
    include: { author: authorSelect },
    orderBy: { publishedAt: "desc" },
    take: 100,
  });
  res.json({
    categories: BLOG_CATEGORIES,
    posts: posts.map((p) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { sections, html, css, jsonLd, seoTitle, seoDescription, ...card } = localize(p, lang);
      return card;
    }),
  });
});

blogPublicRouter.get("/:slug", async (req, res) => {
  const post = await prisma.blogPost.findUnique({ where: { slug: req.params.slug }, include: { author: authorSelect } });
  if (!post || !post.publishedAt || post.publishedAt > new Date()) throw notFound("Post");
  res.json(localize(post, langOf(req.query.lang)));
});

/** A picture from the post editor's image library. The URL never changes, so browsers keep it for a year. */
blogPublicRouter.get("/images/:id", async (req, res) => {
  const img = await prisma.blogImage.findUnique({ where: { id: req.params.id }, select: { data: true, type: true } });
  if (!img) throw notFound("Picture");
  res.set({ "content-type": img.type, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
  res.send(Buffer.from(img.data));
});

const subscribeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false });

/** "One email when a sprint ends." Only stored: nothing is sent on sign-up. */
blogPublicRouter.post("/subscribe", subscribeLimiter, async (req, res) => {
  const { email } = z.object({ email: z.email().max(200) }).parse(req.body);
  await prisma.subscriber.upsert({ where: { email: email.toLowerCase() }, create: { email: email.toLowerCase() }, update: {} });
  res.status(204).end();
});

// ---------- admin ----------

export const blogAdminRouter = Router();
blogAdminRouter.use(requireAdmin, express.json({ limit: "3mb" }));

const postSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(160),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Web address is required")
    .max(100)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, numbers and dashes"),
  excerpt: z.string().trim().max(300).default(""),
  sections: sectionsSchema.default([]),
  html: z.string().max(500_000).default(""),
  css: z.string().max(100_000).default(""),
  jsonLd: z.string().max(50_000).default(""),
  seoTitle: z.string().trim().max(160).default(""),
  seoDescription: z.string().trim().max(300).default(""),
  translations: z.record(z.string().regex(/^[a-z]{2}$/), translationSchema).default({}),
  category: z.enum(BLOG_CATEGORIES),
  cover: z.string().trim().max(4).default(""),
  color: z.enum(BLOG_COLORS).default("lime"),
  coverImage: z
    .string()
    .trim()
    .max(500)
    .regex(/^(https:\/\/|\/(?!\/))/, "Use an uploaded picture or an https:// address")
    .nullable()
    .default(null)
    .transform((v) => v || null),
  featured: z.boolean().default(false),
  published: z.boolean().default(false),
  authorId: z.string().nullable().optional(),
});

/** Admins can be named as a post's author. */
const authors = () =>
  prisma.member.findMany({ where: { role: "admin", deletedAt: null }, select: { id: true, name: true }, orderBy: { name: "asc" } });

/** Categories, colours, authors and the subscriber count, for the posts table and the editor. */
blogAdminRouter.get("/meta", async (_req, res) => {
  const [list, subscribers] = await Promise.all([authors(), prisma.subscriber.count()]);
  res.json({ categories: BLOG_CATEGORIES, colors: BLOG_COLORS, authors: list, subscribers });
});

// ---------- image library ----------

const IMAGE_TYPES: Record<string, (b: Buffer) => boolean> = {
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  "image/gif": (b) => b.subarray(0, 4).toString("latin1") === "GIF8",
};
const imageUrl = (id: string) => `/api/public/blog/images/${id}`;
const imageSelect = { id: true, name: true, alt: true, type: true, size: true, width: true, height: true, createdAt: true } as const;
type ImageRow = Prisma.BlogImageGetPayload<{ select: typeof imageSelect }>;
const imageOut = (i: ImageRow) => ({ ...i, url: imageUrl(i.id) });
const headerText = (v: unknown, max: number) => {
  try {
    return decodeURIComponent(String(v ?? "")).trim().slice(0, max);
  } catch {
    return "";
  }
};
const headerInt = (v: unknown) => Math.max(0, Math.min(20_000, Number.parseInt(String(v ?? "0"), 10) || 0));

/** The library, newest first, with a name search. */
blogAdminRouter.get("/images", async (req, res) => {
  const { page, q } = z.object({ page: z.coerce.number().int().min(1).default(1), q: z.string().trim().max(100).default("") }).parse(req.query);
  const where: Prisma.BlogImageWhereInput = q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { alt: { contains: q, mode: "insensitive" } }] } : {};
  const pageSize = 40;
  const [rows, total] = await Promise.all([
    prisma.blogImage.findMany({ where, select: imageSelect, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.blogImage.count({ where }),
  ]);
  res.json({ page, pageSize, total, items: rows.map(imageOut) });
});

/** Upload: the image as the raw body (the browser resizes it first); name, alt, width and height in x- headers. */
blogAdminRouter.post("/images", express.raw({ type: Object.keys(IMAGE_TYPES), limit: "4mb" }), async (req, res) => {
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim();
  const data = req.body as unknown;
  if (!Buffer.isBuffer(data) || data.length === 0 || !IMAGE_TYPES[type]?.(data)) throw badRequest("Upload a JPEG, PNG, WebP or GIF image");
  const img = await prisma.blogImage.create({
    data: {
      data: new Uint8Array(data),
      type,
      size: data.length,
      name: headerText(req.headers["x-file-name"], 200),
      alt: headerText(req.headers["x-alt"], 300),
      width: headerInt(req.headers["x-width"]),
      height: headerInt(req.headers["x-height"]),
    },
    select: imageSelect,
  });
  res.status(201).json(imageOut(img));
});

/** Change the default description for screen readers. */
blogAdminRouter.patch("/images/:id", async (req, res) => {
  const { alt } = z.object({ alt: z.string().trim().max(300) }).parse(req.body);
  const found = await prisma.blogImage.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!found) throw notFound("Picture");
  res.json(imageOut(await prisma.blogImage.update({ where: { id: req.params.id }, data: { alt }, select: imageSelect })));
});

/** Delete from the library. Posts that still use it show no picture there. */
blogAdminRouter.delete("/images/:id", async (req, res) => {
  await prisma.blogImage.deleteMany({ where: { id: req.params.id } });
  res.status(204).end();
});

const listQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
  q: z.string().trim().max(100).default(""),
  status: z.enum(["", "published", "draft"]).default(""),
  category: z.string().max(40).default(""),
});

/** Posts table: last changed first, with search and filters. */
blogAdminRouter.get("/", async (req, res) => {
  const { page, pageSize, q, status, category } = listQuery.parse(req.query);
  const where: Prisma.BlogPostWhereInput = {
    ...(q ? { OR: [{ title: { contains: q, mode: "insensitive" } }, { slug: { contains: q, mode: "insensitive" } }] } : {}),
    ...(status === "published" ? { publishedAt: { not: null } } : status === "draft" ? { publishedAt: null } : {}),
    ...(category ? { category } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.blogPost.findMany({
      where,
      include: { author: authorSelect },
      orderBy: { updatedAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.blogPost.count({ where }),
  ]);
  res.json({
    page,
    pageSize,
    total,
    items: rows.map((p) => ({
      id: p.id,
      slug: p.slug,
      title: p.title,
      category: p.category,
      cover: p.cover,
      color: p.color,
      coverImage: p.coverImage,
      featured: p.featured,
      published: !!p.publishedAt,
      publishedAt: p.publishedAt,
      updatedAt: p.updatedAt,
      author: p.author?.name ?? null,
      languages: ["en", ...Object.entries(asTranslations(p.translations)).filter(([, t]) => t.title).map(([l]) => l)],
    })),
  });
});

/** Newsletter sign-ups as CSV, for sending the sprint email from a mail tool. */
blogAdminRouter.get("/subscribers.csv", async (_req, res) => {
  const rows = await prisma.subscriber.findMany({ orderBy: { createdAt: "asc" } });
  res.set({ "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="subscribers.csv"' });
  res.send(["email,signed_up", ...rows.map((r) => `${r.email},${r.createdAt.toISOString()}`)].join("\n"));
});

const full = (p: PostRow) => ({
  id: p.id,
  slug: p.slug,
  title: p.title,
  excerpt: p.excerpt,
  sections: asSections(p.sections),
  html: p.html,
  css: p.css,
  jsonLd: p.jsonLd,
  seoTitle: p.seoTitle,
  seoDescription: p.seoDescription,
  translations: asTranslations(p.translations),
  category: p.category,
  cover: p.cover,
  color: p.color,
  coverImage: p.coverImage,
  featured: p.featured,
  published: !!p.publishedAt,
  publishedAt: p.publishedAt,
  updatedAt: p.updatedAt,
  authorId: p.authorId,
});

blogAdminRouter.get("/:id", async (req, res) => {
  const post = await prisma.blogPost.findUnique({ where: { id: req.params.id }, include: { author: authorSelect } });
  if (!post) throw notFound("Post");
  res.json(full(post));
});

async function save(id: string | null, body: z.infer<typeof postSchema>, myId: string) {
  const { published, authorId, sections, ...data } = body;
  if (JSON.stringify({ sections, translations: body.translations, html: body.html }).length > 2_000_000) throw badRequest("The post is too long");
  const jsonLd = (text: string, lang: string) => {
    try {
      return cleanJsonLd(text);
    } catch (e) {
      throw badRequest(`JSON-LD${lang === "en" ? "" : ` (${lang})`}: ${(e as Error).message}`, "jsonLd");
    }
  };
  data.html = cleanPostHtml(data.html);
  data.css = cleanPostCss(data.css);
  data.jsonLd = jsonLd(data.jsonLd, "en");
  const translations = Object.fromEntries(
    Object.entries(body.translations).map(([l, t]) => [l, { ...t, html: cleanPostHtml(t.html), jsonLd: jsonLd(t.jsonLd, l) }]),
  );
  const existing = id ? await prisma.blogPost.findUnique({ where: { id } }) : null;
  if (id && !existing) throw notFound("Post");
  if (authorId && !(await prisma.member.findFirst({ where: { id: authorId, role: "admin", deletedAt: null } }))) {
    throw badRequest("Choose an author from the list", "authorId");
  }
  const fields = {
    ...data,
    translations: translations as Prisma.InputJsonValue,
    sections: sections as Prisma.InputJsonValue,
    publishedAt: published ? (existing?.publishedAt ?? new Date()) : null,
    authorId: authorId === undefined ? (existing?.authorId ?? myId) : authorId,
  };
  try {
    return await prisma.$transaction(async (tx) => {
      // Only one featured post at a time.
      if (data.featured) await tx.blogPost.updateMany({ where: { featured: true, ...(id ? { id: { not: id } } : {}) }, data: { featured: false } });
      return id
        ? tx.blogPost.update({ where: { id }, data: fields, include: { author: authorSelect } })
        : tx.blogPost.create({ data: fields, include: { author: authorSelect } });
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("Another post already uses this web address", "slug");
    throw e;
  }
}

blogAdminRouter.post("/", async (req, res) => {
  const post = await save(null, postSchema.parse(req.body), me(req).id);
  res.status(201).json(full(post));
});

blogAdminRouter.put("/:id", async (req, res) => {
  const post = await save(req.params.id, postSchema.parse(req.body), me(req).id);
  res.json(full(post));
});

blogAdminRouter.delete("/:id", async (req, res) => {
  await prisma.blogPost.deleteMany({ where: { id: req.params.id } });
  res.status(204).end();
});
