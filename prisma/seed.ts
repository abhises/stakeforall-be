/**
 * Seed data recreating the example cooperative from the Stakeforall design prototype.
 * Every seeded member can log in with SEED_PASSWORD (see .env.example).
 * Running it again wipes and re-creates everything.
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { hashPassword } from "../src/auth.js";
import type { SkillLevel } from "../src/config/rules.js";
import { prisma } from "../src/db.js";
import { calculatePoints } from "../src/domain/points.js";
import type { ActivityKind, MemberRole } from "../src/generated/prisma/client.js";

// The seed wipes the database first, so it never runs against production.
if (process.env.NODE_ENV === "production") {
  throw new Error("The demo seed wipes the database and is for local development only (NODE_ENV=production)");
}

const SEED_PASSWORD = process.env.SEED_PASSWORD;
if (!SEED_PASSWORD) throw new Error("Set SEED_PASSWORD in .env (see .env.example)");

const now = new Date();
const daysAgo = (n: number) => new Date(now.getTime() - n * 864e5);
const dateOnly = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`);

// Deterministic pseudo-random numbers, so every seed run gives the same data.
let state = 42;
const rand = () => {
  state = (state * 1664525 + 1013904223) % 2 ** 32;
  return state / 2 ** 32;
};

type P = {
  id: string;
  name: string;
  role?: MemberRole;
  headline: string;
  skills: [string, SkillLevel][];
  languages: string[];
  freeHours: number;
  base: number;
  /** Approximate lifetime points to generate history for. */
  target: number;
};

const people: P[] = [
  { id: "john", name: "John Smith", role: "admin", headline: "Growth marketer · SEO and launches", skills: [["Marketing", "senior"], ["SEO", "expert"], ["Copywriting", "skilled"]], languages: ["English", "Finnish"], freeHours: 1, base: 0, target: 1840 },
  { id: "mikko", name: "Mikko Korhonen", headline: "Full-stack developer", skills: [["Frontend development", "senior"], ["Backend development", "senior"], ["DevOps & cloud", "skilled"]], languages: ["Finnish", "English", "Swedish"], freeHours: 6, base: 4, target: 1320 },
  { id: "emma", name: "Emma Heikkinen", headline: "Product designer", skills: [["UI design", "expert"], ["UX research", "senior"], ["Brand & identity", "senior"]], languages: ["Finnish", "English"], freeHours: 4, base: 6, target: 1610 },
  { id: "kai", name: "Kai Lindqvist", headline: "B2B sales", skills: [["Sales", "senior"], ["Business development", "skilled"]], languages: ["Swedish", "Finnish", "English"], freeHours: 7, base: 2, target: 640 },
  { id: "oskar", name: "Oskar Lehto", headline: "Backend developer", skills: [["Backend development", "expert"], ["Data engineering", "senior"]], languages: ["Finnish", "English"], freeHours: 5, base: 8, target: 1490 },
  { id: "sanna", name: "Sanna Juvonen", headline: "Writer and content strategist", skills: [["Copywriting", "expert"], ["Content creation", "senior"], ["Translation & localization", "skilled"]], languages: ["Finnish", "English", "German"], freeHours: 2, base: 3, target: 980 },
  { id: "ravi", name: "Ravi Nair", headline: "Performance marketer", skills: [["Performance marketing", "senior"], ["Marketing", "skilled"]], languages: ["English", "Hindi"], freeHours: 5, base: 1, target: 720 },
  { id: "julia", name: "Julia Lind", headline: "Junior developer", skills: [["Frontend development", "starter"]], languages: ["Swedish", "English"], freeHours: 4, base: 0, target: 410 },
  { id: "sara", name: "Sara Rautio", headline: "Copywriter", skills: [["Copywriting", "skilled"], ["SEO", "starter"]], languages: ["Finnish", "English"], freeHours: 5, base: 0, target: 350 },
  { id: "tomas", name: "Tomas Peters", headline: "Marketer · social and email", skills: [["Social media", "skilled"], ["Email marketing", "skilled"]], languages: ["Dutch", "English"], freeHours: 5, base: 0, target: 530 },
  { id: "paula", name: "Paula Kask", headline: "Sales and partnerships", skills: [["Sales", "skilled"], ["Business development", "skilled"]], languages: ["Estonian", "English", "Finnish"], freeHours: 2, base: 0, target: 590 },
  { id: "maria", name: "Maria Virta", headline: "Developer · payments and QA", skills: [["Backend development", "skilled"], ["QA & testing", "senior"]], languages: ["Finnish", "English"], freeHours: 3, base: 0, target: 760 },
  { id: "timo", name: "Timo Mäkinen", headline: "Developer", skills: [["Mobile development", "skilled"]], languages: ["Finnish", "English"], freeHours: 0, base: 0, target: 480 },
  { id: "noor", name: "Noor Rahimi", headline: "Finance and pricing", skills: [["Accounting", "skilled"], ["Fundraising", "skilled"]], languages: ["Dari", "English", "Finnish"], freeHours: 0, base: 0, target: 620 },
  { id: "lena", name: "Lena Berg", role: "observer", headline: "Partner programme contact", skills: [], languages: ["Finnish", "Swedish", "English"], freeHours: 0, base: 0, target: 0 },
];

const startups = [
  { id: "kettlebase", name: "Kettlebase", tagline: "Comparison pages and feeds for small kitchenware shops.", stage: "sprint" as const, lead: "mikko", team: ["john", "mikko", "emma", "oskar", "ravi", "julia", "timo"], milestoneType: "signups" as const, milestoneTitle: "50 shops live on the feed", budget: 1500, profit: 0, broughtIn: false, ageDays: 210 },
  { id: "pebblepay", name: "Pebblepay", tagline: "Pay-by-link for market stalls and pop-up shops.", stage: "sprint" as const, lead: "emma", team: ["john", "emma", "sanna", "tomas", "maria"], milestoneType: "signups" as const, milestoneTitle: "1,000 waitlist signups", budget: 800, profit: 0, broughtIn: false, ageDays: 150 },
  { id: "tidewell", name: "Tidewell", tagline: "Websites and new income streams for small creators.", stage: "vote" as const, lead: "kai", team: ["john", "emma", "kai", "timo", "noor"], milestoneType: "first_paying_customer" as const, milestoneTitle: "First paying client", budget: 0, profit: 0, broughtIn: false, ageDays: 70 },
  { id: "northlane", name: "Northlane", tagline: "Booking and payments for amateur sports clubs.", stage: "company" as const, lead: "oskar", team: ["john", "oskar", "emma", "sanna", "tomas", "paula", "maria", "noor"], milestoneType: "first_paying_customer" as const, milestoneTitle: "First paying customer", budget: 4200, profit: 2400, broughtIn: false, ageDays: 230 },
  { id: "brightbox", name: "Brightbox", tagline: "Subscription boxes for indie board-game makers.", stage: "sprint" as const, lead: "ravi", team: ["ravi", "tomas", "paula"], milestoneType: "working_prototype" as const, milestoneTitle: "Checkout working end to end", budget: 0, profit: 0, broughtIn: true, ageDays: 20 },
  { id: "wordwise", name: "Wordwise", tagline: "Plain-language rewrites of public-sector forms.", stage: "sprint" as const, lead: "sanna", team: ["sanna", "sara", "noor"], milestoneType: "working_prototype" as const, milestoneTitle: "Rewrite tool used on 10 real forms", budget: 0, profit: 0, broughtIn: true, ageDays: 25 },
];

const NOTES = ["Landing page copy", "Customer interviews", "Pricing research", "Sprint planning", "Bug fixes", "Outreach emails", "Design review", "Analytics setup", "Onboarding flow", "Partner calls", "Content plan", "Feature build"];

async function wipe() {
  await prisma.$transaction([
    prisma.rolePermission.deleteMany(),
    prisma.documentSignature.deleteMany(),
    prisma.document.deleteMany(),
    prisma.toolSeat.deleteMany(),
    prisma.tool.deleteMany(),
    prisma.offerRequest.deleteMany(),
    prisma.marketplaceOffer.deleteMany(),
    prisma.eventRsvp.deleteMany(),
    prisma.event.deleteMany(),
    prisma.openRole.deleteMany(),
    prisma.feedback.deleteMany(),
    prisma.experiment.deleteMany(),
    prisma.roadmapItem.deleteMany(),
    prisma.milestoneProof.deleteMany(),
    prisma.activity.deleteMany(),
    prisma.kudosPlusOne.deleteMany(),
    prisma.kudos.deleteMany(),
    prisma.helpRequest.deleteMany(),
    prisma.proposalVote.deleteMany(),
    prisma.proposal.deleteMany(),
    prisma.pitchComment.deleteMany(),
    prisma.pitchInterest.deleteMany(),
    prisma.pitchVote.deleteMany(),
    prisma.pitch.deleteMany(),
    prisma.continuationVote.deleteMany(),
    prisma.peerReview.deleteMany(),
    prisma.expense.deleteMany(),
    prisma.timeLog.deleteMany(),
    prisma.task.deleteMany(),
    prisma.projectMembership.deleteMany(),
    prisma.project.deleteMany(),
    prisma.session.deleteMany(),
    prisma.memberSkill.deleteMany(),
    prisma.member.deleteMany(),
    prisma.application.deleteMany(),
  ]);
}

async function main() {
  await wipe();
  const passwordHash = await hashPassword(SEED_PASSWORD!);

  for (const p of people) {
    await prisma.member.create({
      data: {
        id: p.id,
        name: p.name,
        email: `${p.id}@stakeforall.test`,
        passwordHash,
        role: p.role ?? "member",
        headline: p.headline,
        languages: p.languages,
        freeHours: p.freeHours,
        baseActiveMonths: p.base,
        joinedAt: daysAgo(240),
        skills: { create: p.skills.map(([skill, level]) => ({ skill, level })) },
      },
    });
  }

  for (const s of startups) {
    await prisma.project.create({
      data: {
        id: s.id,
        slug: s.id,
        name: s.name,
        tagline: s.tagline,
        stage: s.stage,
        milestoneType: s.milestoneType,
        milestoneTitle: s.milestoneTitle,
        milestoneDeadline: s.stage === "vote" ? new Date(Date.UTC(now.getUTCFullYear(), 10, 30)) : daysAgo(-30),
        voteClosesAt: s.stage === "vote" ? daysAgo(-6) : null,
        broughtIn: s.broughtIn,
        chatChannel: `#${s.id}`,
        budgetCents: s.budget * 100,
        lastMonthProfitCents: s.profit * 100,
        createdAt: daysAgo(s.ageDays),
        memberships: {
          create: s.team.map((memberId) => ({
            memberId,
            isLead: memberId === s.lead,
            weeklyHours: memberId === "kai" ? 8 : memberId === "john" ? 6 : 5,
            joinedAt: daysAgo(s.ageDays - 5),
          })),
        },
      },
    });
  }

  // Time-log history: approved entries across each member's startups until they reach their target points.
  for (const p of people) {
    if (p.target === 0) continue;
    const mine = startups.filter((s) => s.team.includes(p.id));
    let total = 0;
    while (total < p.target - 3) {
      const s = mine[Math.floor(rand() * mine.length)]!;
      const [skill, level] = p.skills[Math.floor(rand() * p.skills.length)]!;
      const hours = 2 + Math.floor(rand() * 4);
      const date = dateOnly(daysAgo(3 + Math.floor(rand() * Math.min(200, s.ageDays - 6))));
      const calc = calculatePoints(hours, level, p.base);
      total += calc.points;
      await prisma.timeLog.create({
        data: {
          projectId: s.id,
          memberId: p.id,
          skill,
          date,
          hours,
          note: NOTES[Math.floor(rand() * NOTES.length)]!,
          skillMultiplier: calc.skillMultiplier,
          tenureMultiplier: calc.tenureMultiplier,
          points: calc.points,
          status: "approved",
          approvedById: p.id === s.lead ? null : s.lead,
          createdAt: date,
        },
      });
    }
  }

  // A few pending entries for leads to approve.
  for (const [memberId, projectId, hours, note, skill] of [
    ["tomas", "pebblepay", 3, "Waitlist email sequence", "Email marketing"],
    ["julia", "kettlebase", 4, "Comparison table component", "Frontend development"],
    ["timo", "tidewell", 2, "Creator dashboard prototype", "Mobile development"],
  ] as const) {
    const p = people.find((x) => x.id === memberId)!;
    const level = p.skills.find(([s]) => s === skill)![1];
    const calc = calculatePoints(hours, level, p.base);
    await prisma.timeLog.create({
      data: { projectId, memberId, skill, date: dateOnly(daysAgo(1)), hours, note, ...calc, status: "pending" },
    });
  }

  // Tidewell's sprint-1 milestone tasks.
  await prisma.task.createMany({
    data: [
      { projectId: "tidewell", title: "Service packages defined", ownerId: "john", status: "done", position: 0 },
      { projectId: "tidewell", title: "Landing page live", ownerId: "emma", status: "done", position: 1 },
      { projectId: "tidewell", title: "20 outreach calls", ownerId: "kai", status: "done", position: 2 },
      { projectId: "tidewell", title: "First client pilot signed", ownerId: "kai", status: "missed", position: 3 },
      { projectId: "kettlebase", title: "Feed import for 3 shop platforms", ownerId: "mikko", status: "done", position: 0 },
      { projectId: "kettlebase", title: "SEO plan for 50 product pages", ownerId: "john", status: "done", position: 1 },
      { projectId: "kettlebase", title: "Comparison pages designed", ownerId: "emma", status: "todo", position: 2 },
      { projectId: "kettlebase", title: "Onboard 50 shops", ownerId: "ravi", status: "todo", position: 3 },
      { projectId: "pebblepay", title: "Payment flow tested with 5 users", ownerId: "maria", status: "done", position: 0 },
      { projectId: "pebblepay", title: "Waitlist page in Finnish and English", ownerId: "sanna", status: "done", position: 1 },
      { projectId: "pebblepay", title: "Market-stall outreach", ownerId: "tomas", status: "todo", position: 2 },
    ],
  });

  await prisma.continuationVote.createMany({
    data: [
      { projectId: "tidewell", memberId: "kai", continue: true },
      { projectId: "tidewell", memberId: "noor", continue: true },
      { projectId: "tidewell", memberId: "oskar", continue: false },
    ],
  });

  await prisma.expense.createMany({
    data: [
      { projectId: "kettlebase", memberId: "john", title: "Domain renewal", receiptName: "domain-invoice.pdf", amountCents: 1800, status: "paid", decidedById: "mikko", date: dateOnly(daysAgo(6)) },
      { projectId: "northlane", memberId: "john", title: "Printing flyers for a club fair", receiptName: "print-receipt.jpg", amountCents: 6400, status: "approved", decidedById: "oskar", date: dateOnly(daysAgo(14)) },
      { projectId: "pebblepay", memberId: "john", title: "Coffee for 5 user interviews", receiptName: "cafe-receipt.jpg", amountCents: 2700, status: "waiting", date: dateOnly(daysAgo(2)) },
      { projectId: "northlane", memberId: "paula", title: "Train tickets to a club fair in Tampere", receiptName: "vr-ticket.pdf", amountCents: 4600, status: "waiting", date: dateOnly(daysAgo(3)) },
      { projectId: "wordwise", memberId: "sara", title: "Stock photos for the landing page", receiptName: "photos-invoice.pdf", amountCents: 3500, status: "waiting", date: dateOnly(daysAgo(5)) },
    ],
  });

  // Pitch board.
  const pitches = [
    { id: "tutorloop", title: "Tutorloop", summary: "Peer tutoring for adults learning Finnish, matched by level and schedule.", needs: ["Development", "Writing"], by: "kai", days: 14, voters: 12, interested: [["kai", "Sales"], ["sanna", "Copywriting"], ["mikko", "Frontend development"], ["timo", "Mobile development"], ["ravi", "Marketing"]] },
    { id: "shiftswap", title: "Shiftswap", summary: "Restaurant staff swap shifts without the WhatsApp chaos. Managers approve in one tap.", needs: ["Development", "Design"], by: "tomas", days: 3, voters: 10, interested: [["tomas", "Social media"], ["julia", "Frontend development"], ["maria", "Backend development"], ["sara", "Copywriting"]] },
    { id: "lunchbox", title: "Lunchbox", summary: "Office lunch subscriptions from small local kitchens, delivered on fixed days.", needs: ["Sales", "Development", "Marketing"], by: "paula", days: 7, voters: 8, interested: [["paula", "Sales"], ["noor", "Accounting"]] },
    { id: "repairly", title: "Repairly", summary: "Find a nearby repair shop for a broken appliance instead of buying a new one.", needs: ["Design", "Marketing"], by: "noor", days: 2, voters: 6, interested: [["noor", "Fundraising"], ["emma", "UI design"], ["sanna", "Content creation"]] },
    { id: "gearshare", title: "Gearshare", summary: "Borrow outdoor gear from neighbours for a weekend instead of buying it.", needs: ["Design", "Development", "Marketing"], by: "julia", days: 5, voters: 3, interested: [["julia", "Frontend development"]] },
  ] as const;
  const voterPool = people.filter((p) => p.role !== "observer").map((p) => p.id);
  for (const pt of pitches) {
    await prisma.pitch.create({
      data: {
        id: pt.id,
        title: pt.title,
        summary: pt.summary,
        body: `${pt.summary}\n\nWhy now: small teams can ship a first version in one 6-month sprint and test it with real customers.\n\nFirst milestone idea: a working prototype used by 10 real people.`,
        needs: [...pt.needs],
        pitchedById: pt.by,
        createdAt: daysAgo(pt.days),
        votes: { create: voterPool.slice(0, pt.voters).map((memberId) => ({ memberId })) },
        interests: { create: pt.interested.map(([memberId, skill]) => ({ memberId, skill })) },
      },
    });
  }
  await prisma.pitchComment.createMany({
    data: [
      { pitchId: "tutorloop", memberId: "sanna", body: "I can write the first lesson plans in Finnish and English." },
      { pitchId: "tutorloop", memberId: "noor", body: "Worth checking which adult-education grants cover this." },
      { pitchId: "tutorloop", memberId: "kai", body: "Two language schools already said they'd pilot it." },
      { pitchId: "shiftswap", memberId: "maria", body: "Shift data could come straight from the scheduling exports most places already use." },
      { pitchId: "repairly", memberId: "emma", body: "Love this. Happy to sketch the search flow." },
    ],
  });

  // Proposals.
  const proposals = [
    { title: "Count review work as hours", body: "Peer reviews take real time. Proposal: reviews you write count as logged hours, capped at 2 h a month.", by: "emma", closes: -8, votes: [["emma", true], ["john", true], ["mikko", true], ["oskar", true], ["sanna", true], ["maria", true], ["julia", false], ["timo", false], ["paula", true]] },
    { title: "Tenure step every 4 months instead of 6", body: "New members wait a long time before tenure counts. A shorter step rewards people who stay through the hard first months.", by: "kai", closes: -16, votes: [["kai", true], ["julia", true], ["sara", true], ["tomas", true], ["oskar", false], ["emma", false], ["mikko", false], ["noor", false]] },
    { title: "Allow observers from partner programmes", body: "Partner programmes can send one observer who sees the pitch board and activity, without voting or a stake.", by: "john", closes: 30, votes: [["john", true], ["emma", true], ["oskar", true], ["mikko", true], ["kai", false]] },
  ] as const;
  for (const pr of proposals) {
    await prisma.proposal.create({
      data: {
        title: pr.title,
        body: pr.body,
        createdById: pr.by,
        closesAt: daysAgo(pr.closes),
        createdAt: daysAgo(Math.max(pr.closes, 0) + 10),
        votes: { create: pr.votes.map(([memberId, inFavour]) => ({ memberId, inFavour })) },
      },
    });
  }

  // Help requests.
  await prisma.helpRequest.createMany({
    data: [
      { projectId: "wordwise", skill: "Marketing", title: "Quick SEO check of our landing page before the pitch", hours: 2, askedById: "sanna", createdAt: daysAgo(0) },
      { projectId: "kettlebase", skill: "Design", title: "Six simple product icons for the comparison pages", hours: 2, askedById: "mikko", createdAt: daysAgo(0) },
      { projectId: "northlane", skill: "Development", title: "Review our payment webhook code before launch", hours: 3, askedById: "oskar", helperId: "maria", status: "helping", createdAt: daysAgo(1) },
      { projectId: "pebblepay", skill: "Writing", title: "Proofread the Finnish waitlist email", hours: 1, askedById: "emma", createdAt: daysAgo(1) },
      { projectId: "tidewell", skill: "Finance", title: "Sanity-check our service package pricing", hours: 2, askedById: "kai", createdAt: daysAgo(2) },
    ],
  });

  // Kudos.
  const kudos = [
    ["emma", "mikko", "Fixed the comparison table bug at 11pm so we could demo the next morning.", "Team player", 0, 6],
    ["julia", "mikko", "Explained how our feed import works in 20 minutes. Finally get it.", "Taught me something", 1, 3],
    ["oskar", "paula", "Closed two more clubs this week. Northlane is growing because of you.", "Great work", 2, 9],
    ["kai", "john", "The outreach email sequence got us 4 calls in a week.", "Great work", 3, 5],
    ["sara", "sanna", "Your edits made my product copy twice as good.", "Helpful", 4, 2],
    ["maria", "oskar", "Best code reviews on the platform.", "Taught me something", 7, 7],
  ] as const;
  for (const [from, to, message, tag, days, plus] of kudos) {
    await prisma.kudos.create({
      data: {
        fromId: from,
        toId: to,
        message,
        tag,
        createdAt: daysAgo(days),
        plusOnes: { create: voterPool.filter((m) => m !== from && m !== to).slice(0, plus).map((memberId) => ({ memberId })) },
      },
    });
  }

  await prisma.application.createMany({
    data: [
      { kind: "member", name: "Anna Holm", email: "anna.holm@example.com", skills: ["Design", "UX research"], hoursPerWeek: "10–20 hours", createdAt: daysAgo(2) },
      { kind: "startup", name: "Daan Vermeer", email: "daan.vermeer@example.com", skills: ["Development"], hoursPerWeek: "Full-time", idea: "Route planner for bike couriers. Live, no revenue yet, I need sales and marketing.", createdAt: daysAgo(3) },
      { kind: "member", name: "Leo Saari", email: "leo.saari@example.com", skills: ["Sales", "Business development"], hoursPerWeek: "5–10 hours", createdAt: daysAgo(4) },
      { kind: "member", name: "Mira Paulsen", email: "mira.paulsen@example.com", skills: ["Finance", "Accounting"], hoursPerWeek: "5–10 hours", createdAt: daysAgo(6) },
    ],
  });

  await seedExtras();

  const activity: [ActivityKind, string, number, string?, string?, string?][] = [
    ["member", "Anna Holm applied to join as a designer.", 0, "/admin/applications", "Review"],
    ["milestone", "Pebblepay passed 400 waitlist signups on the way to its 1,000 milestone.", 1, "/projects/pebblepay", "Open", "emma"],
    ["vote", 'Proposal "Tenure step every 4 months instead of 6" is open for voting.', 1, "/community?tab=proposals", "Vote", "kai"],
    ["startup", "Tutorloop reached 5 interested people on the pitch board.", 2, "/pitches/tutorloop", "View"],
    ["vote", 'Tidewell missed its "First paying client" milestone. Members vote on what happens next.', 3, "/projects/tidewell", "Vote"],
    ["member", "Tomas Peters joined Brightbox as a marketer.", 4, "/members", "Profile", "tomas"],
    ["milestone", 'Northlane hit "First paying customer" and earned the shared budget.', 7, "/projects/northlane", "Open", "oskar"],
    ["startup", "Northlane became its own company, Northlane Oy, under the umbrella.", 30, "/projects/northlane", "Open", "oskar"],
    ["member", "Lena Berg joined as an observer from a partner programme.", 32, "/members", "Profile", "lena"],
  ];
  for (const [kind, text, days, href, linkLabel, actorId] of activity) {
    await prisma.activity.create({ data: { kind, text, href, linkLabel, actorId, createdAt: daysAgo(days) } });
  }

  const totals = await prisma.timeLog.groupBy({ by: ["memberId"], where: { status: "approved" }, _sum: { points: true } });
  console.log(
    `Seeded ${people.length} members, ${startups.length} startups, ${pitches.length} pitches. Points:`,
    totals.map((t) => `${t.memberId} ${Math.round(t._sum.points ?? 0)}`).join(", "),
  );
}

/** Workspace, proofs, events, marketplace, tools and documents. */
async function seedExtras() {
  // Partner impact numbers: who was unemployed when joining, who found paid work since.
  await prisma.member.updateMany({ where: { id: { in: ["kai", "julia", "sara", "tomas", "paula", "maria", "timo", "noor", "ravi"] } }, data: { unemployedAtJoin: true } });
  await prisma.member.update({ where: { id: "julia" }, data: { foundWorkAt: daysAgo(20) } });
  await prisma.member.update({ where: { id: "sara" }, data: { foundWorkAt: daysAgo(45) } });
  await prisma.member.update({ where: { id: "timo" }, data: { foundWorkAt: daysAgo(70) } });
  await prisma.member.update({ where: { id: "lena" }, data: { monthlyReport: true } });

  const code = process.env.SEED_INVESTOR_CODE;
  const codeHash = code ? createHash("sha256").update(code).digest("hex") : null;
  await prisma.project.update({
    where: { id: "kettlebase" },
    data: {
      tagline: "Price comparison for kitchen and home products, so you never overpay for a mixer again.",
      description: "Kitchen gear prices swing wildly between shops. Kettlebase pulls product feeds from retailers and shows the best price, the price history and honest specs side by side.\n\nWe earn through affiliate links, so it stays free for shoppers.",
      nextMilestone: "1,000 monthly visitors",
      sprintNumber: 2,
      investorCodeHash: codeHash,
    },
  });
  await prisma.project.update({
    where: { id: "northlane" },
    data: {
      description: "Amateur sports clubs still take bookings by WhatsApp and payments by bank transfer. Northlane gives them one booking page with payments built in.\n\nClubs pay a small monthly fee. Northlane Oy was founded under the Stakeforall umbrella.",
      nextMilestone: "25 paying clubs",
      investorCodeHash: codeHash,
    },
  });
  await prisma.project.update({ where: { id: "pebblepay" }, data: { description: "Pebblepay lets market stalls and pop-up shops take payments with a link instead of a card terminal.", nextMilestone: "First 20 paying stalls" } });
  await prisma.project.update({ where: { id: "tidewell" }, data: { isPublic: false } });
  await prisma.project.update({ where: { id: "wordwise" }, data: { isPublic: false } });

  await prisma.milestoneProof.createMany({
    data: [
      { projectId: "northlane", sprintNumber: 1, milestone: "First paying customer", kind: "Invoice or receipt", note: "First club paid for the season.", sentById: "oskar", status: "confirmed", createdAt: daysAgo(60), decidedAt: daysAgo(58) },
      { projectId: "kettlebase", sprintNumber: 1, milestone: "Working prototype", kind: "Screenshot", url: "https://example.com/kettlebase-prototype.png", note: "Prototype with live feeds from 3 retailers.", sentById: "mikko", status: "confirmed", createdAt: daysAgo(33), decidedAt: daysAgo(33) },
      { projectId: "northlane", sprintNumber: 2, milestone: "Self-serve checkout live", kind: "Link to live product", url: "https://example.com/northlane/clubs", note: "Checkout is live at the clubs page. 3 clubs paid through it this week.", sentById: "oskar", createdAt: daysAgo(2) },
      { projectId: "pebblepay", sprintNumber: 1, milestone: "1,000 waitlist signups", kind: "Signup export", note: "Progress check only: 412 signups so far, not the full milestone yet.", sentById: "emma", createdAt: daysAgo(3) },
    ],
  });

  await prisma.roadmapItem.createMany({
    data: [
      { projectId: "kettlebase", title: "Affiliate links tracked on every product", column: "now", ownerId: "ravi", isPublic: true, position: 0 },
      { projectId: "kettlebase", title: "SEO pages for top 50 products", column: "now", ownerId: "john", isPublic: true, position: 1 },
      { projectId: "kettlebase", title: "Price drop alerts by email", column: "next", ownerId: "mikko", isPublic: true, position: 0 },
      { projectId: "kettlebase", title: "Two more retailers", column: "next", ownerId: "john", position: 1 },
      { projectId: "kettlebase", title: "Mobile app", column: "later", ownerId: "julia", position: 0 },
      { projectId: "northlane", title: "Season passes", column: "now", ownerId: "oskar", isPublic: true, position: 0 },
      { projectId: "northlane", title: "Club fair outreach in Tampere", column: "next", ownerId: "paula", isPublic: true, position: 0 },
    ],
  });
  await prisma.experiment.createMany({
    data: [
      { projectId: "kettlebase", title: "Comparison tables beat product lists", belief: "Shoppers click more when products sit side by side.", test: "A/B test on 3 category pages for 2 weeks.", success: "+20% clicks to retailers", status: "worked", learned: "Tables got +31% clicks. Rolled out to all categories.", ownerId: "emma", createdAt: daysAgo(40), endedAt: daysAgo(26) },
      { projectId: "kettlebase", title: "Price history builds trust", belief: "A 90-day price chart makes people buy now.", test: "Show the chart on half the product pages.", success: "+10% affiliate sales", ownerId: "mikko", createdAt: daysAgo(6) },
    ],
  });
  await prisma.feedback.createMany({
    data: [
      { projectId: "kettlebase", quote: "I want an alert when the KitchenAid drops below €400.", source: "Shopper", channel: "Email", tag: "Alerts", createdAt: daysAgo(2) },
      { projectId: "kettlebase", quote: "Prices on two products were a week old.", source: "Shopper", channel: "Contact form", tag: "Data quality", status: "task_created", createdAt: daysAgo(4) },
      { projectId: "kettlebase", quote: "Would love the same for garden tools.", source: "Shopper", channel: "Survey", tag: "New category", createdAt: daysAgo(7) },
    ],
  });
  await prisma.openRole.createMany({
    data: [
      { projectId: "kettlebase", title: "Partnerships lead", detail: "Sign up more retailers", hoursPerWeek: "5–10 h/wk" },
      { projectId: "kettlebase", title: "Data person", detail: "Price history and alerts", hoursPerWeek: "5 h/wk" },
      { projectId: "northlane", title: "Club success manager", detail: "Help new clubs set up their booking page", hoursPerWeek: "5 h/wk" },
    ],
  });

  // Events, at Helsinki times (UTC+2 in winter).
  const at = (days: number, hour: number, minute = 0) => {
    const d = daysAgo(-days);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour - 2, minute));
  };
  const events = [
    { title: "Point system Q&A", kind: "online", description: "Ask anything about hours, skill levels and tenure before the vote on review hours closes.", location: "Discord stage", s: [4, 18], e: [4, 19], host: "john", linkHref: "/community?tab=proposals", linkLabel: "Related proposal", going: ["emma", "mikko", "kai", "oskar", "sanna", "julia", "sara", "tomas", "paula"] },
    { title: "Pricing your first product", kind: "workshop", description: "How to set a first price, test it and change it without losing customers. With real numbers from Northlane.", location: "Online", s: [8, 13], e: [8, 15], host: "noor", linkHref: "/projects/northlane", linkLabel: "Northlane's pricing experiments", going: ["john", "paula", "sanna", "ravi", "maria", "kai"], remind: ["john"] },
    { title: "Tampere members meetup", kind: "meetup", description: "Pizza, demos and new pitches with the Tampere members.", location: "Tampere city centre", s: [11, 18], e: [11, 20], host: "oskar", going: ["oskar", "maria", "paula"] },
    { title: "Demo day: sprint 2", kind: "demo_day", description: "Kettlebase and Pebblepay show what they built this sprint. Every member votes on the best demo.", location: "Helsinki city centre and Discord", s: [14, 17], e: [14, 19, 30], host: "emma", linkHref: "/projects/kettlebase", linkLabel: "See what Kettlebase is building", going: ["mikko", "julia", "sara", "emma", "oskar", "noor", "ravi", "timo", "tomas", "sanna", "kai"] },
    { title: "Landing pages that convert", kind: "workshop", description: "Writing a landing page that gets signups, with before-and-after examples from our startups.", location: "Online", s: [35, 17], e: [35, 18, 30], host: "john", going: ["sara", "tomas", "ravi", "sanna"] },
    { title: "Demo day: sprint 1", kind: "demo_day", description: "Northlane showed its first paying club; Kettlebase its working prototype.", location: "Helsinki city centre and Discord", s: [-42, 17], e: [-42, 19], host: "emma", going: ["john", "mikko", "oskar", "emma", "sanna", "paula", "maria"] },
  ] as const;
  for (const ev of events) {
    const remind: readonly string[] = "remind" in ev ? ev.remind : [];
    await prisma.event.create({
      data: {
        title: ev.title,
        kind: ev.kind,
        description: ev.description,
        location: ev.location,
        startsAt: at(ev.s[0], ev.s[1], ev.s[2] ?? 0),
        endsAt: at(ev.e[0], ev.e[1], ev.e[2] ?? 0),
        hostId: ev.host,
        linkHref: "linkHref" in ev ? ev.linkHref : null,
        linkLabel: "linkLabel" in ev ? ev.linkLabel : null,
        rsvps: { create: ev.going.map((memberId) => ({ memberId, remind: remind.includes(memberId) })) },
      },
    });
  }

  await prisma.marketplaceOffer.createMany({
    data: [
      { projectId: "northlane", title: "Book a venue for meetups", description: "Free court and room bookings at partner clubs for Stakeforall events.", price: "Free for members", offeredById: "oskar" },
      { projectId: "kettlebase", title: "Product price data feed", description: "Daily prices from 3 retailers as a simple API, for any startup that needs product data.", price: "€0 for co-op startups", offeredById: "mikko" },
      { projectId: "pebblepay", title: "Split team costs", description: "Split shared costs inside a team, like a meetup dinner or a shared tool.", price: "Free beta access", offeredById: "emma" },
      { projectId: "tidewell", title: "Website for your startup", description: "A simple landing page built and live within a week.", price: "50% off: €450", offeredById: "kai" },
    ],
  });

  const tools = [
    { name: "Figma", category: "design", description: "Design files and prototypes for every startup.", plan: "3 shared editor seats" },
    { name: "Canva", category: "design", description: "Social posts, decks and quick graphics.", plan: "Team plan · unlimited members", openToAll: true },
    { name: "GitHub", category: "build", description: "Code, reviews and issues for all repos.", plan: "Team plan · 20 seats" },
    { name: "Vercel", category: "build", description: "Hosting for websites and web apps.", plan: "Pro plan · 6 projects" },
    { name: "Semrush", category: "grow", description: "Keyword research and site audits.", plan: "1 shared seat · book a slot" },
    { name: "Google Workspace", category: "run", description: "Email and docs on each startup domain.", plan: "Accounts per startup", openToAll: true },
    { name: "Notion", category: "run", description: "Wikis, specs and meeting notes.", plan: "Team plan · all members", openToAll: true },
    { name: "Mailchimp", category: "grow", description: "Newsletters and launch emails.", plan: "Standard plan · 4 audiences" },
  ] as const;
  for (const t of tools) await prisma.tool.create({ data: { ...t } });
  const toolId = async (name: string) => (await prisma.tool.findUniqueOrThrow({ where: { name } })).id;
  await prisma.toolSeat.createMany({
    data: [
      { toolId: await toolId("Figma"), memberId: "john", status: "granted" },
      { toolId: await toolId("Figma"), memberId: "emma", status: "granted" },
      { toolId: await toolId("GitHub"), memberId: "john", status: "granted" },
      { toolId: await toolId("GitHub"), memberId: "mikko", status: "granted" },
      { toolId: await toolId("GitHub"), memberId: "oskar", status: "granted" },
      { toolId: await toolId("Semrush"), memberId: "sara", status: "requested" },
    ],
  });

  const docs = [
    { title: "Partner agreement", subtitle: "v1.2 · applies to all your work on the platform", projectId: null, requiresSignature: true, body: "PARTNER AGREEMENT (v1.2)\n\n1. You work on Stakeforall startups as an independent partner, invoicing through your own company.\n2. Your hours earn points: hours × skill × tenure.\n3. Profit is shared 40% to the team, 30% to all members by lifetime points and 30% to growth.\n4. You keep your points when you leave." },
    { title: "Point system rules", subtitle: "v0.3 proposal · for reading", projectId: null, requiresSignature: false, body: "POINT SYSTEM RULES (v0.3, proposal)\n\nPoints = hours × skill (×1.0–2.0, peer-reviewed) × tenure (×1.0–1.5, +0.1 every 6 active months).\nAn active month has at least 21.67 approved hours.\nOnly hours approved by the project lead count." },
    { title: "Privacy and data processing", subtitle: "How we use your profile and time log", projectId: null, requiresSignature: true, body: "PRIVACY AND DATA PROCESSING\n\nWe store your profile, skills and time log to calculate points and payouts. Partners only ever see anonymised totals." },
    { title: "IP assignment · Kettlebase", subtitle: "Moves your work on Kettlebase into its company", projectId: "kettlebase", requiresSignature: true, body: "IP ASSIGNMENT\n\nWork you do for Kettlebase belongs to Kettlebase, in exchange for your points and profit share." },
    { title: "Partner addendum · Pebblepay", subtitle: "Team terms for the first sprint", projectId: "pebblepay", requiresSignature: true, body: "PARTNER ADDENDUM\n\nTeam terms for Pebblepay's first 6-month sprint." },
    { title: "Northlane Oy · shareholder summary", subtitle: "Who owns the company and how profit flows", projectId: "northlane", requiresSignature: false, forInvestors: true, body: "NORTHLANE OY · SHAREHOLDER SUMMARY\n\n40% team (by points), 30% Stakeforall members (by lifetime points), 30% growth fund." },
    { title: "Northlane · monthly numbers", subtitle: "Revenue, costs and paying clubs", projectId: "northlane", requiresSignature: false, forInvestors: true, body: "NORTHLANE · MONTHLY NUMBERS\n\nProfit last month: €2,400. Paying clubs: 14." },
  ];
  for (const d of docs) await prisma.document.create({ data: d });
  // Everyone signed the platform documents when they joined.
  const signable = await prisma.document.findMany({ where: { projectId: null, requiresSignature: true } });
  const all = await prisma.member.findMany({ select: { id: true } });
  await prisma.documentSignature.createMany({
    data: signable.flatMap((d) => all.map((m) => ({ documentId: d.id, memberId: m.id, signedAt: new Date(Date.UTC(2026, 5, 12)) }))),
  });
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
