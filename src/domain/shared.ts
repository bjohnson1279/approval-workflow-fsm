import type { RoleAssignments } from './types.js';

export function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  // The round trip catches dates such as 2026-02-30 that some parsers roll forward.
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(value);
}

export function resolveRoleMembers(
  role: string,
  roleAssignments: RoleAssignments
): readonly string[] {
  return Object.hasOwn(roleAssignments, role) ? (roleAssignments[role] ?? []) : [];
}
