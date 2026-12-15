import {randomUUID} from "node:crypto";

export interface ValidationFailure {
  ok: false;
  kind: "unknown_event" | "validation_error";
  message: string;
}

export interface ValidationSuccess {
  ok: true;
  data: Record<string, unknown>;
}

export type ValidationResult = ValidationSuccess | ValidationFailure;

interface FieldSpec {
  kind:
    | "string"
    | "nullable_string"
    | "string_list"
    | "object"
    | "literal"
    | "nullable_float"
    | "float"
    | "nullable_bool";
  required?: boolean;
  defaultValue?: () => unknown;
  defaultFactory?: "action_id";
  minLength?: number;
  values?: readonly string[];
  min?: number;
  max?: number;
}

type Schema = Record<string, FieldSpec>;

const nullableString = (): FieldSpec => ({
  kind: "nullable_string",
  defaultValue: () => null,
});
const optionalString = (): FieldSpec => ({kind: "string", defaultValue: () => ""});
const stringList = (): FieldSpec => ({kind: "string_list", defaultValue: () => []});
const attributes = (): FieldSpec => ({kind: "object", defaultValue: () => ({})});

const SCHEMAS = new Map<string, Schema>([
  [
    "action.intent",
    {
      schema_version: {
        kind: "literal",
        values: ["harness/action-intent/v1"],
        defaultValue: () => "harness/action-intent/v1",
      },
      action_id: {kind: "string", defaultFactory: "action_id"},
      subgoal_id: nullableString(),
      skill_id: nullableString(),
      tool: nullableString(),
      description: optionalString(),
      expected_observations: stringList(),
      success_conditions: stringList(),
      replan_conditions: stringList(),
    },
  ],
  [
    "world.observe",
    {
      id: nullableString(),
      type: {kind: "string", required: true, minLength: 1},
      content: attributes(),
      confidence: {kind: "nullable_float", defaultValue: () => null, min: 0, max: 1},
      summary: nullableString(),
      source: nullableString(),
    },
  ],
  [
    "world.hypothesis",
    {
      id: nullableString(),
      statement: {kind: "string", required: true, minLength: 1},
      confidence: {kind: "float", defaultValue: () => 0.5, min: 0, max: 1},
      status: {
        kind: "literal",
        values: ["open", "supported", "refuted", "superseded"],
        defaultValue: () => "open",
      },
      blocked_by: stringList(),
      attributes: attributes(),
    },
  ],
  [
    "world.capability",
    {
      id: nullableString(),
      type: {kind: "string", required: true, minLength: 1},
      subject: nullableString(),
      scope: nullableString(),
      attributes: attributes(),
    },
  ],
  [
    "world.artifact",
    {
      id: nullableString(),
      type: {kind: "string", required: true, minLength: 1},
      uri: nullableString(),
      attributes: attributes(),
    },
  ],
  [
    "world.failure",
    {
      id: nullableString(),
      type: {kind: "string", required: true, minLength: 1},
      message: {kind: "string", required: true, minLength: 1},
      action_id: nullableString(),
      recoverable: {kind: "nullable_bool", defaultValue: () => null},
      attributes: attributes(),
    },
  ],
]);

export function newActionId(): string {
  return `action_${randomUUID().replaceAll("-", "")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function fail(message: string): ValidationFailure {
  return {ok: false, kind: "validation_error", message};
}

function checkNumber(value: unknown, spec: FieldSpec): number | ValidationFailure {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fail("Input should be a valid number");
  }
  if (spec.min !== undefined && value < spec.min) {
    return fail(`Input should be greater than or equal to ${spec.min}`);
  }
  if (spec.max !== undefined && value > spec.max) {
    return fail(`Input should be less than or equal to ${spec.max}`);
  }
  return value;
}

function checkString(value: unknown, spec: FieldSpec): string | ValidationFailure {
  if (typeof value !== "string") return fail("Input should be a valid string");
  if (spec.minLength !== undefined && charLength(value) < spec.minLength) {
    return fail(`String should have at least ${spec.minLength} character`);
  }
  return value;
}

function checkField(
  field: string,
  raw: unknown,
  spec: FieldSpec,
): {ok: true; value: unknown} | ValidationFailure {
  switch (spec.kind) {
    case "string": {
      const checked = checkString(raw, spec);
      if (typeof checked !== "string") return checked;
      return {ok: true, value: checked};
    }
    case "nullable_string": {
      if (raw === null) return {ok: true, value: null};
      const checked = checkString(raw, spec);
      if (typeof checked !== "string") return checked;
      return {ok: true, value: checked};
    }
    case "string_list": {
      if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
        return fail(`${field}: Input should be a valid list`);
      }
      return {ok: true, value: [...(raw as string[])]};
    }
    case "object": {
      if (!isRecord(raw)) return fail(`${field}: Input should be a valid dictionary`);
      return {ok: true, value: raw};
    }
    case "literal": {
      if (typeof raw !== "string" || !(spec.values ?? []).includes(raw)) {
        return fail(`${field}: Input should be one of the allowed values`);
      }
      return {ok: true, value: raw};
    }
    case "nullable_float": {
      if (raw === null) return {ok: true, value: null};
      const checked = checkNumber(raw, spec);
      if (typeof checked !== "number") return checked;
      return {ok: true, value: checked};
    }
    case "float": {
      const checked = checkNumber(raw, spec);
      if (typeof checked !== "number") return checked;
      return {ok: true, value: checked};
    }
    case "nullable_bool": {
      if (raw === null) return {ok: true, value: null};
      if (typeof raw !== "boolean") return fail(`${field}: Input should be a valid boolean`);
      return {ok: true, value: raw};
    }
  }
}

export function normalizeTypedEvent(eventType: string, data: unknown): ValidationResult {
  const schema = SCHEMAS.get(eventType);
  if (schema === undefined) {
    return {
      ok: false,
      kind: "unknown_event",
      message: `no schema registered for typed event: ${eventType}`,
    };
  }
  if (!isRecord(data)) {
    return fail("Input should be a valid dictionary");
  }
  const normalized: Record<string, unknown> = {};
  for (const [field, spec] of Object.entries(schema)) {
    if (!Object.hasOwn(data, field)) {
      if (spec.required) return fail(`${field}: Field required`);
      if (spec.defaultFactory === "action_id") {
        normalized[field] = newActionId();
      } else {
        normalized[field] = spec.defaultValue === undefined
          ? null
          : spec.defaultValue();
      }
      continue;
    }
    const checked = checkField(field, data[field], spec);
    if (!checked.ok) return checked;
    normalized[field] = checked.value;
  }
  return {ok: true, data: normalized};
}
