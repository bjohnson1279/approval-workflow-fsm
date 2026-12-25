import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/api/app.js';

describe('HTTP API (Fastify inject)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false, enableDocs: true });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('9a. GET /health returns 200 OK', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health'
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      service: 'approval-workflow-fsm',
      version: '1.0.0'
    });
  });

  it('9b. POST /v1/workflows/evaluate returns 200 with evaluated state, outboxEffects, and auditTrail', async () => {
    const payload = {
      definition: {
        workflowId: 'wf-onboarding-v1',
        name: 'Employee Onboarding Checklist',
        stages: [
          {
            stageId: 'stage-it',
            approverRole: 'IT_ADMIN',
            approverIds: ['it-1'],
            slaHours: 24,
            allowDelegation: true
          },
          {
            stageId: 'stage-hr',
            approverRole: 'HR_OPS',
            approverIds: ['hr-1'],
            slaHours: 48,
            allowDelegation: false
          }
        ]
      },
      events: [
        {
          type: 'SUBMIT',
          actorId: 'hiring-mgr-1',
          timestamp: '2026-06-01T09:00:00.000Z'
        },
        {
          type: 'APPROVE',
          actorId: 'it-1',
          stageId: 'stage-it',
          timestamp: '2026-06-01T10:00:00.000Z',
          idempotencyKey: 'it-key-1'
        }
      ]
    };

    const res = await app.inject({
      method: 'POST',
      url: '/v1/workflows/evaluate',
      payload
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.state.status).toBe('PENDING');
    expect(body.state.currentStageId).toBe('stage-hr');
    expect(body.state.snapshotId).toMatch(/^[a-f0-9]{64}$/);
    expect(body.outboxEffects).toHaveLength(2);
    expect(body.rejectedEvents).toEqual([]);
    expect(body.auditTrail).toHaveLength(2);
  });

  it('9b-2. applies stage rules to request data and accepts the saved state back', async () => {
    const stage = { approverRole: 'R', slaHours: 24, allowDelegation: false };
    const definition = {
      workflowId: 'wf-raise',
      name: 'Raise',
      fields: [{ name: 'raisePercent', type: 'number', required: true }],
      stages: [
        { ...stage, stageId: 'manager', approverIds: ['mgr-1'] },
        {
          ...stage,
          stageId: 'vp',
          approverIds: ['vp-1'],
          when: { all: [{ field: 'raisePercent', op: 'gt', value: 10 }] }
        }
      ]
    };
    const evaluate = (payload: object) =>
      app.inject({ method: 'POST', url: '/v1/workflows/evaluate', payload });
    const submit = (data: object) => ({
      type: 'SUBMIT',
      actorId: 'emp-1',
      timestamp: '2026-06-01T09:00:00.000Z',
      data
    });

    const first = await evaluate({ definition, events: [submit({ raisePercent: 6 })] });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().state.skippedStageIds).toEqual(['vp']);

    const second = await evaluate({
      definition,
      initialState: first.json().state,
      events: [
        {
          type: 'APPROVE',
          actorId: 'mgr-1',
          stageId: 'manager',
          timestamp: '2026-06-01T10:00:00.000Z',
          idempotencyKey: 'k'
        }
      ]
    });
    expect(second.json().state.status).toBe('APPROVED');

    const invalid = await evaluate({ definition, events: [submit({})] });
    expect(invalid.statusCode, invalid.body).toBe(200);
    expect(invalid.json().rejectedEvents[0].code).toBe('INVALID_REQUEST_DATA');
  });

  it('9c. POST /v1/workflows/evaluate returns 400 RFC 7807 application/problem+json on validation errors', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workflows/evaluate',
      payload: {
        definition: {
          workflowId: '',
          name: 'Invalid Workflow',
          stages: []
        },
        events: [
          {
            type: 'SUBMIT',
            actorId: 'emp-1',
            timestamp: 'not-a-timestamp'
          }
        ]
      }
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(400);
    expect(body.title).toBe('Validation Error');
    expect(body.instance).toBe('/v1/workflows/evaluate');
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors.length).toBeGreaterThan(0);
  });

  it('sends a request back and accepts it again from the saved state', async () => {
    const definition = {
      workflowId: 'w',
      name: 'w',
      stages: [
        {
          stageId: 's',
          approverRole: 'R',
          approverIds: ['m'],
          slaHours: 5,
          allowDelegation: false
        }
      ]
    };
    const evaluate = (payload: object) =>
      app.inject({ method: 'POST', url: '/v1/workflows/evaluate', payload });

    const sentBack = await evaluate({
      definition,
      events: [
        { type: 'SUBMIT', actorId: 'emp', timestamp: '2026-06-01T01:00:00.000Z' },
        {
          type: 'REQUEST_CHANGES',
          actorId: 'm',
          stageId: 's',
          timestamp: '2026-06-01T02:00:00.000Z',
          idempotencyKey: 'c',
          reason: 'wrong dates'
        }
      ]
    });
    expect(sentBack.statusCode).toBe(200);
    expect(sentBack.json().state.status).toBe('CHANGES_REQUESTED');

    const resubmitted = await evaluate({
      definition,
      initialState: sentBack.json().state,
      events: [
        {
          type: 'RESUBMIT',
          actorId: 'emp',
          timestamp: '2026-06-01T03:00:00.000Z',
          idempotencyKey: 'r'
        }
      ]
    });
    expect(resubmitted.statusCode).toBe(200);
    expect(resubmitted.json().state).toMatchObject({ status: 'PENDING', currentStageId: 's' });
  });

  it('9d. GET /docs/json serves OpenAPI 3.1 specification when enableDocs is true', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/docs/json'
    });

    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('approval-workflow-fsm API');
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/v1/workflows/evaluate']).toBeDefined();
  });

  it('9e. disables /docs/json when enableDocs is false (Lambda profile)', async () => {
    const lambdaApp = await buildApp({ logger: false, enableDocs: false });
    await lambdaApp.ready();

    const res = await lambdaApp.inject({
      method: 'GET',
      url: '/docs/json'
    });

    expect(res.statusCode).toBe(404);
    await lambdaApp.close();
  });
});
