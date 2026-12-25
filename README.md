# approval-workflow-fsm

Pure, zero-I/O deterministic TypeScript finite state machine for multi-step HR approval workflows (time-off requests, compensation changes, onboarding checklists), packaged with a single-core, four-target architecture.

## Zero-I/O Domain Boundary

Everything under `src/domain/` is strictly pure and deterministic:
- Only `node:crypto` (for SHA-256 `snapshotId` hashing) and internal `./` domain modules may be imported inside `src/domain/`.
- No HTTP, database, filesystem, `zod`, `Date.now()`, `Math.random()`, or `process.env` calls are permitted inside `src/domain/`.
- Side effects (notifications, escalations, delegate alerts) are returned as pure `outboxEffects` data descriptors for downstream workers to dispatch.
- Enforced automatically by `tests/domain/zero-io-boundary.test.ts`.

## State Transition Diagram

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> PENDING : SUBMIT (enter Stage 1)
    DRAFT --> CANCELLED : CANCEL

    state "PENDING [Stage N]" as PENDING
    PENDING --> PENDING : APPROVE (advance to next unapproved stage)
    PENDING --> PENDING : DELEGATE (add delegate)
    PENDING --> PENDING : TICK_SLA (elapsedHours >= slaHours -> escalationStageId)
    PENDING --> APPROVED : APPROVE (final stage)
    PENDING --> REJECTED : REJECT
    PENDING --> CANCELLED : CANCEL

    APPROVED --> [*]
    REJECTED --> [*]
    CANCELLED --> [*]
```

## Sample Request & Response

### `POST /v1/workflows/evaluate`

**Request:**
```json
{
  "definition": {
    "workflowId": "wf-time-off-v1",
    "name": "Standard Time-Off Approval",
    "stages": [
      {
        "stageId": "stage-manager",
        "approverRole": "MANAGER",
        "approverIds": ["mgr-1"],
        "slaHours": 24,
        "escalationStageId": "stage-dept-head",
        "allowDelegation": true
      },
      {
        "stageId": "stage-dept-head",
        "approverRole": "DEPT_HEAD",
        "approverIds": ["head-1"],
        "slaHours": 48,
        "allowDelegation": false
      }
    ]
  },
  "events": [
    {
      "type": "SUBMIT",
      "actorId": "emp-1",
      "timestamp": "2026-06-01T09:00:00.000Z"
    },
    {
      "type": "APPROVE",
      "actorId": "mgr-1",
      "stageId": "stage-manager",
      "timestamp": "2026-06-01T11:00:00.000Z",
      "idempotencyKey": "approve-mgr-1",
      "comment": "Approved"
    }
  ]
}
```

**Response (`200 OK`):**
```json
{
  "state": {
    "snapshotId": "c2f4...",
    "status": "PENDING",
    "submitterId": "emp-1",
    "currentStageId": "stage-dept-head",
    "stageEnteredAt": "2026-06-01T11:00:00.000Z",
    "assignedApproverIds": ["head-1"],
    "activeDelegations": [],
    "processedEventKeys": ["approve-mgr-1"],
    "lastEventAt": "2026-06-01T11:00:00.000Z",
    "history": [
      {
        "fromStatus": "DRAFT",
        "toStatus": "PENDING",
        "fromStageId": null,
        "toStageId": "stage-manager",
        "eventType": "SUBMIT",
        "actorId": "emp-1",
        "timestamp": "2026-06-01T09:00:00.000Z",
        "escalated": false
      },
      {
        "fromStatus": "PENDING",
        "toStatus": "PENDING",
        "fromStageId": "stage-manager",
        "toStageId": "stage-dept-head",
        "eventType": "APPROVE",
        "actorId": "mgr-1",
        "timestamp": "2026-06-01T11:00:00.000Z",
        "reason": "Approved",
        "escalated": false
      }
    ],
    "outboxEffects": [
      {
        "type": "NOTIFY_APPROVER",
        "recipientId": "mgr-1",
        "stageId": "stage-manager",
        "workflowId": "wf-time-off-v1"
      },
      {
        "type": "NOTIFY_APPROVER",
        "recipientId": "head-1",
        "stageId": "stage-dept-head",
        "workflowId": "wf-time-off-v1"
      }
    ]
  },
  "outboxEffects": [
    {
      "type": "NOTIFY_APPROVER",
      "recipientId": "mgr-1",
      "stageId": "stage-manager",
      "workflowId": "wf-time-off-v1"
    },
    {
      "type": "NOTIFY_APPROVER",
      "recipientId": "head-1",
      "stageId": "stage-dept-head",
      "workflowId": "wf-time-off-v1"
    }
  ],
  "rejectedEvents": [],
  "auditTrail": [
    {
      "sequence": 1,
      "eventType": "SUBMIT",
      "timestamp": "2026-06-01T09:00:00.000Z",
      "actorId": "emp-1",
      "outcome": "APPLIED",
      "fromStatus": "DRAFT",
      "toStatus": "PENDING",
      "fromStageId": null,
      "toStageId": "stage-manager",
      "details": "Submitted by 'emp-1' into stage 'stage-manager'."
    },
    {
      "sequence": 2,
      "eventType": "APPROVE",
      "timestamp": "2026-06-01T11:00:00.000Z",
      "actorId": "mgr-1",
      "outcome": "APPLIED",
      "fromStatus": "PENDING",
      "toStatus": "PENDING",
      "fromStageId": "stage-manager",
      "toStageId": "stage-dept-head",
      "details": "Stage 'stage-manager' approved by 'mgr-1'; advanced to 'stage-dept-head'."
    }
  ]
}
```

## Approval Rules

- **Approvers:** A stage's `approverIds` decide who can act. If it has none, members of its `approverRole` can act, as listed in the request's `roleAssignments` (for example `{ "HR": ["hr-1", "hr-2"] }`). If neither names anyone, every approval is rejected.
- **Cancelling:** Only the submitter, or a member of one of the definition's `cancellerRoles`, can cancel a submitted request. A draft has no recorded submitter, so the caller must control who can cancel it.
- **Escalation:** An approval after an escalation counts for the stage that approved and the stage that timed out. Any stage that was jumped over is still asked. Progress is read from `state.history`, so save it in full.
- **Event order:** An event earlier than `state.lastEventAt` is rejected as `OUT_OF_ORDER_EVENT`, and an older `TICK_SLA` is skipped. The engine has no clock, so set timestamps on your server and never accept them from the user.
- **Notifications:** `outboxEffects` holds only what the current call produced. Save the state and queue its effects together. Replaying all events without `initialState` produces every effect again.

The engine trusts `actorId`, `roleAssignments`, and `initialState`. The calling service must verify who is acting before it sends them.

## Four Deployment Targets

### 1. Importable ESM Library (Zero HTTP/Lambda Dependencies)
```ts
import { evaluateWorkflow } from 'approval-workflow-fsm';
import { EvaluateWorkflowRequestSchema } from 'approval-workflow-fsm/schemas';

const parsed = EvaluateWorkflowRequestSchema.parse(rawPayload);
const { state, rejectedEvents, auditTrail } = evaluateWorkflow(parsed);
```

### 2. Standalone Node.js Server
```bash
npm ci
npm run build
PORT=3000 ENABLE_DOCS=true npm start
# Swagger UI: http://localhost:3000/docs
# OpenAPI 3.1 JSON: http://localhost:3000/docs/json
```

### 3. Docker (Multi-Stage Node 22 Alpine)
```bash
docker build -t approval-workflow-fsm:latest .
docker run --rm -p 3000:3000 -e PORT=3000 approval-workflow-fsm:latest
```

### 4. AWS Lambda Adapter
Build and bundle `dist/lambda.js` with handler `dist/lambda.handler` (lazily caches `awsLambdaFastify(app)` with `enableDocs: false`):
```bash
npm run build
# Lambda handler entrypoint: dist/lambda.handler
```

## Development & Verification

```bash
npm run typecheck
npm test
npm run build
```
