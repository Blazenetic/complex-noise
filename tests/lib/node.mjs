import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

const unitFile = fileURLToPath(new URL('../cases/unit.mjs', import.meta.url));

/** Run one named case with Node's process isolation and collect its result. */
export async function runNodeCase({ name }) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const events = run({ files: [unitFile], testNamePatterns: [new RegExp(`^${escapedName}$`)] });
  const errors = [];
  let passed = false;
  for await (const { type, data } of events) {
    if (type === 'test:fail') {
      const { error } = data.details;
      errors.push((error.cause ?? error).message);
    }
    if (type === 'test:pass' && data.name === name && !data.skip) passed = true;
  }
  if (!passed && !errors.length) errors.push('Node test produced no result');
  return errors;
}
