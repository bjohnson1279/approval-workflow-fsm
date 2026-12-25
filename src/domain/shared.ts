import type { RoleAssignments } from './types.js';

export function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function resolveRoleMembers(
  role: string,
  roleAssignments: RoleAssignments
): readonly string[] {
  return Object.hasOwn(roleAssignments, role) ? (roleAssignments[role] ?? []) : [];
}
