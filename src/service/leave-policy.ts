import { addWorkDays } from '../domain/calendar.js';
import type { WorkCalendar, WorkflowDefinition } from '../domain/index.js';

/** Resolved for each request to the submitter's own manager, not to a list of managers. */
export const MANAGER_ROLE = 'MANAGER';

export const LEAVE_TYPES = ['VACATION', 'SICK', 'UNPAID', 'OTHER'] as const;

const calendar: WorkCalendar = {
  timeZone: 'America/Denver',
  workDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
  hours: { start: '09:00', end: '17:00' },
  holidays: []
};

/**
 * The leave policy. Change it here: every setting in the README's approval rules is available.
 * A request keeps the policy it was submitted under, so a change applies to new requests only.
 */
export const leavePolicy: WorkflowDefinition & { calendar: WorkCalendar } = {
  workflowId: 'leave-request',
  name: 'Leave request',
  calendar,
  fields: [
    { name: 'leaveType', type: 'string', required: true, allowedValues: [...LEAVE_TYPES] },
    { name: 'startDate', type: 'date', required: true },
    { name: 'endDate', type: 'date', required: true },
    // Worked out by the service from the dates, never taken from the user.
    { name: 'workingDays', type: 'number', required: true },
    { name: 'note', type: 'string' }
  ],
  stages: [
    {
      stageId: 'manager',
      name: 'Manager approval',
      approverRole: MANAGER_ROLE,
      slaHours: 16,
      escalationStageId: 'hr',
      allowDelegation: false
    },
    {
      stageId: 'hr',
      name: 'HR approval',
      approverRole: 'HR',
      slaHours: 16,
      allowDelegation: false,
      when: {
        any: [
          { field: 'workingDays', op: 'gt', value: 5 },
          { field: 'leaveType', op: 'eq', value: 'UNPAID' }
        ]
      }
    }
  ],
  reminderDefaults: { hoursBeforeDeadline: [4], changesEveryHours: 16 },
  cancellerRoles: ['HR']
};

/** Counts the working days from one date to another, including both. */
export function countWorkingDays(
  workCalendar: WorkCalendar,
  startDate: string,
  endDate: string
): number {
  let count = 0;
  let day = addWorkDays(workCalendar, startDate, 0);
  while (day <= endDate) {
    count++;
    day = addWorkDays(workCalendar, day, 1);
  }
  return count;
}
