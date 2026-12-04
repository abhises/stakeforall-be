/**
 * The StakeForAll rules in one place. Several are marked "proposal, open for discussion",
 * so they are kept as data. Enums come from the Prisma schema.
 */
import { MilestoneType, ProjectStage, SkillLevel } from "../generated/prisma/enums.js";

export { MilestoneType, ProjectStage, SkillLevel };

export const SKILL_LEVELS: Record<SkillLevel, { label: string; who: string; multiplier: number }> = {
  starter: { label: "Starter", who: "Learning, first real projects", multiplier: 1.0 },
  skilled: { label: "Skilled", who: "Works independently", multiplier: 1.25 },
  senior: { label: "Senior", who: "Leads work, mentors others", multiplier: 1.5 },
  expert: { label: "Expert", who: "Rare skill, proven results", multiplier: 2.0 },
};

/** Ordered lowest to highest; used for median peer-review levels. */
export const SKILL_LEVEL_ORDER: SkillLevel[] = ["starter", "skilled", "senior", "expert"];

/** Tenure multiplier grows by 0.1 every 6 active months, capped at 1.5 (30+ months). */
export const TENURE_BANDS = [
  { fromMonths: 0, toMonths: 6, multiplier: 1.0 },
  { fromMonths: 6, toMonths: 12, multiplier: 1.1 },
  { fromMonths: 12, toMonths: 18, multiplier: 1.2 },
  { fromMonths: 18, toMonths: 24, multiplier: 1.3 },
  { fromMonths: 24, toMonths: 30, multiplier: 1.4 },
  { fromMonths: 30, toMonths: null, multiplier: 1.5 },
] as const;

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
  minWeeklyHoursPerProject: 5,
  maxActiveProjectsPerMember: 4,
  minTeamSize: 5,
  maxTeamSize: 8,
  minDistinctSkills: 2,
  sprintWeeks: 8,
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
