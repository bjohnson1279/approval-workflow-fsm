import { buildServiceApp } from './app.js';
import { leavePolicy } from './leave-policy.js';
import { LeaveService } from './leave-service.js';
import { MemoryStore } from './memory-store.js';
import { deliverNotification } from './notifier.js';

// Local development only: anyone can claim to be anyone, so this listens on this machine alone.
const store = new MemoryStore(
  [
    { id: 'emp-1', name: 'Erin Employee', email: 'erin@example.com', managerId: 'mgr-1' },
    { id: 'mgr-1', name: 'Morgan Manager', email: 'morgan@example.com', managerId: 'hr-1' },
    { id: 'hr-1', name: 'Harper HR', email: 'harper@example.com', managerId: 'mgr-1' }
  ],
  { HR: ['hr-1'] }
);
const service = new LeaveService(store, leavePolicy);
const app = buildServiceApp({
  service,
  identify: (request) => {
    const user = request.headers['x-user-id'];
    return typeof user === 'string' ? user : undefined;
  },
  logger: true
});

async function runBackgroundWork(): Promise<void> {
  await service.checkDeadlines();
  for (const { id, settledAt } of [...store.notifications.values()]) {
    if (settledAt) continue;
    await deliverNotification(store, async (email) => app.log.info({ email }, 'Email'), id);
  }
}

setInterval(() => {
  runBackgroundWork().catch((error: unknown) => app.log.error(error));
}, 1000);

await app.listen({ port: Number(process.env.PORT ?? 3000), host: '127.0.0.1' });
