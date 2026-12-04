import type { Member, Project } from "../generated/prisma/client.js";
import type { Db } from "../db.js";
import { HttpError } from "../middleware/errors.js";

/** Every switchable permission, grouped as in the admin "Roles & permissions" page. */
export const PERMISSIONS = [
  { id: "log_hours", label: "Log own hours", group: "Everyone working" },
  { id: "update_own_tasks", label: "Update own tasks", group: "Everyone working" },
  { id: "vote_milestones", label: "Vote on missed milestones", group: "Everyone working" },
  { id: "join_leave", label: "Join and leave startups", group: "Everyone working" },
  { id: "pitch_ideas", label: "Pitch ideas and vote on proposals", group: "Everyone working" },
  { id: "edit_all_tasks", label: "Edit all tasks in own startup", group: "Startup lead" },
  { id: "set_milestones", label: "Set sprint milestones and stages", group: "Startup lead" },
  { id: "approve_hours", label: "Approve team hours", group: "Startup lead" },
  { id: "invite_members", label: "Invite members to a startup", group: "Startup lead" },
  { id: "approve_team_expenses", label: "Approve team expense claims", group: "Startup lead" },
  { id: "approve_applications", label: "Approve applications", group: "Platform" },
  { id: "confirm_milestones", label: "Confirm milestone proofs", group: "Platform" },
  { id: "approve_all_expenses", label: "Approve any expense claim", group: "Platform" },
  { id: "manage_startups", label: "Create startups and change any stage", group: "Platform" },
  { id: "manage_members", label: "Change roles and suspend members", group: "Platform" },
] as const;

export type Permission = (typeof PERMISSIONS)[number]["id"];
export const ROLES = ["lead", "member", "observer"] as const;
export type PermRole = (typeof ROLES)[number];

const EVERYONE: Permission[] = ["log_hours", "update_own_tasks", "vote_milestones", "join_leave", "pitch_ideas"];
const LEAD: Permission[] = ["edit_all_tasks", "set_milestones", "approve_hours", "invite_members", "approve_team_expenses"];

/** Defaults until an admin changes them. Observers watch; leads run their startup; platform work is for admins. */
export function defaultAllowed(role: PermRole, permission: Permission): boolean {
  if (role === "observer") return false;
  if (EVERYONE.includes(permission)) return true;
  if (LEAD.includes(permission)) return role === "lead";
  return false;
}

/** The full matrix: stored overrides on top of the defaults. */
export async function permissionMatrix(db: Db) {
  const stored = await db.rolePermission.findMany();
  const key = (r: string, p: string) => `${r}:${p}`;
  const overrides = new Map(stored.map((s) => [key(s.role, s.permission), s.allowed]));
  return Object.fromEntries(
    ROLES.map((role) => [
      role,
      Object.fromEntries(PERMISSIONS.map((p) => [p.id, overrides.get(key(role, p.id)) ?? defaultAllowed(role, p.id)])),
    ]),
  ) as Record<PermRole, Record<Permission, boolean>>;
}

/**
 * Can this member do it? Admins always can. For startup-scoped permissions pass the project:
 * the member counts as "lead" there if they lead it.
 */
export async function can(db: Db, member: Member, permission: Permission, project?: Project): Promise<boolean> {
  if (member.role === "admin") return true;
  let role: PermRole = member.role === "observer" ? "observer" : "member";
  if (project && role === "member") {
    const pm = await db.projectMembership.findFirst({ where: { projectId: project.id, memberId: member.id, leftAt: null } });
    if (pm?.isLead) role = "lead";
  } else if (!project && role === "member") {
    // Platform permissions: anyone who leads a startup gets the lead column.
    const leads = await db.projectMembership.count({ where: { memberId: member.id, isLead: true, leftAt: null } });
    if (leads > 0) role = "lead";
  }
  const row = await db.rolePermission.findUnique({ where: { role_permission: { role, permission } } });
  return row?.allowed ?? defaultAllowed(role, permission);
}

export async function requirePermission(db: Db, member: Member, permission: Permission, project?: Project) {
  if (!(await can(db, member, permission, project))) {
    const label = PERMISSIONS.find((p) => p.id === permission)?.label ?? permission;
    throw new HttpError(403, `Your role can't do this: ${label.toLowerCase()}`);
  }
}
