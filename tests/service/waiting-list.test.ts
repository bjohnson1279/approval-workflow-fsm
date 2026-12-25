import { describe, expect, it } from 'vitest';
import { people, setUp, threeDays } from './helpers.js';

const approve = { type: 'APPROVE', stageId: 'manager' };

function setUpList(hr?: string[]) {
  const service = setUp(hr);
  const get = async (user: string, url: string) => {
    const response = await service.app.inject({ url, headers: { 'x-user-id': user } });
    return { status: response.statusCode, body: response.json() };
  };
  const waitingFor = async (user: string): Promise<string[]> => {
    const { status, body } = await get(user, '/v1/leave-requests?waitingFor=me');
    expect(status).toBe(200);
    return body.items.map((item: { id: string }) => item.id);
  };
  return { ...service, get, waitingFor };
}

describe('waiting list', () => {
  it('follows a request from the manager to HR and then clears', async () => {
    const { submit, act, waitingFor, get } = setUpList();
    const { body } = await submit('emp', { ...threeDays, leaveType: 'UNPAID' });
    const { items } = (await get('mgr', '/v1/leave-requests?waitingFor=me')).body;
    expect(items).toMatchObject([
      { id: body.id, submitterName: 'Erin', currentStageId: 'manager', waitingOn: ['mgr'] }
    ]);
    expect(items[0]).not.toHaveProperty('history');
    for (const user of ['emp', 'hr-1', 'other', 'stranger']) {
      expect(await waitingFor(user)).toEqual([]);
    }

    await act('mgr', body.id, approve);
    expect(await waitingFor('mgr')).toEqual([]);
    expect(await waitingFor('hr-1')).toEqual([body.id]);

    await act('hr-1', body.id, { type: 'APPROVE', stageId: 'hr' });
    expect(await waitingFor('hr-2')).toEqual([]);
  });

  it('puts the longest waiting first', async () => {
    const { submit, act, waitingFor, clock } = setUpList();
    const later = () => {
      clock.now = new Date(clock.now.getTime() + 60_000);
    };
    const unpaid = { ...threeDays, leaveType: 'UNPAID' };
    const ids: string[] = [];
    for (const key of ['a', 'b', 'c']) {
      ids.push((await submit('emp', unpaid, key)).body.id);
      later();
    }
    expect(await waitingFor('mgr')).toEqual(ids);
    // HR's wait starts when the manager approves, not at submission.
    for (const id of [...ids].reverse()) {
      await act('mgr', id, approve);
      later();
    }
    expect(await waitingFor('hr-1')).toEqual([...ids].reverse());
  });

  it('shows the submitter a request that was sent back', async () => {
    const { submit, act, waitingFor } = setUpList();
    const { body } = await submit('emp');
    await act('mgr', body.id, { type: 'REQUEST_CHANGES', stageId: 'manager', reason: 'Dates?' });
    expect(await waitingFor('emp')).toEqual([body.id]);
    expect(await waitingFor('mgr')).toEqual([]);
  });

  it("leaves out HR staff's own requests", async () => {
    const { submit, act, waitingFor } = setUpList();
    const { body } = await submit('hr-1', { ...threeDays, leaveType: 'UNPAID' });
    await act('boss', body.id, approve);
    expect(await waitingFor('hr-1')).toEqual([]);
    expect(await waitingFor('hr-2')).toEqual([body.id]);
  });

  it('follows the directory when someone gets a new manager', async () => {
    const { submit, act, waitingFor, store, get } = setUpList();
    const { body } = await submit('emp');
    store.getPerson = async (id) => {
      const person = people.find((p) => p.id === id) ?? null;
      return person?.id === 'emp' ? { ...person, managerId: 'other' } : person;
    };
    expect(await waitingFor('mgr')).toEqual([]);
    expect(await waitingFor('other')).toEqual([body.id]);
    expect((await get('other', `/v1/leave-requests/${body.id}`)).body.waitingOn).toEqual(['other']);
    expect((await act('other', body.id, approve)).status).toBe(200);
  });

  it('needs a signed-in caller and an explicit filter', async () => {
    const { app, get } = setUpList();
    expect((await app.inject('/v1/leave-requests?waitingFor=me')).statusCode).toBe(401);
    expect((await get('mgr', '/v1/leave-requests')).status).toBe(400);
    expect((await get('mgr', '/v1/leave-requests?waitingFor=emp')).status).toBe(400);
  });
});
