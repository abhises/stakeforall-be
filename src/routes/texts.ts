import express, { Router } from "express";
import { z } from "zod";
import { requireAdmin } from "../auth.js";
import { prisma } from "../db.js";

/** Edited website texts as { fi: { key: text }, en: { … } }. */
async function allTexts() {
  const rows = await prisma.siteText.findMany();
  const out: Record<string, Record<string, string>> = {};
  for (const r of rows) (out[r.locale] ??= {})[r.key] = r.text;
  return out;
}

/** Read by the website on every render (cached there for a minute). */
export const textsPublicRouter = Router();
textsPublicRouter.get("/", async (_req, res) => {
  res.set("cache-control", "public, max-age=30");
  res.json({ data: await allTexts() });
});

/** Admin → Site texts. */
export const textsAdminRouter = Router();
textsAdminRouter.use(requireAdmin, express.json({ limit: "1mb" }));

textsAdminRouter.get("/", async (_req, res) => {
  res.json({ data: await allTexts() });
});

const changesSchema = z.object({
  changes: z
    .array(
      z.object({
        key: z.string().regex(/^[a-z0-9]{1,20}$/),
        locale: z.string().regex(/^[a-z]{2}(-[a-z]{2})?$/),
        /** null = back to the text from the code */
        text: z.string().max(5000).nullable(),
      }),
    )
    .min(1)
    .max(500),
});

textsAdminRouter.put("/", async (req, res) => {
  const { changes } = changesSchema.parse(req.body);
  await prisma.$transaction(
    changes.map((c) =>
      c.text === null
        ? prisma.siteText.deleteMany({ where: { key: c.key, locale: c.locale } })
        : prisma.siteText.upsert({
            where: { key_locale: { key: c.key, locale: c.locale } },
            create: { key: c.key, locale: c.locale, text: c.text },
            update: { text: c.text },
          }),
    ),
  );
  res.json({ data: await allTexts() });
});
