# approval-workflow-fsm

Pure, zero-I/O deterministic TypeScript finite state machine for multi-step HR approval workflows (time-off requests, compensation changes) and onboarding checklists, packaged with a single-core, four-target architecture.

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
    PENDING --> CHANGES_REQUESTED : REQUEST_CHANGES
    CHANGES_REQUESTED --> PENDING : RESUBMIT
    CHANGES_REQUESTED --> CANCELLED : CANCEL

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
    "requestData": {},
    "skippedStageIds": [],
    "currentStageId": "stage-dept-head",
    "stageEnteredAt": "2026-06-01T11:00:00.000Z",
    "assignedApproverIds": ["head-1"],
    "stageVotes": [],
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
- **Several approvers:** A stage needs one approval unless it sets `requiredApprovals` to a number or `"ALL"`. Each approval must come from a different person acting for a different approver, so an approver and their delegate count once.
- **`"ALL"`:** This follows `roleAssignments` as people join or leave. If the last missing approver leaves, someone who already approved can approve again, with a new `idempotencyKey`, to finish the stage.
- **Not enough approvers:** Submission is refused if a stage's `approverIds` can't reach the number it needs. Role membership can change, so a role that is too small isn't refused. The stage waits.
- **Cancelling:** Only the submitter, or a member of one of the definition's `cancellerRoles`, can cancel a submitted request. A draft has no recorded submitter, so the caller must control who can cancel it.
- **Escalation:** An approval after an escalation counts for the stage that approved and the stage that timed out. Any stage that was jumped over is still asked. Progress is read from `state.history`, so save it in full.
- **Event order:** An event earlier than `state.lastEventAt` is rejected as `OUT_OF_ORDER_EVENT`, and an older `TICK_SLA` is skipped. The engine has no clock, so set timestamps on your server and never accept them from the user.
- **Notifications:** `outboxEffects` holds only what the current call produced. Save the state and queue its effects together. Replaying all events without `initialState` produces every effect again.

The engine trusts `actorId`, `roleAssignments`, and `initialState`. The calling service must verify who is acting before it sends them.

### Voting Settings

Set `votingDefaults` on the definition to change these for every stage, or `voting` on a stage to change them there. A stage's own setting wins.

| Setting | Default | Alternative |
| --- | --- | --- |
| `rejection` | `FINAL`: one rejection rejects the request | `COUNTED`: a rejection is one vote. The request is rejected once the stage can no longer get the approvals it needs. |
| `submitterInAll` | `EXCLUDED`: `"ALL"` leaves out the submitter | `INCLUDED`: the submitter must approve too, but can't be the only approver |
| `onEscalation` | `DROP_VOTES`: a late stage loses its votes when it escalates | `KEEP_VOTES`: its votes still count if the request returns to that stage. They never count towards the stage it escalated to. |

```json
{
  "votingDefaults": { "rejection": "COUNTED" },
  "stages": [
    { "stageId": "panel", "requiredApprovals": 2, "voting": { "onEscalation": "KEEP_VOTES" } }
  ]
}
```

This example leaves out the other required fields.

- A stage with `allowSelfApproval` uses `INCLUDED` unless you set `submitterInAll`, and there the submitter can be the only approver.
- With `COUNTED`, each person votes once and can't change their vote. Rejections that don't settle the stage are saved in `state.history` with their reasons.

### Sending a Request Back for Changes

An approver of the current stage can send a request back instead of rejecting it. The submitter then fixes it and resubmits:

```json
[
  { "type": "REQUEST_CHANGES", "actorId": "mgr", "stageId": "manager", "reason": "Wrong dates", "timestamp": "2026-06-02T09:00:00Z", "idempotencyKey": "c1" },
  { "type": "RESUBMIT", "actorId": "emp", "data": { "days": 3 }, "comment": "Dates fixed", "timestamp": "2026-06-02T10:00:00Z", "idempotencyKey": "r1" }
]
```

- The status is `CHANGES_REQUESTED` while the submitter has the request. No SLA runs during that time, and the next stage starts a full one.
- One approver is enough to send a request back, even when the stage needs several approvals. That stage's votes are cleared.
- Only the submitter can resubmit. They, or a canceller role, can also cancel.
- `data` replaces all of the request data, so send every field. Leave it out to keep the data as it was. The rules in `when` run again either way.
- `state.history` keeps the reason, the submitter's comment and the replaced data (`previousData`).

Set `changeDefaults` on the definition, or `changes` on a stage, which wins. The stage that sent the request back decides.

| Setting | Default | Alternative |
| --- | --- | --- |
| `allowed` | `true` | `false`: approvers of the stage can only approve or reject |
| `onResubmit` | `RESTART`: every approval is needed again | `RESUME`: finished stages stay approved, and the request continues from the first stage that still needs approval |

With `RESUME`, the submitter can change data that an earlier stage already approved, and that stage isn't asked again. If no stage would be left to review the changes, the request restarts instead of being approved.

### Business Hours and Holidays

Without a `calendar`, `slaHours` counts every hour. With one, it counts only working hours:

```json
{
  "calendar": {
    "timeZone": "America/Denver",
    "workDays": ["MON", "TUE", "WED", "THU", "FRI"],
    "hours": { "start": "09:00", "end": "17:00" },
    "holidays": ["2026-11-26", "2026-12-25"]
  }
}
```

- Only `timeZone` is required. The other values above, apart from `holidays`, are the defaults. No holidays are built in, so list your own and add each new year's.
- **Check your `slaHours` when you add a calendar.** With the default hours, `24` becomes three working days instead of one day.
- Set `slaClock` to `"ELAPSED"` on a stage that must count every hour.
- For working days without office hours, use `"hours": { "start": "00:00", "end": "24:00" }`.
- `hours` can't cross midnight. Daylight saving changes are handled.
- The calendar isn't saved in the state. Changing it also changes the deadlines of running requests.

### Reminders

Reminders are off until you set `reminderDefaults` on the definition, or `reminders` on a stage, which wins:

```json
{ "reminderDefaults": { "hoursBeforeDeadline": [24, 4], "changesEveryHours": 24 } }
```

| Setting | Sends |
| --- | --- |
| `hoursBeforeDeadline` | `REMIND_APPROVER` to each approver still waiting, when that many hours are left. Values that aren't below the stage's `slaHours` are ignored. |
| `changesEveryHours` | `REMIND_SUBMITTER` each time that many hours pass while the submitter has the request. `0` turns it off. |

- `TICK_SLA` sends them, so they are only as punctual as your scheduler. If a check is late and several are due, it sends one.
- Hours count the same way as the stage's `slaHours`, so they are working hours if the stage uses a calendar.

## Request Data and Rules

Declare what a request may carry in the definition's `fields`, then give a stage a `when` rule so that it applies only to some requests. Here, raises over 10% also need the VP:

```json
{
  "definition": {
    "workflowId": "wf-raise",
    "name": "Compensation change",
    "fields": [
      { "name": "raisePercent", "type": "number", "required": true },
      { "name": "effectiveDate", "type": "date" }
    ],
    "stages": [
      { "stageId": "manager", "approverRole": "MANAGER", "approverIds": ["mgr-1"], "slaHours": 24, "allowDelegation": true },
      {
        "stageId": "vp",
        "approverRole": "VP",
        "approverIds": ["vp-1"],
        "slaHours": 48,
        "allowDelegation": true,
        "when": { "all": [{ "field": "raisePercent", "op": "gt", "value": 10 }] }
      },
      { "stageId": "hr", "approverRole": "HR", "approverIds": ["hr-1"], "slaHours": 48, "allowDelegation": false }
    ]
  },
  "events": [
    {
      "type": "SUBMIT",
      "actorId": "emp-1",
      "timestamp": "2026-06-01T09:00:00.000Z",
      "data": { "raisePercent": 6, "effectiveDate": "2026-07-01" }
    }
  ]
}
```

- **Field types:** `number`, `string`, `boolean` and `date` (YYYY-MM-DD). A string field can list its `allowedValues`. Missing required fields, undeclared fields and values of the wrong type are rejected as `INVALID_REQUEST_DATA`.
- **Rules:** Use `all` or `any` with the operators `eq`, `ne`, `gt`, `gte`, `lt`, `lte` and `in`. Only numbers and dates can be ordered. A rule that can't work, such as one on an undeclared field, is rejected at submission.
- **Missing data:** If an optional field is missing and the rule depends on it, the stage is kept.
- **No matching stage:** A request that needs no stage at all is rejected as `NO_APPLICABLE_STAGE`, not approved.
- **When rules run:** Once, at submission. The result is saved in `state.skippedStageIds`, and the data in `state.requestData`.
- **Escalation:** A late stage still escalates to its `escalationStageId`, even if the rules skipped that stage.
- **Onboarding:** Send the same data for a task's approval as `approvalData` on `COMPLETE_TASK`.

The engine checks the type of each value, not whether it's true. Have your server work out values that rules depend on, such as the raise percentage, from your own records.

## Onboarding Checklists

`evaluateChecklist` and `POST /v1/checklists/evaluate` run a list of tasks for one new hire. Tasks run in parallel unless `dependsOn` orders them. As with workflows, save the returned `state` and send it back as `initialState` with the next events.

```json
{
  "definition": {
    "checklistId": "eng-onboarding",
    "name": "Engineer onboarding",
    "managerRoles": ["HR"],
    "tasks": [
      {
        "taskId": "laptop",
        "name": "Order a laptop",
        "owner": { "type": "ROLE", "role": "IT" },
        "dueOffsetDays": -5,
        "approval": {
          "workflowId": "wf-spend",
          "name": "Spend approval",
          "stages": [
            { "stageId": "finance", "approverRole": "FINANCE", "slaHours": 24, "allowDelegation": false }
          ]
        }
      },
      {
        "taskId": "handbook",
        "name": "Sign the handbook",
        "owner": { "type": "NEW_HIRE" },
        "dueOffsetDays": 0,
        "requiredDocuments": [{ "documentType": "handbook", "signatures": ["NEW_HIRE"] }]
      },
      {
        "taskId": "setup",
        "name": "Set up the laptop",
        "owner": { "type": "NEW_HIRE" },
        "dependsOn": ["laptop"]
      }
    ]
  },
  "roleAssignments": { "HR": ["hr-1"], "IT": ["it-1"], "FINANCE": ["fin-1"] },
  "events": [
    {
      "type": "START",
      "actorId": "mgr-1",
      "newHireId": "new-1",
      "startDate": "2026-06-15",
      "timestamp": "2026-06-01T09:00:00.000Z"
    }
  ]
}
```

| Event | Who can send it | What it does |
| --- | --- | --- |
| `START` | Anyone the caller allows | Records the new hire and start date, and opens every task without dependencies |
| `COMPLETE_TASK` | The task's owner | Finishes the task, or submits its `approval` workflow if it has one |
| `SKIP_TASK` | A manager, or the owner if `required` is `false` | Settles the task without doing it. Tasks that depend on it can proceed. |
| `BLOCK_TASK`, `UNBLOCK_TASK` | The owner or a manager | Pauses or resumes a task, with a reason |
| `TASK_APPROVAL` | The approver, or the submitter for `RESUBMIT` | Passes an `APPROVE`, `REJECT`, `REQUEST_CHANGES`, `RESUBMIT` or `DELEGATE` event to the task's approval |
| `CHANGE_START_DATE` | Whoever started it, or a manager | Moves the due dates of unfinished tasks |
| `CANCEL` | Whoever started it, or a manager | Stops the checklist and any running approvals |
| `TICK` | Your scheduler | Reports overdue tasks, sends reminders and escalates late approvals |

A manager is a member of one of the definition's `managerRoles`.

- **Completion:** The checklist is `COMPLETED` once every required task is done or skipped. Optional tasks can still be finished afterwards.
- **Due dates:** `dueOffsetDays` counts calendar days, including weekends. A task is overdue the day after its due date, judged by the date written in the tick's own UTC offset, so send ticks in the office's local time.
- **Working days:** With a [`calendar`](#business-hours-and-holidays) on the checklist, `dueOffsetDays` counts working days instead, and overdue tasks are judged in the calendar's time zone. An offset of `0` on a day off means the next working day. Set `dueDayType` to `"CALENDAR"` on a task to count every day. Task approvals use the checklist's calendar unless they have their own. Saved due dates change only when the start date does.
- **Reminders:** Set `reminderDaysBefore` on the checklist, or on a task, which wins. For example, `[3, 0]` sends `REMIND_TASK_OWNER` three days before the due date and on the day. Days count the same way as `dueOffsetDays`. Blocked tasks get no reminders. For task approvals, set [`reminderDefaults`](#reminders) on the approval.
- **Approvals:** A rejected task reopens for its owner. Every attempt stays in the task's `approvals`. If the approval is sent back for changes, the task waits on whoever completed it. The [approval rules](#approval-rules) above still apply, including no self-approval.
- **Documents:** Send a `reference` to the stored file, not its contents. The engine checks who is listed in `signedBy`. It doesn't verify the signature itself.
- **Changing tasks:** A checklist that has started must keep the same set of task ids. Otherwise every event is rejected.
- **Roles:** Send `roleAssignments` on every call. If a role has no members when its task opens, nobody is notified.

## Leave Request Service

The engine keeps nothing and trusts its caller. `src/service/` is a caller you can deploy: it checks who is signed in, saves each leave request, emails people and watches the deadlines. It runs on AWS Lambda, and `template.yaml` describes everything it needs.

```mermaid
flowchart LR
    User -->|sign-in token| Gateway[API Gateway<br>verifies the token]
    Gateway --> Api[API function<br>runs the engine]
    Timer[Every 15 minutes] --> Deadlines[Deadline function<br>runs the engine]
    Api -->|request and notifications,<br>saved together| Table[(DynamoDB)]
    Deadlines --> Table
    Table -->|new notifications| Notify[Notify function]
    Notify --> SES[Amazon SES]
```

| Call | What it does |
| --- | --- |
| `POST /v1/leave-requests` | Submits `{ "leaveType": "VACATION", "startDate": "2027-03-01", "endDate": "2027-03-03", "note": "..." }` |
| `GET /v1/leave-requests?waitingFor=me` | Lists the requests that wait for the caller, longest waiting first: ones to decide, and their own that were sent back for changes |
| `GET /v1/leave-requests/{id}` | Shows a request to its submitter, their manager, HR and anyone who acted on it. Everyone else gets a 404. |
| `POST /v1/leave-requests/{id}/actions` | Sends `{ "type": "APPROVE", "stageId": "manager" }`, or `REJECT`, `REQUEST_CHANGES`, `RESUBMIT` or `CANCEL` |

- **Retries:** Both `POST` calls need an `Idempotency-Key` header. Repeating a call with the same key changes nothing.
- **Trust:** The person, the time and the number of working days always come from the server.
- **Policy:** `src/service/leave-policy.ts` holds the rules. By default the submitter's manager approves, and HR also approves unpaid leave and leave over 5 working days. A manager who takes more than 16 working hours loses the request to HR. Set your own time zone and holidays there.
- **Policy changes:** They apply to new requests. Running requests keep the policy they were submitted under.
- **No approver:** A request is refused if nobody could approve a step it needs, for example unpaid leave for the only person in HR. A late request isn't escalated if nobody could decide it there.
- **Waiting list:** It follows the directory as it is now, so a new manager or HR member sees requests that were already waiting. Each call reads every open request, which suits hundreds of them, not many thousands.
- **Email:** Each message is sent at least once, so a crash at the wrong moment can repeat one. Messages that keep failing go to the `FailedNotifications` queue. The kind of leave is never in an email.
- **Role size:** One save covers a request and its notifications, up to 100 items, so keep an approving role under 100 people.

### Try It on Your Machine

```bash
npm ci
npm run service:dev
# In another terminal. The sample people are emp-1, mgr-1 and hr-1.
curl -s localhost:3000/v1/leave-requests -H 'x-user-id: emp-1' -H 'idempotency-key: 1' \
  -H 'content-type: application/json' \
  -d '{"leaveType":"VACATION","startDate":"2027-03-01","endDate":"2027-03-03"}'
curl -s localhost:3000/v1/leave-requests/<id>/actions -H 'x-user-id: mgr-1' -H 'idempotency-key: 1' \
  -H 'content-type: application/json' -d '{"type":"APPROVE","stageId":"manager"}'
```

To see what waits for someone, run `curl -s 'localhost:3000/v1/leave-requests?waitingFor=me' -H 'x-user-id: mgr-1'`.

This keeps everything in memory, prints emails to the log and believes the `x-user-id` header. The deployed service ignores that header.

### Deploy It

You need the [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html), an identity provider that issues JWTs, and a sender address verified in Amazon SES. A new SES account can only email verified addresses until AWS lifts that limit.

```bash
npm run service:build
sam deploy --guided   # asks for JwtIssuer, JwtAudience, ActorClaim and SenderEmail
TABLE_NAME=<TableName output> npm run service:import-people -- people.json
```

`people.json` lists who works for whom. Each `id` must equal the person's `ActorClaim` value in their token:

```json
{
  "people": [
    { "id": "emp-1", "name": "Erin", "email": "erin@example.com", "managerId": "mgr-1" },
    { "id": "mgr-1", "name": "Morgan", "email": "morgan@example.com" },
    { "id": "hr-1", "name": "Harper", "email": "harper@example.com" }
  ],
  "roles": { "HR": ["hr-1"] }
}
```

Import it again after a change. People and roles that the file leaves out stay as they are, so list a role as `[]` to empty it. Deleting the stack keeps the table.

To run the store's tests against DynamoDB Local, start it and set `DYNAMODB_ENDPOINT=http://localhost:8000` for `npm test`. CI always does.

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
