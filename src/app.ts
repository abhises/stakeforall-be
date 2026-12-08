import cors from "cors";
import express from "express";
import { loadSession, requireAuth } from "./auth.js";
import { errorHandler, notFoundHandler } from "./middleware/errors.js";
import { adminRouter } from "./routes/admin.js";
import { blogAdminRouter, blogPublicRouter } from "./routes/blog.js";
import { textsAdminRouter, textsPublicRouter } from "./routes/texts.js";
import { authRouter } from "./routes/auth.js";
import { communityRouter } from "./routes/community.js";
import { membersRouter } from "./routes/members.js";
import { notificationsRouter } from "./routes/notifications.js";
import { pitchesRouter } from "./routes/pitches.js";
import { projectsRouter } from "./routes/projects.js";
import { publicRouter } from "./routes/public.js";
import { eventsRouter } from "./routes/events.js";
import { libraryRouter } from "./routes/library.js";
import { learningRouter } from "./routes/learning.js";
import { partnerRouter } from "./routes/partner.js";
import { searchRouter } from "./routes/search.js";
import { startupsPublicRouter } from "./routes/startupsPublic.js";
import { walletRouter } from "./routes/wallet.js";
import { workspaceRouter } from "./routes/workspace.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  // The API only sends data and pictures: nothing in it should run, be framed or be guessed as another type.
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      ...(process.env.NODE_ENV === "production" ? { "Strict-Transport-Security": "max-age=31536000" } : {}),
    });
    next();
  });
  // Behind nginx, trust exactly that one hop: the client address is the one nginx appended last to
  // X-Forwarded-For. Trusting every hop ("true") would let anyone pick their own address by sending the
  // header themselves, and so get around every rate limit.
  app.set("trust proxy", trustProxy(process.env.TRUST_PROXY));
  // The web app sends the session cookie, so CORS must allow credentials from known origins only.
  app.use(cors({ origin: (process.env.CORS_ORIGIN ?? "http://localhost:3000").split(","), credentials: true }));
  // Small JSON bodies everywhere, except the blog and site-text admin, which take larger ones after the admin check.
  const json = express.json({ limit: "100kb" });
  app.use((req, res, next) => (/^\/api\/admin\/(blog|texts)(\/|$)/.test(req.path) ? next() : json(req, res, next)));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/api/public/startups", startupsPublicRouter);
  app.use("/api/public/blog", blogPublicRouter);
  app.use("/api/public/texts", textsPublicRouter);
  app.use("/api/public", publicRouter);
  app.use("/api", loadSession);
  app.use("/api/auth", authRouter);

  // Everything below needs a logged-in member.
  app.use("/api", requireAuth);
  app.use("/api/admin/blog", blogAdminRouter);
  app.use("/api/admin/texts", textsAdminRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/members", membersRouter);
  app.use("/api/notifications", notificationsRouter);
  app.use("/api/projects/:slug/workspace", workspaceRouter);
  app.use("/api/projects", projectsRouter);
  app.use("/api/wallet", walletRouter);
  app.use("/api/pitches", pitchesRouter);
  app.use("/api/community", libraryRouter);
  app.use("/api/community", communityRouter);
  app.use("/api/learning", learningRouter);
  app.use("/api/events", eventsRouter);
  app.use("/api/partner", partnerRouter);
  app.use("/api/search", searchRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

/** TRUST_PROXY: a hop count ("1"). "true" is treated as one hop, never as "trust everything". */
export function trustProxy(value: string | undefined): number | false {
  if (!value || value === "false" || value === "0") return false;
  if (value === "true") return 1;
  const hops = Number(value);
  return Number.isInteger(hops) && hops > 0 ? hops : false;
}
