import { describe, expect, it } from 'vitest';
import { setUp, threeDays } from './helpers.js';

const approve = { type: 'APPROVE', stageId: 'manager' };

describe('leave requests', () => {
  it('goes from submission to approval, with an email at each step', async () => {
    const { submit, act, deliver } = setUp();
    const { status, body } = await submit('emp');
    expect(status).toBe(201);
    expect(body).toMatchObject({
      status: 'PENDING',
      currentStageId: 'manager',
      waitingOn: ['mgr'],
      leave: { workingDays: 3 }
    });
    const [asked, ...more] = await deliver();
    expect(more).toEqual([]);
    expect(asked).toMatchObject({ to: 'morgan@example.com', subject: 'Leave request from Erin' });
    expect(asked?.text).not.toMatch(/vacation/i);

    expect((await act('mgr', body.id, approve)).body).toMatchObject({
      status: 'APPROVED',
      waitingOn: []
    });
    expect(await deliver()).toMatchObject([
      { to: 'erin@example.com', subject: 'Your leave request was approved' }
    ]);
  });

  it('asks HR as well for long or unpaid leave', async () => {
    const { submit, act } = setUp();
    const long = await submit('emp', { ...threeDays, endDate: '2027-03-08' }, 'long');
    expect(long.body.leave.workingDays).toBe(6);
    const unpaid = await submit('emp', { ...threeDays, leaveType: 'UNPAID' }, 'unpaid');
    for (const { body } of [long, unpaid]) {
      expect((await act('mgr', body.id, approve)).body).toMatchObject({
        status: 'PENDING',
        waitingOn: ['hr-1', 'hr-2']
      });
      const done = await act('hr-2', body.id, { type: 'APPROVE', stageId: 'hr' });
      expect(done.body.status).toBe('APPROVED');
    }
  });

  it('refuses callers without an identity, even for invalid requests', async () => {
    const { app } = setUp();
    const response = await app.inject({ method: 'POST', url: '/v1/leave-requests', payload: {} });
    expect(response.statusCode).toBe(401);
  });

  it('refuses people outside the directory', async () => {
    const { submit } = setUp();
    expect(await submit('stranger')).toMatchObject({
      status: 403,
      body: { code: 'UNKNOWN_PERSON' }
    });
  });

  it('never takes the actor, the time or the working days from the body', async () => {
    const { submit, act } = setUp();
    expect((await submit('emp', { ...threeDays, workingDays: 1 })).status).toBe(400);
    const { body } = await submit('emp');
    for (const extra of [{ actorId: 'mgr' }, { timestamp: '2020-01-01T00:00:00Z' }]) {
      expect((await act('emp', body.id, { ...approve, ...extra })).status).toBe(400);
    }
  });

  it('hides requests from people who are not involved', async () => {
    const { submit, act, app } = setUp();
    const { body } = await submit('emp');
    const read = async (user: string) =>
      (
        await app.inject({ url: `/v1/leave-requests/${body.id}`, headers: { 'x-user-id': user } })
      ).statusCode;
    expect(await read('other')).toBe(404);
    expect((await act('other', body.id, approve)).status).toBe(404);
    for (const user of ['emp', 'mgr', 'hr-1']) expect(await read(user)).toBe(200);
  });

  it('refuses decisions by the submitter and by the wrong approver', async () => {
    const { submit, act } = setUp();
    const { body } = await submit('emp');
    expect((await act('emp', body.id, approve)).status).toBe(403);
    expect((await act('hr-1', body.id, approve)).status).toBe(403);
    expect((await act('hr-1', body.id, { type: 'APPROVE', stageId: 'hr' })).status).toBe(409);
  });

  it('sends a request back and accepts it again with new dates', async () => {
    const { submit, act, deliver } = setUp();
    const { body } = await submit('emp');
    await deliver();
    const back = { type: 'REQUEST_CHANGES', stageId: 'manager', reason: 'Too short notice' };
    expect((await act('mgr', body.id, back)).body).toMatchObject({
      status: 'CHANGES_REQUESTED',
      waitingOn: ['emp']
    });
    expect((await deliver())[0]?.text).toContain('Too short notice');
    const leave = { ...threeDays, startDate: '2027-03-02' };
    expect((await act('emp', body.id, { type: 'RESUBMIT', leave })).body).toMatchObject({
      status: 'PENDING',
      leave: { startDate: '2027-03-02', workingDays: 2 }
    });
  });

  it.each([
    ['ends before it starts', { startDate: '2027-03-04' }],
    ['falls on a weekend', { startDate: '2027-03-06', endDate: '2027-03-07' }],
    ['is too long', { endDate: '2029-03-01' }]
  ])('refuses leave that %s', async (_name, dates) => {
    const { submit } = setUp();
    expect(await submit('emp', { ...threeDays, ...dates })).toMatchObject({
      status: 422,
      body: { code: 'INVALID_DATES' }
    });
  });

  it('refuses a request that nobody could approve', async () => {
    const noManager = await setUp().submit('boss');
    expect(noManager).toMatchObject({ status: 422, body: { code: 'NO_APPROVER' } });
    const onlyHr = await setUp(['hr-1']).submit('hr-1', { ...threeDays, leaveType: 'UNPAID' });
    expect(onlyHr).toMatchObject({ status: 422, body: { code: 'NO_APPROVER' } });
  });

  it('checks for approvers again when new dates need another step', async () => {
    const { submit, act } = setUp(['hr-1']);
    const { body } = await submit('hr-1');
    await act('boss', body.id, { type: 'REQUEST_CHANGES', stageId: 'manager', reason: 'Longer?' });
    const leave = { ...threeDays, endDate: '2027-03-31' };
    expect(await act('hr-1', body.id, { type: 'RESUBMIT', leave })).toMatchObject({
      status: 422,
      body: { code: 'NO_APPROVER' }
    });
  });

  it("doesn't ask HR staff to approve their own leave", async () => {
    const { submit, act, deliver } = setUp();
    const { body } = await submit('hr-1', { ...threeDays, leaveType: 'UNPAID' });
    await deliver();
    expect((await act('boss', body.id, approve)).body.waitingOn).toEqual(['hr-2']);
    expect((await deliver()).map((e) => e.to)).toEqual(['hollis@example.com']);
  });
});

describe('retries and races', () => {
  it('creates one request when a submission is retried', async () => {
    const { submit, store } = setUp();
    const first = await submit('emp');
    const again = await submit('emp');
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(store.notifications.size).toBe(1);
    expect(await submit('emp', { ...threeDays, leaveType: 'SICK' })).toMatchObject({
      status: 422,
      body: { code: 'IDEMPOTENCY_KEY_REUSED' }
    });
    expect((await submit('other')).body.id).not.toBe(first.body.id);
  });

  it('creates one request when a submission arrives twice at once', async () => {
    const { submit, store } = setUp();
    const both = await Promise.all([submit('emp'), submit('emp')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(store.notifications.size).toBe(1);
  });

  it('accepts a retried decision without repeating it', async () => {
    const { submit, act, store } = setUp();
    const { body } = await submit('emp');
    const first = await act('mgr', body.id, approve);
    const again = await act('mgr', body.id, approve);
    expect(again).toEqual(first);
    expect(store.notifications.size).toBe(2);
    // The same key can't hide a different decision.
    const reject = { type: 'REJECT', stageId: 'manager', reason: 'No' };
    expect((await act('mgr', body.id, reject)).status).toBe(409);
  });

  it('accepts a retried cancellation', async () => {
    const { submit, act } = setUp();
    const { body } = await submit('emp');
    expect((await act('emp', body.id, { type: 'CANCEL' })).status).toBe(200);
    expect((await act('emp', body.id, { type: 'CANCEL' })).status).toBe(200);
    expect((await act('hr-1', body.id, { type: 'CANCEL' })).status).toBe(409);
  });

  it('lets only one of two simultaneous decisions win', async () => {
    const { submit, act, store } = setUp();
    const { body } = await submit('emp');
    const results = await Promise.all([
      act('mgr', body.id, approve),
      act('emp', body.id, { type: 'CANCEL' })
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(store.notifications.size).toBe(2);
  });

  it('still accepts a decision when the clock is slightly behind', async () => {
    const { submit, act, clock } = setUp();
    const { body } = await submit('emp');
    clock.now = new Date(clock.now.getTime() - 500);
    expect((await act('mgr', body.id, approve)).status).toBe(200);
  });
});

describe('deadlines', () => {
  it('reminds the manager once, then escalates to HR', async () => {
    const { submit, act, service, clock, deliver } = setUp();
    const { body } = await submit('emp');
    await deliver();

    expect(await service.checkDeadlines()).toMatchObject({ checked: 1, changed: 0 });

    // 13 of the 16 working hours have passed.
    clock.now = new Date('2027-02-02T22:00:00.000Z');
    expect(await service.checkDeadlines()).toMatchObject({ changed: 1 });
    expect(await service.checkDeadlines()).toMatchObject({ changed: 0 });
    expect(await deliver()).toMatchObject([
      { to: 'morgan@example.com', subject: 'Reminder: leave request from Erin' }
    ]);

    clock.now = new Date('2027-02-03T18:00:00.000Z');
    await service.checkDeadlines();
    expect((await deliver()).map((e) => [e.to, e.subject])).toEqual([
      ['harper@example.com', 'Overdue leave request from Erin'],
      ['hollis@example.com', 'Overdue leave request from Erin']
    ]);
    const approved = await act('hr-1', body.id, { type: 'APPROVE', stageId: 'hr' });
    expect(approved.body.status).toBe('APPROVED');
    expect(await service.checkDeadlines()).toMatchObject({ checked: 0 });
  });

  it('leaves a late request with the manager if nobody in HR could decide it', async () => {
    const { submit, act, service, clock } = setUp(['hr-1']);
    const { body } = await submit('hr-1');
    clock.now = new Date('2027-02-05T18:00:00.000Z');
    expect(await service.checkDeadlines()).toMatchObject({ changed: 0, failures: [] });
    expect((await act('boss', body.id, approve)).body.status).toBe('APPROVED');
  });

  it('keeps going when one request fails', async () => {
    const { submit, service, store, clock } = setUp();
    const broken = await submit('emp', threeDays, 'a');
    await submit('emp', threeDays, 'b');
    const load = store.getRequest.bind(store);
    store.getRequest = async (id) => {
      if (id === broken.body.id) throw new Error('unreadable');
      return load(id);
    };
    clock.now = new Date('2027-02-05T18:00:00.000Z');
    const result = await service.checkDeadlines();
    expect(result).toMatchObject({ checked: 2, changed: 1 });
    expect(result.failures.map((f) => f.requestId)).toEqual([broken.body.id]);
  });
});
