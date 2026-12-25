import type { Notification, Person, Store, StoredRequest } from './store.js';

/** For tests and local development. Everything is lost when the process stops. */
export class MemoryStore implements Store {
  readonly notifications = new Map<string, Notification>();
  private readonly requests = new Map<string, StoredRequest>();

  constructor(
    private readonly people: readonly Person[],
    private readonly roles: Readonly<Record<string, string[]>>
  ) {}

  async getPerson(id: string): Promise<Person | null> {
    return this.people.find((p) => p.id === id) ?? null;
  }

  async getRoleMembers(role: string): Promise<string[]> {
    return [...(this.roles[role] ?? [])];
  }

  async getRequest(id: string): Promise<StoredRequest | null> {
    return structuredClone(this.requests.get(id)) ?? null;
  }

  async saveRequest(
    request: StoredRequest,
    notifications: readonly Notification[]
  ): Promise<boolean> {
    if ((this.requests.get(request.id)?.version ?? 0) !== request.version - 1) return false;
    this.requests.set(request.id, structuredClone(request));
    for (const n of notifications) this.notifications.set(n.id, structuredClone(n));
    return true;
  }

  async listOpenRequestIds(): Promise<string[]> {
    return [...this.requests.values()]
      .filter((r) => r.state.status === 'PENDING' || r.state.status === 'CHANGES_REQUESTED')
      .map((r) => r.id);
  }

  async getNotification(id: string): Promise<Notification | null> {
    return structuredClone(this.notifications.get(id)) ?? null;
  }

  async settleNotification(id: string, settledAt: string, failure?: string): Promise<void> {
    const notification = this.notifications.get(id);
    if (notification) Object.assign(notification, { settledAt, ...(failure ? { failure } : {}) });
  }
}
