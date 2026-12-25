import type { OutboxEffect, WorkflowDefinition, WorkflowState } from '../domain/index.js';

export interface Person {
  /** Must equal the identity in the person's sign-in token. */
  id: string;
  name: string;
  email: string;
  managerId?: string;
}

export interface StoredRequest {
  id: string;
  /** Goes up by one on every save, so that two people acting at once can't overwrite each other. */
  version: number;
  submitterId: string;
  createdAt: string;
  /** Identifies what was submitted, to tell a retry from a reused idempotency key. */
  fingerprint: string;
  /** The policy at submission. */
  definition: WorkflowDefinition;
  state: WorkflowState;
}

export interface Notification {
  id: string;
  requestId: string;
  effect: OutboxEffect;
  createdAt: string;
  /** Set once there is nothing left to do: it was sent, or it never can be. */
  settledAt?: string;
  failure?: string;
}

export interface Store {
  getPerson(id: string): Promise<Person | null>;
  getRoleMembers(role: string): Promise<string[]>;
  getRequest(id: string): Promise<StoredRequest | null>;
  /**
   * Saves the request together with its notifications: both or neither. A request at version 1 must
   * be new, and any other must follow the saved version. Returns false if that isn't so.
   */
  saveRequest(request: StoredRequest, notifications: readonly Notification[]): Promise<boolean>;
  /** Requests that are still waiting on someone. */
  listOpenRequestIds(): Promise<string[]>;
  getNotification(id: string): Promise<Notification | null>;
  settleNotification(id: string, settledAt: string, failure?: string): Promise<void>;
}
