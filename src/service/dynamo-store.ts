import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand
} from '@aws-sdk/lib-dynamodb';
import type { Notification, Person, Store, StoredRequest } from './store.js';

export const OPEN_INDEX = 'open-requests';
export const NOTIFICATION_PREFIX = 'NOTIFICATION#';

const NOTIFICATION_DAYS = 90;

const personKey = (id: string): string => `PERSON#${id}`;
const roleKey = (role: string): string => `ROLE#${role}`;
const requestKey = (id: string): string => `REQUEST#${id}`;
const notificationKey = (id: string): string => `${NOTIFICATION_PREFIX}${id}`;

/** One table, keyed by `pk`. Requests that wait on someone also carry `open`, which indexes them. */
export class DynamoStore implements Store {
  private readonly db: DynamoDBDocumentClient;

  constructor(
    private readonly table: string,
    client: DynamoDBClient = new DynamoDBClient({})
  ) {
    this.db = DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true }
    });
  }

  private async get<T>(pk: string): Promise<T | null> {
    // Consistent, so that a revoked role or a decision just made is seen at once.
    const { Item } = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk }, ConsistentRead: true })
    );
    return (Item?.value as T | undefined) ?? null;
  }

  getPerson(id: string): Promise<Person | null> {
    return this.get<Person>(personKey(id));
  }

  async getRoleMembers(role: string): Promise<string[]> {
    return (await this.get<string[]>(roleKey(role))) ?? [];
  }

  getRequest(id: string): Promise<StoredRequest | null> {
    return this.get<StoredRequest>(requestKey(id));
  }

  async saveRequest(
    request: StoredRequest,
    notifications: readonly Notification[]
  ): Promise<boolean> {
    const { status } = request.state;
    const isOpen = status === 'PENDING' || status === 'CHANGES_REQUESTED';
    const isNew = request.version === 1;
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: {
                  pk: requestKey(request.id),
                  ...(isOpen ? { open: 'Y' } : {}),
                  value: request
                },
                ConditionExpression: isNew ? 'attribute_not_exists(pk)' : '#v.#n = :previous',
                ...(isNew
                  ? {}
                  : {
                      ExpressionAttributeNames: { '#v': 'value', '#n': 'version' },
                      ExpressionAttributeValues: { ':previous': request.version - 1 }
                    })
              }
            },
            ...notifications.map((n) => ({
              Put: {
                TableName: this.table,
                Item: {
                  pk: notificationKey(n.id),
                  expiresAt: Math.floor(Date.parse(n.createdAt) / 1000) + NOTIFICATION_DAYS * 86_400,
                  value: n
                }
              }
            }))
          ]
        })
      );
      return true;
    } catch (error) {
      const lostRace =
        error instanceof TransactionCanceledException &&
        error.CancellationReasons?.some(
          (r) => r.Code === 'ConditionalCheckFailed' || r.Code === 'TransactionConflict'
        );
      if (lostRace) return false;
      throw error;
    }
  }

  async listOpenRequestIds(): Promise<string[]> {
    const ids: string[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: OPEN_INDEX,
          KeyConditionExpression: '#open = :yes',
          ExpressionAttributeNames: { '#open': 'open' },
          ExpressionAttributeValues: { ':yes': 'Y' },
          ExclusiveStartKey
        })
      );
      for (const item of page.Items ?? []) ids.push(String(item.pk).slice(requestKey('').length));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return ids;
  }

  getNotification(id: string): Promise<Notification | null> {
    return this.get<Notification>(notificationKey(id));
  }

  async settleNotification(id: string, settledAt: string, failure?: string): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: notificationKey(id) },
        UpdateExpression: `SET #v.settledAt = :at${failure ? ', #v.failure = :failure' : ''}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#v': 'value' },
        ExpressionAttributeValues: { ':at': settledAt, ...(failure ? { ':failure': failure } : {}) }
      })
    );
  }

  async putPerson(person: Person): Promise<void> {
    await this.db.send(
      new PutCommand({ TableName: this.table, Item: { pk: personKey(person.id), value: person } })
    );
  }

  async putRole(role: string, memberIds: readonly string[]): Promise<void> {
    await this.db.send(
      new PutCommand({ TableName: this.table, Item: { pk: roleKey(role), value: memberIds } })
    );
  }
}
