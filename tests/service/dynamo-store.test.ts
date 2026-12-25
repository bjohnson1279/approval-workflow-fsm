import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { beforeAll, describe, expect, it } from 'vitest';
import { DynamoStore, OPEN_INDEX } from '../../src/service/dynamo-store.js';
import { leavePolicy } from '../../src/service/leave-policy.js';
import { LeaveService } from '../../src/service/leave-service.js';
import { people, threeDays } from './helpers.js';

const endpoint = process.env.DYNAMODB_ENDPOINT;

// Needs DynamoDB Local. CI always runs it.
describe.skipIf(!endpoint)('DynamoStore', () => {
  const table = `test-${randomUUID()}`;
  const client = new DynamoDBClient({
    endpoint,
    region: 'us-west-2',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' }
  });
  const store = new DynamoStore(table, client);
  const service = new LeaveService(store, leavePolicy);

  beforeAll(async () => {
    // The same keys and index as in template.yaml.
    await client.send(
      new CreateTableCommand({
        TableName: table,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'open', AttributeType: 'S' }
        ],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
        GlobalSecondaryIndexes: [
          {
            IndexName: OPEN_INDEX,
            KeySchema: [
              { AttributeName: 'open', KeyType: 'HASH' },
              { AttributeName: 'pk', KeyType: 'RANGE' }
            ],
            Projection: { ProjectionType: 'KEYS_ONLY' }
          }
        ]
      })
    );
    for (const person of people) await store.putPerson(person);
    await store.putRole('HR', ['hr-1', 'hr-2']);
  });

  it('saves a request from submission to approval', async () => {
    const { request } = await service.submit('emp', 'full', threeDays);
    expect(request).toMatchObject({ ...(await store.getRequest(request.id)) });
    expect(await store.listOpenRequestIds()).toContain(request.id);
    expect((await service.checkDeadlines()).failures).toEqual([]);

    const waiting = await service.listWaitingFor('mgr');
    expect(waiting.map((view) => view.id)).toEqual([request.id]);

    const done = await service.act('mgr', request.id, 'k', { type: 'APPROVE', stageId: 'manager' });
    expect(done.state.status).toBe('APPROVED');
    expect(done).toMatchObject({ ...(await store.getRequest(request.id)) });
    expect(await store.listOpenRequestIds()).not.toContain(request.id);
  });

  it('saves the request and its notifications together, or neither', async () => {
    const { request } = await service.submit('emp', 'race', threeDays);
    const notification = {
      id: randomUUID(),
      requestId: request.id,
      createdAt: request.createdAt,
      effect: {
        type: 'NOTIFY_APPROVER' as const,
        recipientId: 'mgr',
        stageId: 'manager',
        workflowId: 'leave-request'
      }
    };
    expect(await store.saveRequest(request, [notification])).toBe(false);
    expect(await store.saveRequest({ ...request, version: 3 }, [notification])).toBe(false);
    expect(await store.getNotification(notification.id)).toBeNull();
    expect(await store.saveRequest({ ...request, version: 2 }, [notification])).toBe(true);
    expect(await store.getNotification(notification.id)).toEqual(notification);

    await store.settleNotification(notification.id, '2027-01-01T00:00:00.000Z', 'gone');
    expect(await store.getNotification(notification.id)).toMatchObject({
      settledAt: '2027-01-01T00:00:00.000Z',
      failure: 'gone'
    });
  });

  it('lets one of two simultaneous decisions win', async () => {
    const { request } = await service.submit('emp', 'both', threeDays);
    const results = await Promise.allSettled([
      service.act('mgr', request.id, 'k', { type: 'APPROVE', stageId: 'manager' }),
      service.act('emp', request.id, 'k', { type: 'CANCEL' })
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await store.getRequest(request.id))?.version).toBe(2);
  });
});
