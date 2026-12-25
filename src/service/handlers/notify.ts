import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import type { DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';
import { DynamoStore, NOTIFICATION_PREFIX } from '../dynamo-store.js';
import { deliverNotification, type SendEmail } from '../notifier.js';
import { requireEnv } from './env.js';

const store = new DynamoStore(requireEnv('TABLE_NAME'));
const sender = requireEnv('SENDER_EMAIL');
const ses = new SESv2Client({});

const send: SendEmail = async ({ to, subject, text }) => {
  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: sender,
      Destination: { ToAddresses: [to] },
      Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: text } } } }
    })
  );
};

/** Reads new notifications from the table's stream. Failed ones are retried by the stream. */
export async function handler(event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> {
  const batchItemFailures: DynamoDBBatchResponse['batchItemFailures'] = [];
  for (const { dynamodb } of event.Records) {
    const pk = dynamodb?.Keys?.pk?.S;
    if (!pk?.startsWith(NOTIFICATION_PREFIX)) continue;
    const notificationId = pk.slice(NOTIFICATION_PREFIX.length);
    try {
      const outcome = await deliverNotification(store, send, notificationId);
      console.log(JSON.stringify({ msg: 'notification', notificationId, outcome }));
    } catch (error) {
      console.error(
        JSON.stringify({ msg: 'notification failed', notificationId, error: String(error) })
      );
      batchItemFailures.push({ itemIdentifier: dynamodb?.SequenceNumber ?? '' });
    }
  }
  return { batchItemFailures };
}
