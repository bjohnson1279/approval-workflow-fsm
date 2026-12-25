import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/api/app.js';

const definition = {
  checklistId: 'eng-onboarding',
  name: 'Engineer onboarding',
  managerRoles: ['HR'],
  tasks: [
    {
      taskId: 'handbook',
      name: 'Sign the handbook',
      owner: { type: 'NEW_HIRE' },
      dueOffsetDays: 0,
      requiredDocuments: [{ documentType: 'handbook', signatures: ['NEW_HIRE'] }]
    },
    {
      taskId: 'laptop',
      name: 'Order a laptop',
      owner: { type: 'ROLE', role: 'IT' },
      dueOffsetDays: -5,
      approval: {
        workflowId: 'wf-spend',
        name: 'Spend approval',
        stages: [
          {
            stageId: 'finance',
            approverRole: 'FINANCE',
            slaHours: 24,
            allowDelegation: false
          }
        ]
      }
    }
  ]
};
const roleAssignments = { HR: ['hr-1'], IT: ['it-1'], FINANCE: ['fin-1'] };
const start = {
  type: 'START',
  actorId: 'mgr-1',
  newHireId: 'new-1',
  startDate: '2026-06-15',
  timestamp: '2026-06-01T09:00:00.000Z'
};

describe('POST /v1/checklists/evaluate', () => {
  let app: FastifyInstance;
  const evaluate = (payload: object) =>
    app.inject({ method: 'POST', url: '/v1/checklists/evaluate', payload });

  beforeAll(async () => {
    app = await buildApp({ enableDocs: true });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('runs an onboarding from start to finish, sending saved state back each time', async () => {
    const steps = [
      [start],
      [
        {
          type: 'COMPLETE_TASK',
          actorId: 'it-1',
          taskId: 'laptop',
          timestamp: '2026-06-02T09:00:00.000Z',
          idempotencyKey: 'k1'
        }
      ],
      [
        {
          type: 'TASK_APPROVAL',
          taskId: 'laptop',
          approval: {
            type: 'APPROVE',
            actorId: 'fin-1',
            stageId: 'finance',
            timestamp: '2026-06-02T10:00:00.000Z',
            idempotencyKey: 'k2'
          }
        }
      ],
      [
        {
          type: 'COMPLETE_TASK',
          actorId: 'new-1',
          taskId: 'handbook',
          timestamp: '2026-06-15T09:00:00.000Z',
          idempotencyKey: 'k3',
          documents: [
            { documentType: 'handbook', reference: 'doc-77', signedBy: ['new-1'] }
          ]
        }
      ]
    ];

    let initialState: { status: string } | undefined;
    for (const events of steps) {
      const res = await evaluate({ definition, roleAssignments, events, initialState });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().rejectedEvents).toEqual([]);
      initialState = res.json().state;
    }
    expect(initialState?.status).toBe('COMPLETED');
  });

  it('returns refused events in a 200 response', async () => {
    const res = await evaluate({
      definition: { ...definition, tasks: [{ ...definition.tasks[0], dependsOn: ['ghost'] }] },
      events: [start]
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().rejectedEvents[0].code).toBe('INVALID_CHECKLIST_DEFINITION');
  });

  it('returns 400 for an impossible start date', async () => {
    const res = await evaluate({ definition, events: [{ ...start, startDate: '2026-02-30' }] });
    expect(res.statusCode).toBe(400);
  });

  it('is described in the OpenAPI document', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.json().paths['/v1/checklists/evaluate']).toBeDefined();
  });
});
