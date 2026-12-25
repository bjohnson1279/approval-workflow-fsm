import { buildServiceApp } from '../../src/service/app.js';
import { leavePolicy } from '../../src/service/leave-policy.js';
import { LeaveService } from '../../src/service/leave-service.js';
import { MemoryStore } from '../../src/service/memory-store.js';
import { deliverNotification, type Email } from '../../src/service/notifier.js';

export const people = [
  { id: 'emp', name: 'Erin', email: 'erin@example.com', managerId: 'mgr' },
  { id: 'mgr', name: 'Morgan', email: 'morgan@example.com', managerId: 'boss' },
  { id: 'boss', name: 'Blake', email: 'blake@example.com' },
  { id: 'hr-1', name: 'Harper', email: 'harper@example.com', managerId: 'boss' },
  { id: 'hr-2', name: 'Hollis', email: 'hollis@example.com', managerId: 'boss' },
  { id: 'other', name: 'Oakley', email: 'oakley@example.com', managerId: 'boss' }
];

export const threeDays = { leaveType: 'VACATION', startDate: '2027-03-01', endDate: '2027-03-03' };

export function setUp(hr: string[] = ['hr-1', 'hr-2']) {
  // Monday, 10:00 in Denver.
  const clock = { now: new Date('2027-02-01T17:00:00.000Z') };
  const store = new MemoryStore(people, { HR: hr });
  const service = new LeaveService(store, leavePolicy, () => clock.now);
  const app = buildServiceApp({
    service,
    identify: (request) => request.headers['x-user-id'] as string | undefined
  });
  const post = async (user: string, url: string, payload: object, key = 'k1') => {
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-user-id': user, 'idempotency-key': key },
      payload
    });
    return { status: response.statusCode, body: response.json() };
  };
  return {
    clock,
    store,
    service,
    app,
    submit: (user: string, form: object = threeDays, key?: string) =>
      post(user, '/v1/leave-requests', form, key),
    act: (user: string, id: string, action: object, key?: string) =>
      post(user, `/v1/leave-requests/${id}/actions`, action, key),
    /** Delivers everything that is waiting, and returns the emails. */
    deliver: async (): Promise<Email[]> => {
      const emails: Email[] = [];
      for (const id of store.notifications.keys()) {
        await deliverNotification(store, async (email) => void emails.push(email), id);
      }
      return emails;
    }
  };
}
