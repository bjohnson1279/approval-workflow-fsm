import type { OutboxEffect } from '../domain/index.js';
import type { Store, StoredRequest } from './store.js';

export interface Email {
  to: string;
  subject: string;
  text: string;
}

export type SendEmail = (email: Email) => Promise<void>;

/**
 * Sends one saved notification. It may be called again for the same one: a settled notification
 * is skipped. If the process dies between sending and settling, the email is sent twice.
 */
export async function deliverNotification(
  store: Store,
  send: SendEmail,
  id: string,
  now: () => Date = () => new Date()
): Promise<'SENT' | 'SKIPPED' | 'UNDELIVERABLE'> {
  const notification = await store.getNotification(id);
  if (!notification || notification.settledAt) return 'SKIPPED';

  const [request, recipient] = await Promise.all([
    store.getRequest(notification.requestId),
    store.getPerson(notification.effect.recipientId)
  ]);
  if (!request || !recipient) {
    const failure = request ? 'The recipient is not in the directory.' : 'The request is missing.';
    await store.settleNotification(id, now().toISOString(), failure);
    return 'UNDELIVERABLE';
  }

  const submitter = await store.getPerson(request.submitterId);
  const { subject, lines } = compose(
    notification.effect,
    request,
    submitter?.name ?? request.submitterId
  );
  await send({
    to: recipient.email,
    subject,
    text: [`Hi ${recipient.name},`, ...lines, `Request: ${request.id}`].join('\n\n')
  });
  await store.settleNotification(id, now().toISOString());
  return 'SENT';
}

const hours = (value: number): string => {
  const rounded = Math.max(1, Math.round(value));
  return `${rounded} ${rounded === 1 ? 'hour' : 'hours'}`;
};

/** The kind of leave is left out, because it can be sensitive and email gets forwarded. */
function compose(
  effect: OutboxEffect,
  { state, definition }: StoredRequest,
  submitterName: string
): { subject: string; lines: string[] } {
  const { startDate, endDate, workingDays } = state.requestData ?? {};
  const dates = startDate === endDate ? `${startDate}` : `${startDate} to ${endDate}`;
  const leave = `${dates} (${workingDays} working ${workingDays === 1 ? 'day' : 'days'})`;
  const clock = definition.calendar ? ' of working time' : '';
  const reason = 'reason' in effect && effect.reason ? [`Reason: ${effect.reason}`] : [];

  switch (effect.type) {
    case 'NOTIFY_APPROVER':
      return {
        subject: `Leave request from ${submitterName}`,
        lines: [`${submitterName} asked for leave from ${leave}. It needs your decision.`]
      };
    case 'NOTIFY_ESCALATION':
      return {
        subject: `Overdue leave request from ${submitterName}`,
        lines: [
          `${submitterName} asked for leave from ${leave}. Nobody decided in ${hours(effect.elapsedHours)}${clock}, so it now needs your decision.`
        ]
      };
    case 'REMIND_APPROVER':
      return {
        subject: `Reminder: leave request from ${submitterName}`,
        lines: [
          `${submitterName}'s leave request for ${leave} still needs your decision. About ${hours(effect.hoursLeft)}${clock} left.`
        ]
      };
    case 'NOTIFY_DELEGATE':
      return {
        subject: `Leave request from ${submitterName}`,
        lines: [`You were asked to decide on ${submitterName}'s leave request for ${leave}.`]
      };
    case 'NOTIFY_SUBMITTER':
      return {
        subject: `Your leave request was ${effect.status.toLowerCase()}`,
        lines: [`Your leave request for ${leave} was ${effect.status.toLowerCase()}.`, ...reason]
      };
    case 'NOTIFY_CHANGES_REQUESTED':
      return {
        subject: 'Your leave request needs changes',
        lines: [`Your leave request for ${leave} was sent back to you.`, ...reason]
      };
    case 'REMIND_SUBMITTER':
      return {
        subject: 'Reminder: your leave request needs changes',
        lines: [`Your leave request for ${leave} is still waiting for your changes.`, ...reason]
      };
  }
}
