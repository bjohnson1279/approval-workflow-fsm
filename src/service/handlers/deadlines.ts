import { DynamoStore } from '../dynamo-store.js';
import { leavePolicy } from '../leave-policy.js';
import { LeaveService } from '../leave-service.js';
import { requireEnv } from './env.js';

const service = new LeaveService(new DynamoStore(requireEnv('TABLE_NAME')), leavePolicy);

export async function handler(): Promise<void> {
  const { checked, changed, failures } = await service.checkDeadlines();
  console.log(JSON.stringify({ msg: 'deadline check', checked, changed, failed: failures.length }));
  for (const { requestId, error } of failures) {
    console.error(JSON.stringify({ msg: 'deadline check failed', requestId, error: String(error) }));
  }
  // Counts as a failed run, so that it shows in the function's error metric.
  if (failures.length > 0) throw new Error(`${failures.length} deadline checks failed.`);
}
