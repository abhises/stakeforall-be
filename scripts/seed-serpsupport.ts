/**
 * Local demo data only: SERPsupport as in the project-page design (claude.ai artifact "StakeForAll – SERPsupport").
 * All of it is dummy data. Re-running replaces the SERPsupport project; other projects are left alone.
 *
 *   npx tsx --env-file=.env scripts/seed-serpsupport.ts
 *
 * Every person here logs in with SEED_PASSWORD, e.g. alex@stakeforall.test (lead, admin) or abhises@stakeforall.test.
 */
import { hashPassword } from "../src/auth.js";
import { prisma } from "../src/db.js";
import type { SkillLevel, TaskPriority, TaskStatus } from "../src/generated/prisma/client.js";

const url = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url)) {
  throw new Error("This script only runs against a local database (DATABASE_URL must point at localhost).");
}
const SEED_PASSWORD = process.env.SEED_PASSWORD;
if (!SEED_PASSWORD) throw new Error("Set SEED_PASSWORD in .env (see .env.example)");

const SLUG = "serpsupport";
const day = (d: string) => new Date(`${d}T00:00:00Z`);
const at = (d: string, h = 12) => new Date(`${d}T${String(h).padStart(2, "0")}:00:00Z`);

const people: { id: string; name: string; skill: string; level: SkillLevel; lead?: boolean; admin?: boolean; languages: string[] }[] = [
  { id: "alex", name: "Alex van Gog", skill: "Marketing", level: "senior", lead: true, admin: true, languages: ["Dutch", "English", "German"] },
  { id: "abhises", name: "Abhises Poudyal", skill: "DevOps & cloud", level: "senior", languages: ["Nepali", "English"] },
  { id: "aino", name: "Aino Nieminen", skill: "QA & testing", level: "skilled", languages: ["Finnish", "English"] },
  { id: "clara", name: "Clara Fischer", skill: "Translation & localization", level: "skilled", languages: ["German", "English"] },
  { id: "jonas", name: "Jonas Weber", skill: "Frontend development", level: "skilled", languages: ["German", "English"] },
  { id: "liisa", name: "Liisa Korhonen", skill: "SEO", level: "skilled", languages: ["Finnish", "English", "Swedish"] },
];

type OpenTask = { title: string; skills: string[]; languages?: string[]; reporter: string; owner: string | null; priority: TaskPriority; status: TaskStatus; due?: string; created: string };

/** The Tasks tab, newest first. */
const openTasks: OpenTask[] = [
  { title: "Build chat between site owners", skills: ["Development"], reporter: "alex", owner: "abhises", priority: "high", status: "in_progress", due: "2026-12-18", created: "2026-12-08" },
  { title: "Approve / reject flow for link requests", skills: ["Development", "Design"], reporter: "alex", owner: "abhises", priority: "high", status: "todo", due: "2026-12-22", created: "2026-12-08" },
  { title: "Onboarding emails for new websites", skills: ["Copywriting", "Email"], languages: ["English"], reporter: "alex", owner: "alex", priority: "medium", status: "in_progress", due: "2026-12-11", created: "2026-12-07" },
  { title: "Nightly database backups", skills: ["DevOps"], reporter: "abhises", owner: "abhises", priority: "medium", status: "in_progress", created: "2026-12-07" },
  { title: "Translate landing page to German", skills: ["Translation", "Copywriting"], languages: ["German"], reporter: "alex", owner: null, priority: "medium", status: "todo", created: "2026-12-06" },
  { title: "Dutch landing page and meta tags", skills: ["SEO", "Copywriting"], languages: ["Dutch"], reporter: "alex", owner: "alex", priority: "medium", status: "todo", created: "2026-12-05" },
  { title: "Prepare Product Hunt launch", skills: ["Marketing", "Copywriting"], reporter: "alex", owner: "alex", priority: "high", status: "todo", due: "2027-01-15", created: "2026-12-04" },
  { title: "Match card design", skills: ["Design"], reporter: "alex", owner: null, priority: "medium", status: "todo", created: "2026-12-03" },
  { title: "Domain authority check on sign-up", skills: ["Development", "SEO"], reporter: "abhises", owner: null, priority: "low", status: "todo", created: "2026-12-02" },
  { title: "Outreach to Finnish site owners", skills: ["Sales"], languages: ["Finnish"], reporter: "alex", owner: null, priority: "low", status: "todo", created: "2026-12-01" },
];

/** Task backlog: [title, reporter, priority, added at]. */
const backlog: [string, string, TaskPriority, string][] = [
  ["Dark mode", "alex", "trivial", "2026-12-02T11:20"],
  ["Blog post: how to get backlinks without paying", "alex", "low", "2026-12-06T13:48"],
  ["Spam and PBN detection", "abhises", "medium", "2026-12-07T09:15"],
];

/** Archive → Tasks: [title, reporter, done by, hours, done on]. */
const archived: [string, string, string, number, string][] = [
  ["Set up staging server", "alex", "abhises", 4, "2026-12-07"],
  ["Write landing page copy", "alex", "alex", 3, "2026-12-07"],
  ["Keyword research for launch blog", "alex", "alex", 2, "2026-12-04"],
  ["Register domain and DNS", "abhises", "abhises", 1, "2026-11-30"],
  ["Sign-up form and database", "alex", "abhises", 6, "2026-11-28"],
  ["Set up Discord channel", "alex", "abhises", 1, "2026-11-27"],
  ["Logo and favicon", "alex", "alex", 3, "2026-11-26"],
  ["Competitor overview", "alex", "alex", 4, "2026-11-25"],
  ["Pick a hosting provider", "abhises", "abhises", 2, "2026-11-24"],
  ["Set up GitHub repository", "abhises", "abhises", 1, "2026-11-21"],
  ["Write product requirements", "alex", "alex", 5, "2026-11-20"],
  ["Interview five site owners", "alex", "alex", 6, "2026-11-19"],
  ["Pitch deck first draft", "alex", "alex", 4, "2026-11-17"],
  ["Choose the tech stack", "abhises", "abhises", 2, "2026-11-14"],
  ["Project kick-off call", "alex", "alex", 1, "2026-11-12"],
];

/** The Hours tab: two waiting for a teammate, the rest approved. [date, who, task, what, hours, approved]. */
const hours: [string, string, string, string, number, boolean][] = [
  ["2026-12-09", "alex", "Onboarding emails for new websites", "Wrote email 1 and 2", 2, false],
  ["2026-12-08", "abhises", "Build chat between site owners", "Chat server set-up", 4, false],
];

async function main() {
  const passwordHash = await hashPassword(SEED_PASSWORD!);

  for (const p of people) {
    await prisma.member.upsert({
      where: { id: p.id },
      update: {},
      create: {
        id: p.id,
        name: p.name,
        email: `${p.id}@stakeforall.test`,
        passwordHash,
        role: p.admin ? "admin" : "member",
        headline: p.skill,
        languages: p.languages,
        joinedAt: day("2026-11-01"),
        skills: { create: [{ skill: p.skill, level: p.level }] },
      },
    });
  }

  await prisma.project.deleteMany({ where: { slug: SLUG } });
  const project = await prisma.project.create({
    data: {
      slug: SLUG,
      name: "SERPsupport",
      tagline: "Connections between websites, without the spreadsheets.",
      description:
        "SERPsupport is a platform for building connections between websites. Use a chat functionality to discuss the type of backlinks. Easily approve or reject connections, ensuring high-quality links.",
      stage: "sprint",
      milestoneType: "first_paying_customer",
      milestoneTitle: "10 paying customers",
      milestoneDeadline: day("2027-05-10"),
      chatChannel: "#serpsupport",
      websiteUrl: "https://serpsupport.com/",
      isPublic: true,
      createdAt: at("2026-11-10"),
      memberships: {
        create: people.map((p) => ({ memberId: p.id, isLead: !!p.lead, weeklyHours: 5, joinedAt: at("2026-11-10") })),
      },
    },
  });

  const taskIds = new Map<string, string>();
  let position = 0;
  for (const t of [...openTasks].reverse()) {
    const task = await prisma.task.create({
      data: {
        projectId: project.id,
        title: t.title,
        skills: t.skills,
        languages: t.languages ?? [],
        reporterId: t.reporter,
        ownerId: t.owner,
        priority: t.priority,
        status: t.status,
        dueDate: t.due ? day(t.due) : null,
        position: position,
        // Same-day tasks keep the design's order (newest first).
        createdAt: new Date(at(t.created, 9).getTime() + position * 60_000),
        events: { create: { actorId: t.reporter, text: "created the task", createdAt: new Date(at(t.created, 9).getTime() + position++ * 60_000) } },
      },
    });
    taskIds.set(t.title, task.id);
  }

  for (const [title, reporter, priority, added] of backlog) {
    const task = await prisma.task.create({
      data: {
        projectId: project.id,
        title,
        reporterId: reporter,
        priority,
        inBacklog: true,
        position: position++,
        createdAt: new Date(`${added}:00Z`),
        events: { create: { actorId: reporter, text: "created the task in the backlog", createdAt: new Date(`${added}:00Z`) } },
      },
    });
    taskIds.set(title, task.id);
  }

  for (const [title, reporter, doneBy, h, doneOn] of archived) {
    const task = await prisma.task.create({
      data: {
        projectId: project.id,
        title,
        reporterId: reporter,
        ownerId: doneBy,
        status: "done",
        doneAt: at(doneOn, 16),
        doneById: doneBy,
        archivedAt: at(doneOn, 17),
        position: position++,
        createdAt: at(doneOn, 8),
      },
    });
    taskIds.set(title, task.id);
    // The hours each finished task took, approved by a teammate.
    await prisma.timeLog.create({
      data: {
        projectId: project.id,
        memberId: doneBy,
        skill: people.find((p) => p.id === doneBy)!.skill,
        date: day(doneOn),
        hours: h,
        note: title,
        taskId: task.id,
        skillMultiplier: 1,
        tenureMultiplier: 1,
        points: h,
        status: "approved",
        approvedById: doneBy === "alex" ? "abhises" : "alex",
        createdAt: at(doneOn, 16),
      },
    });
  }

  for (const [date, who, taskTitle, note, h, approved] of hours) {
    await prisma.timeLog.create({
      data: {
        projectId: project.id,
        memberId: who,
        skill: people.find((p) => p.id === who)!.skill,
        date: day(date),
        hours: h,
        note,
        taskId: taskIds.get(taskTitle) ?? null,
        skillMultiplier: 1,
        tenureMultiplier: 1,
        points: h,
        status: approved ? "approved" : "pending",
        createdAt: at(date, 15),
      },
    });
  }

  // The Log tab: what happened, as in the design.
  const log: { actorId: string; area: string; text: string; at: string; itemOwnerId?: string }[] = [
    { actorId: "alex", area: "team", text: "started the project", at: "2026-11-10T09:00" },
    ...people.filter((p) => !p.lead).map((p, i) => ({ actorId: "alex", area: "team", text: `invited **${p.name}** to the team`, at: `2026-11-${String(10 + i * 5).padStart(2, "0")}T10:00` })),
    ...archived.flatMap(([title, reporter, doneBy, h, doneOn]) => [
      { actorId: reporter, area: "tasks", text: `created the task **${title}**`, at: `${doneOn}T08:00` },
      { actorId: doneBy, area: "hours", text: `logged **${h}h** on **${title}**`, at: `${doneOn}T16:00` },
      { actorId: doneBy, area: "tasks", text: `marked **${title}** as done`, at: `${doneOn}T16:01` },
      { actorId: doneBy === "alex" ? "abhises" : "alex", area: "hours", text: `approved **${h}h** from ${people.find((p) => p.id === doneBy)!.name} on **${title}**`, at: `${doneOn}T16:30` },
      { actorId: doneBy, area: "tasks", text: `archived **${title}**`, at: `${doneOn}T17:00` },
    ]),
    ...openTasks.map((t, i) => ({ actorId: t.reporter, area: "tasks", text: `created the task **${t.title}**`, at: `${t.created}T09:${String(30 - i).padStart(2, "0")}` })),
    ...backlog.map(([title, reporter, , added]) => ({ actorId: reporter, area: "backlog", text: `added **${title}** to the backlog`, at: added })),
    { actorId: "abhises", area: "tasks", text: "edited **Translate landing page to German**", at: "2026-12-07T14:00", itemOwnerId: "alex" },
    { actorId: "abhises", area: "tasks", text: "picked up **Approve / reject flow for link requests**", at: "2026-12-08T11:02" },
    { actorId: "abhises", area: "tasks", text: "commented on **Build chat between site owners**", at: "2026-12-08T16:40" },
    { actorId: "abhises", area: "hours", text: "logged **4h** on **Build chat between site owners**", at: "2026-12-08T17:05" },
    { actorId: "alex", area: "backlog", text: "changed the priority of **Dark mode** from Low to Trivial", at: "2026-12-09T09:30" },
    { actorId: "alex", area: "hours", text: "logged **2h** on **Onboarding emails for new websites**", at: "2026-12-09T10:41" },
  ];
  await prisma.projectLog.createMany({
    data: log.map((l) => ({ projectId: project.id, actorId: l.actorId, area: l.area, text: l.text, itemOwnerId: l.itemOwnerId ?? null, createdAt: new Date(`${l.at}:00Z`) })),
  });

  // Experiments, Roadmap, Documents and Feedback tabs, as in the design.
  const experiments = [
    { title: "Email match alerts", belief: "Emailing new matches doubles reply rates", ownerId: "abhises", started: "2026-12-07", status: "running" as const },
    { title: "Free first backlink", belief: "New websites get one free match, so more of them sign up", ownerId: "alex", started: "2026-12-01", status: "running" as const },
    { title: "Reddit launch post", belief: "A post in r/SEO brings 50 sign-ups in a week", ownerId: "alex", started: "2026-11-25", status: "finished" as const, learned: "31 sign-ups in a week" },
  ];
  for (const x of experiments) {
    await prisma.experiment.create({
      data: { projectId: project.id, title: x.title, belief: x.belief, ownerId: x.ownerId, status: x.status, learned: x.learned ?? "", startedOn: day(x.started), createdAt: at(x.started, 10), endedAt: x.status === "finished" ? at("2026-12-02") : null },
    });
  }
  const roadmap = [
    { title: "Sign-up and website matching", column: "now" as const, target: "2026-11", doneAt: at("2026-11-28") },
    { title: "Chat and approve / reject flow", column: "now" as const, target: "2026-12" },
    { title: "Private beta with 20 websites", column: "now" as const, target: "2026-12" },
    { title: "Public launch on Product Hunt", column: "next" as const, target: "2027-01" },
    { title: "Paid plan for power users", column: "next" as const, target: "2027-02" },
    { title: "Agency accounts", column: "later" as const, target: "" },
    { title: "Browser extension", column: "later" as const, target: "" },
  ];
  for (const [i, r] of roadmap.entries()) {
    await prisma.roadmapItem.create({ data: { projectId: project.id, title: r.title, column: r.column, target: r.target, doneAt: r.doneAt ?? null, position: i } });
  }
  const docs = [
    { name: "Pitch deck", type: "Slides", by: "alex", on: "2026-11-20" },
    { name: "Competitor overview", type: "Sheet", by: "alex", on: "2026-11-26" },
    { name: "Brand guidelines", type: "PDF", by: "alex", on: "2026-11-28" },
    { name: "Product requirements (MVP)", type: "Doc", by: "alex", on: "2026-12-02" },
    { name: "API and database notes", type: "Doc", by: "abhises", on: "2026-12-05" },
    { name: "Launch checklist", type: "Doc", by: "alex", on: "2026-12-08" },
  ];
  for (const d of docs) {
    await prisma.projectLink.create({
      data: { projectId: project.id, name: d.name, type: d.type, url: `https://example.com/serpsupport/${d.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, addedById: d.by, createdAt: at(d.on, 11), updatedAt: at(d.on, 11) },
    });
  }
  const feedback = [
    { quote: "Sign-up took under a minute, nice.", source: "Beta user", channel: "Email", on: "2026-12-01", status: "handled" as const },
    { quote: "Can an agency manage several sites in one account?", source: "SEO agency", channel: "Reddit", on: "2026-12-03", status: "new" as const },
    { quote: "Not clear what happens after I accept a match.", source: "Beta user", channel: "Email", on: "2026-12-06", status: "handled" as const },
    { quote: "I would pay for this if I could filter by niche.", source: "Travel blog owner", channel: "Discord", on: "2026-12-08", status: "new" as const },
  ];
  for (const f of feedback) {
    await prisma.feedback.create({ data: { projectId: project.id, quote: f.quote, source: f.source, channel: f.channel, status: f.status, receivedOn: day(f.on), createdAt: at(f.on, 14) } });
  }

  console.log(
    `SERPsupport ready: ${people.length} people, ${openTasks.length} tasks, ${archived.length} archived, ${archived.length + hours.length} hours entries, ` +
      `${experiments.length} experiments, ${roadmap.length} milestones, ${docs.length} documents, ${feedback.length} feedback, ${log.length} log entries.`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
