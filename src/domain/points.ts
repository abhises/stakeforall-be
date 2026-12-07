/** Pure point math. No database access here, so it is easy to test and reason about. */
import { OWNERSHIP, SKILL_LEVEL_ORDER, SKILL_LEVELS, TENURE_BANDS, type SkillLevel } from "../config/rules.js";

export const round2 = (n: number) => Math.round(n * 100) / 100;

export function skillMultiplier(level: SkillLevel): number {
  return SKILL_LEVELS[level].multiplier;
}

export function tenureMultiplier(activeMonths: number): number {
  const band = TENURE_BANDS.find(
    (b) => activeMonths >= b.fromMonths && (b.toMonths === null || activeMonths < b.toMonths),
  );
  return band?.multiplier ?? 1.0;
}

/** Months until the next tenure step, or null at the cap. */
export function nextTenureStep(activeMonths: number) {
  const next = TENURE_BANDS.find((b) => b.fromMonths > activeMonths);
  return next ? { inMonths: next.fromMonths - activeMonths, multiplier: next.multiplier } : null;
}

/** 1 hour = 1 point. The multipliers are kept on ledger rows but are always 1.0 now. */
export function calculatePoints(hours: number, level: SkillLevel, activeMonths: number) {
  const skill = skillMultiplier(level);
  const tenure = tenureMultiplier(activeMonths);
  return { hours, skillMultiplier: skill, tenureMultiplier: tenure, points: round2(hours * skill * tenure) };
}

/**
 * Skill level is set by teammates, never self-declared: the lower median of
 * each reviewer's latest review (a tie resolves to the more conservative level).
 */
export function levelFromReviews(reviews: { reviewerId: string; level: SkillLevel; createdAt: Date }[]) {
  const latest = new Map<string, SkillLevel>();
  for (const r of [...reviews].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    latest.set(r.reviewerId, r.level);
  }
  if (latest.size === 0) return null;
  const ranks = [...latest.values()].map((l) => SKILL_LEVEL_ORDER.indexOf(l)).sort((a, b) => a - b);
  return SKILL_LEVEL_ORDER[ranks[Math.floor((ranks.length - 1) / 2)]!] ?? null;
}

export interface ShareRow {
  memberId: string;
  points: number;
  /** Fraction of the pool, 0–1. */
  share: number;
}

export function sharesOf(points: Map<string, number>): ShareRow[] {
  const total = [...points.values()].reduce((a, b) => a + b, 0);
  return [...points.entries()]
    .map(([memberId, pts]) => ({ memberId, points: round2(pts), share: total > 0 ? pts / total : 0 }))
    .sort((a, b) => b.points - a.points);
}

/** How every euro of profit is split. Profit = revenue − costs. */
export function splitProfit(profit: number) {
  const p = Math.max(0, profit);
  return {
    profit: round2(p),
    team: round2(p * OWNERSHIP.team),
    allMembers: round2(p * OWNERSHIP.allMembers),
    growth: round2(p * OWNERSHIP.growth),
  };
}

/**
 * What one member gets from one startup's monthly profit:
 * their share of the team's 40% plus their share of the members' 30%.
 */
export function memberPayout(profit: number, teamShare: number, lifetimeShare: number) {
  const pools = splitProfit(profit);
  const fromTeam = round2(pools.team * teamShare);
  const fromMembers = round2(pools.allMembers * lifetimeShare);
  return { ...pools, fromTeam, fromMembers, total: round2(fromTeam + fromMembers) };
}
