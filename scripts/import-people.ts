/**
 * Loads people and roles into the service's table.
 *   TABLE_NAME=... npm run service:import-people -- people.json
 * People and roles that the file leaves out stay as they are. To empty a role, list it as [].
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DynamoStore } from '../src/service/dynamo-store.js';
import { MANAGER_ROLE } from '../src/service/leave-policy.js';

const id = z.string().min(1);
const FileSchema = z
  .object({
    people: z.array(
      z.object({ id, name: z.string().min(1), email: z.email(), managerId: id.optional() }).strict()
    ),
    roles: z.record(z.string(), z.array(id))
  })
  .strict()
  .refine((file) => file.people.every((p) => p.managerId !== p.id), 'Someone is their own manager.')
  .refine(
    (file) => !(MANAGER_ROLE in file.roles),
    `${MANAGER_ROLE} comes from each person's managerId. Remove it from roles.`
  );

const path = process.argv[2];
const table = process.env.TABLE_NAME;
if (!path || !table) {
  console.error('Usage: TABLE_NAME=<table> npm run service:import-people -- <file.json>');
  process.exit(1);
}

const { people, roles } = FileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
const store = new DynamoStore(table);

const known = new Set(people.map((p) => p.id));
const mentioned = [...people.flatMap((p) => p.managerId ?? []), ...Object.values(roles).flat()];
for (const missing of new Set(mentioned.filter((m) => !known.has(m)))) {
  if (!(await store.getPerson(missing))) {
    console.error(`'${missing}' is a manager or role member but isn't in the directory.`);
    process.exit(1);
  }
}

for (const person of people) await store.putPerson(person);
for (const [role, members] of Object.entries(roles)) await store.putRole(role, members);
console.log(`Imported ${people.length} people and ${Object.keys(roles).length} roles.`);
