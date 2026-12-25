import { expect, it } from 'vitest';
import { deliverNotification } from '../../src/service/notifier.js';
import { setUp } from './helpers.js';

it('sends a notification once, and keeps it if sending fails', async () => {
  const { submit, store } = setUp();
  await submit('emp');
  const [id = ''] = store.notifications.keys();
  const failing = async () => {
    throw new Error('mail server is down');
  };
  await expect(deliverNotification(store, failing, id)).rejects.toThrow('down');
  let sent = 0;
  const send = async () => void sent++;
  expect(await deliverNotification(store, send, id)).toBe('SENT');
  expect(await deliverNotification(store, send, id)).toBe('SKIPPED');
  expect(sent).toBe(1);
});

it('gives up on a recipient who left the directory', async () => {
  const { submit, store } = setUp();
  await submit('emp');
  const [id = ''] = store.notifications.keys();
  store.getPerson = async () => null;
  expect(await deliverNotification(store, async () => {}, id)).toBe('UNDELIVERABLE');
  expect(store.notifications.get(id)?.failure).toContain('directory');
});
