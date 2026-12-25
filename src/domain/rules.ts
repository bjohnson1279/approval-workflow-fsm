import { isCalendarDate } from './shared.js';
import type {
  FieldDefinition,
  RequestData,
  RequestValue,
  RuleComparison,
  StageCondition,
  WorkflowDefinition
} from './types.js';

function matchesType(field: FieldDefinition, value: unknown): value is RequestValue {
  switch (field.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'date':
      return typeof value === 'string' && isCalendarDate(value);
    case 'string':
      return typeof value === 'string';
  }
}

const isAllowed = (field: FieldDefinition, value: RequestValue): boolean =>
  field.allowedValues === undefined ||
  (typeof value === 'string' && field.allowedValues.includes(value));

const getComparisons = (condition: StageCondition): readonly RuleComparison[] =>
  'all' in condition ? condition.all : condition.any;

/** Finds rules that could never work, so that a typo cannot quietly drop an approval stage. */
export function findRuleError(definition: WorkflowDefinition): string | null {
  const fields = new Map<string, FieldDefinition>();
  for (const field of definition.fields ?? []) {
    if (fields.has(field.name)) return `Field '${field.name}' is repeated.`;
    if (field.allowedValues !== undefined && field.type !== 'string') {
      return `Field '${field.name}' can only use allowedValues if its type is 'string'.`;
    }
    fields.set(field.name, field);
  }

  for (const stage of definition.stages) {
    if (!stage.when) continue;
    const comparisons = getComparisons(stage.when);
    if (comparisons.length === 0) return `Stage '${stage.stageId}' has a condition with no rules.`;

    for (const { field: name, op, value } of comparisons) {
      const where = `Stage '${stage.stageId}' has a rule on field '${name}'`;
      const field = fields.get(name);
      if (!field) return `${where}, which is not declared in fields.`;

      const ordered = op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte';
      if (ordered && field.type !== 'number' && field.type !== 'date') {
        return `${where} that uses '${op}', but only number and date fields can be ordered.`;
      }
      if ((op === 'in') !== Array.isArray(value)) {
        return `${where} where '${op}' needs ${op === 'in' ? 'a list of values' : 'a single value'}.`;
      }
      const values = Array.isArray(value) ? value : [value];
      if (values.length === 0) return `${where} with an empty list of values.`;
      if (!values.every((v) => matchesType(field, v) && isAllowed(field, v))) {
        return `${where} with a value that a ${field.type} field cannot hold.`;
      }
    }
  }
  return null;
}

export function findDataError(definition: WorkflowDefinition, data: RequestData): string | null {
  const fields = definition.fields ?? [];
  const names = new Set(fields.map((f) => f.name));
  const unknown = Object.keys(data).find((name) => !names.has(name));
  if (unknown !== undefined) return `Field '${unknown}' is not declared in the definition's fields.`;

  for (const field of fields) {
    if (!Object.hasOwn(data, field.name)) {
      if (field.required) return `Field '${field.name}' is required.`;
      continue;
    }
    const value: unknown = data[field.name];
    if (!matchesType(field, value)) return `Field '${field.name}' must be a ${field.type}.`;
    if (!isAllowed(field, value)) {
      return `Field '${field.name}' must be one of: ${(field.allowedValues ?? []).join(', ')}.`;
    }
  }
  return null;
}

/** Returns null when the field was not provided, so the answer is unknown. */
function compare({ field, op, value }: RuleComparison, data: RequestData): boolean | null {
  if (!Object.hasOwn(data, field)) return null;
  const actual = data[field] as RequestValue;
  if (Array.isArray(value)) return value.includes(actual);
  // findRuleError and findDataError guarantee that both sides have the same type.
  // Calendar dates are YYYY-MM-DD, so comparing them as text gives date order.
  const expected = value as RequestValue;
  switch (op) {
    case 'eq':
      return actual === expected;
    case 'ne':
      return actual !== expected;
    case 'gt':
      return actual > expected;
    case 'gte':
      return actual >= expected;
    case 'lt':
      return actual < expected;
    case 'lte':
      return actual <= expected;
    case 'in':
      return false;
  }
}

/**
 * Whether a stage is needed for this request. When missing data leaves the answer unknown,
 * the stage is kept: an extra approval is safer than a skipped one.
 */
export function stageApplies(condition: StageCondition | undefined, data: RequestData): boolean {
  if (!condition) return true;
  const results = getComparisons(condition).map((comparison) => compare(comparison, data));
  return 'all' in condition
    ? !results.includes(false)
    : results.some((result) => result !== false);
}
