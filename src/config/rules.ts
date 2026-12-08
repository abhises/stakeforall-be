/**
 * The StakeForAll rules in one place. Several are marked "proposal, open for discussion",
 * so they are kept as data. Enums come from the Prisma schema.
 */
import { MilestoneType, ProjectStage, SkillLevel } from "../generated/prisma/enums.js";

export { MilestoneType, ProjectStage, SkillLevel };

/**
 * 1 hour = 1 point. Every hour of every person counts the same, so skill level
 * no longer changes points: levels stay as peer-reviewed labels only.
 */
export const SKILL_LEVELS: Record<SkillLevel, { label: string; who: string; multiplier: number }> = {
  starter: { label: "Starter", who: "Learning, first real projects", multiplier: 1.0 },
  skilled: { label: "Skilled", who: "Works independently", multiplier: 1.0 },
  senior: { label: "Senior", who: "Leads work, mentors others", multiplier: 1.0 },
  expert: { label: "Expert", who: "Rare skill, proven results", multiplier: 1.0 },
};

/** Ordered lowest to highest; used for median peer-review levels. */
export const SKILL_LEVEL_ORDER: SkillLevel[] = ["starter", "skilled", "senior", "expert"];

/** No tenure bonus either: one band, always ×1.0. */
export const TENURE_BANDS: readonly { fromMonths: number; toMonths: number | null; multiplier: number }[] = [
  { fromMonths: 0, toMonths: null, multiplier: 1.0 },
];

/** Skills members can list, grouped into the families used for "covering at least 2 skills". */
export const SKILLS: Record<string, string> = {
  Development: "development",
  "Frontend development": "development",
  "Backend development": "development",
  "Mobile development": "development",
  "DevOps & cloud": "development",
  "QA & testing": "development",
  "AI & machine learning": "development",
  "Data engineering": "development",
  "Data & analytics": "development",
  Design: "design",
  "UI design": "design",
  "UX research": "design",
  "Brand & identity": "design",
  "Video & motion": "design",
  Photography: "design",
  Marketing: "marketing",
  "Performance marketing": "marketing",
  SEO: "marketing",
  "Social media": "marketing",
  "Email marketing": "marketing",
  "Community building": "marketing",
  Sales: "sales",
  "Business development": "sales",
  "Customer support": "sales",
  Writing: "writing",
  Copywriting: "writing",
  "Content creation": "writing",
  "Translation & localization": "writing",
  Finance: "finance",
  Accounting: "finance",
  Fundraising: "finance",
  Legal: "operations",
  "Product management": "operations",
  "Project management": "operations",
  Operations: "operations",
  "HR & recruiting": "operations",
};
export const SKILL_NAMES = Object.keys(SKILLS);
export const skillFamily = (skill: string) => SKILLS[skill] ?? skill.toLowerCase();

/** How every euro of profit is split (and who owns each startup). */
export const OWNERSHIP = {
  team: 0.4,
  allMembers: 0.3,
  growth: 0.3,
} as const;

export const RULES = {
  /**
   * No caps: people join as many projects as they like, for as many hours as they like.
   * 1 hour is 1 point. This figure only defines an "active month" (≈ 5 h a week).
   */
  minWeeklyHoursPerProject: 5,
  minTeamSize: 5,
  minDistinctSkills: 2,
  /** A sprint lasts about 6 months: long enough to really test an idea before deciding to stop it. */
  sprintWeeks: 26,
  /** Skill level is set by peer review after the first 3 months. */
  peerReviewAfterMonths: 3,
  /** A pitch becomes a project once this many people covering 2+ skills are interested. */
  pitchInterestTarget: 5,
} as const;

/** A month counts as active when it averages 5+ hours a week (≈ 21.67 h). */
export const ACTIVE_MONTH_HOURS = Math.round(((RULES.minWeeklyHoursPerProject * 52) / 12) * 100) / 100;

/**
 * Stage transitions from "How it works":
 *   sprint → continuing  milestone hit: shared budget, legal help, investor intros
 *   sprint → vote        milestone missed: all members vote
 *   vote → sprint|stopped by points-weighted vote
 *   continuing → company with revenue or funding
 */
export const STAGE_TRANSITIONS: Record<ProjectStage, ProjectStage[]> = {
  sprint: ["continuing", "vote"],
  vote: ["sprint", "stopped"],
  continuing: ["company", "stopped"],
  company: ["stopped"],
  stopped: [],
};

export const MILESTONE_LABELS: Record<MilestoneType, string> = {
  signups: "Signups",
  first_paying_customer: "First paying customer",
  working_prototype: "Working prototype",
};

export const SESSION_DAYS = 30;
