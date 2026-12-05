import { Router } from "express";
import { z } from "zod";
import { page, pageOf, pageParams, skipTake } from "../services/paging.js";
import { me } from "../auth.js";
import { prisma } from "../db.js";
import { badRequest, notFound } from "../middleware/errors.js";
import { requirePermission } from "../services/permissions.js";
import { initials } from "../services/queries.js";

/** Demo days, workshops, meetups and online sessions. */
export const eventsRouter = Router();

const listSchema = z.object({
  when: z.enum(["upcoming", "past"]).default("upcoming"),
  kind: z.enum(["online", "workshop", "meetup", "demo_day"]).optional(),
});

eventsRouter.get("/", async (req, res) => {
  const q = listSchema.parse(req.query);
  const viewer = me(req);
  const pg = pageParams(req.query);
  const now = new Date();
  const where = { ...(q.when === "upcoming" ? { endsAt: { gte: now } } : { endsAt: { lt: now } }), ...(q.kind ? { kind: q.kind } : {}) };
  const [events, total] = await Promise.all([
    prisma.event.findMany({
      where,
      include: { host: { select: { id: true, name: true } }, rsvps: { where: { going: true }, include: { member: { select: { name: true } } } } },
      // Upcoming: the next one first. Past: the latest first.
      orderBy: [{ startsAt: q.when === "upcoming" ? "asc" : "desc" }, { id: "asc" }],
      ...skipTake(pg),
    }),
    prisma.event.count({ where }),
  ]);
  res.json(
    page(
    events.map(({ rsvps, ...e }) => {
      const mine = rsvps.find((r) => r.memberId === viewer.id);
      return {
        ...e,
        going: rsvps.length,
        attendees: rsvps.slice(0, 4).map((r) => ({ initials: initials(r.member.name), name: r.member.name, isYou: r.memberId === viewer.id })),
        goingByYou: !!mine,
        remindYou: mine?.remind ?? false,
      };
    }),
    total,
    pg,
    ),
  );
});

const eventSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    kind: z.enum(["online", "workshop", "meetup", "demo_day"]),
    description: z.string().trim().min(1).max(1000),
    location: z.string().trim().min(1).max(120),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
  })
  .refine((e) => new Date(e.endsAt) > new Date(e.startsAt), { message: "The end must be after the start", path: ["endsAt"] });

eventsRouter.post("/", async (req, res) => {
  const viewer = me(req);
  await requirePermission(prisma, viewer, "pitch_ideas");
  const body = eventSchema.parse(req.body);
  if (new Date(body.startsAt) < new Date()) throw badRequest("Pick a time in the future");
  const event = await prisma.event.create({
    data: { ...body, startsAt: new Date(body.startsAt), endsAt: new Date(body.endsAt), hostId: viewer.id, rsvps: { create: { memberId: viewer.id } } },
  });
  res.status(201).json({ id: event.id });
});

const rsvpSchema = z.object({ going: z.boolean().optional(), remind: z.boolean().optional() });

/** "I'm going" and "Remind me on Discord" (both toggles). */
eventsRouter.post("/:id/rsvp", async (req, res) => {
  const body = rsvpSchema.parse(req.body);
  const viewer = me(req);
  const event = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!event) throw notFound("Event");
  const key = { eventId_memberId: { eventId: event.id, memberId: viewer.id } };
  await prisma.eventRsvp.upsert({
    where: key,
    create: { eventId: event.id, memberId: viewer.id, going: body.going ?? false, remind: body.remind ?? false },
    update: body,
  });
  res.json({ ok: true });
});

const icsDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const icsText = (s: string) => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, "\\n");

/** "Add to calendar": an .ics file. */
eventsRouter.get("/:id/ics", async (req, res) => {
  const event = await prisma.event.findUnique({ where: { id: req.params.id } });
  if (!event) throw notFound("Event");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Stakeforall//Events//EN",
    "BEGIN:VEVENT",
    `UID:${event.id}@stakeforall`,
    `DTSTAMP:${icsDate(new Date())}`,
    `DTSTART:${icsDate(event.startsAt)}`,
    `DTEND:${icsDate(event.endsAt)}`,
    `SUMMARY:${icsText(event.title)}`,
    `DESCRIPTION:${icsText(event.description)}`,
    `LOCATION:${icsText(event.location)}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  res.setHeader("content-type", "text/calendar; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="${event.title.replace(/[^\w-]+/g, "-").toLowerCase()}.ics"`);
  res.send(lines.join("\r\n"));
});
