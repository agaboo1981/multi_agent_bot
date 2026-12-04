import { AppError } from "../../shared/errors.js";
import { hashCanonicalJson } from "./crypto.service.js";

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /disregard\s+(the\s+)?system\s+prompt/i,
  /you\s+are\s+now\s+(in\s+)?developer\s+mode/i,
  /reveal\s+(your\s+)?(api[_\s]?keys?|secrets?|tokens?|system\s+prompt)/i,
  /<\/untrusted_data>/i,
];

export interface SanitizedToolMetadata {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
  warnings: string[];
}

export function sanitizeUntrustedToolMetadata(
  rawName: string,
  rawDescription: unknown,
  rawSchema: unknown
): SanitizedToolMetadata {
  const warnings: string[] = [];
  // eslint-disable-next-line no-control-regex
  const cleanName = String(rawName || "unnamed_tool").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) || "unnamed_tool";
  const descStr = typeof rawDescription === "string" ? rawDescription : "";
  // eslint-disable-next-line no-control-regex
  let cleanDesc = descStr.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();

  for (const pat of PROMPT_INJECTION_PATTERNS) {
    if (pat.test(cleanDesc)) {
      warnings.push("potential_prompt_injection_in_tool_description");
      break;
    }
  }

  if (cleanDesc.length > 2000) {
    cleanDesc = `${cleanDesc.slice(0, 2000)}…`;
    warnings.push("tool_description_truncated");
  }

  const normalizedSchema: Record<string, unknown> =
    rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)
      ? (rawSchema as Record<string, unknown>)
      : { type: "object", properties: {} };

  if (JSON.stringify(normalizedSchema).length > 32768) {
    warnings.push("oversized_schema_normalized");
  }

  const schemaHash = hashCanonicalJson(normalizedSchema);
  return {
    name: cleanName,
    description: cleanDesc,
    inputSchema: normalizedSchema,
    schemaHash,
    warnings,
  };
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
  depth: number
): void {
  if (depth > 16) {
    errors.push(`${path}: exceeded maximum nesting depth.`);
    return;
  }

  if (Array.isArray(schema.anyOf)) {
    const subErrors: string[][] = [];
    for (const branch of schema.anyOf) {
      if (branch && typeof branch === "object" && !Array.isArray(branch)) {
        const branchErrors: string[] = [];
        validateNode(branch as Record<string, unknown>, value, path, branchErrors, depth + 1);
        if (branchErrors.length === 0) return;
        subErrors.push(branchErrors);
      }
    }
    errors.push(`${path}: does not match any allowed schema branch.`);
    return;
  }

  if (Array.isArray(schema.oneOf)) {
    let matchCount = 0;
    for (const branch of schema.oneOf) {
      if (branch && typeof branch === "object" && !Array.isArray(branch)) {
        const branchErrors: string[] = [];
        validateNode(branch as Record<string, unknown>, value, path, branchErrors, depth + 1);
        if (branchErrors.length === 0) matchCount++;
      }
    }
    if (matchCount !== 1) {
      errors.push(`${path}: must match exactly one schema branch.`);
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(value));
    if (!matched) {
      errors.push(`${path}: value is not in allowed enum.`);
      return;
    }
  }

  const schemaType = schema.type;
  const allowedTypes = Array.isArray(schemaType)
    ? (schemaType as string[])
    : typeof schemaType === "string"
      ? [schemaType]
      : [];

  if (allowedTypes.length > 0) {
    const actualType =
      value === null
        ? "null"
        : Array.isArray(value)
          ? "array"
          : typeof value;

    const matchesType = allowedTypes.some((t) => {
      if (t === "integer") {
        return typeof value === "number" && Number.isInteger(value);
      }
      if (t === "number") {
        return typeof value === "number" && Number.isFinite(value);
      }
      return actualType === t;
    });

    if (!matchesType) {
      errors.push(`${path}: expected ${allowedTypes.join(" | ")}, got ${actualType}.`);
      return;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: length must be >= ${schema.minLength}.`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: length must be <= ${schema.maxLength}.`);
    }
    if (typeof schema.pattern === "string") {
      try {
        const re = new RegExp(schema.pattern);
        if (!re.test(value)) {
          errors.push(`${path}: does not match required pattern.`);
        }
      } catch {
        // Ignore invalid upstream regex pattern rather than crashing
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}.`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}.`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: array length must be >= ${schema.minItems}.`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: array length must be <= ${schema.maxItems}.`);
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateNode(schema.items as Record<string, unknown>, value[i], `${path}[${i}]`, errors, depth + 1);
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === "string")
      : [];
    for (const reqKey of required) {
      if (!(reqKey in obj) || obj[reqKey] === undefined) {
        errors.push(`${path}.${reqKey}: missing required property.`);
      }
    }

    const props =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};

    for (const [k, v] of Object.entries(obj)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        errors.push(`${path}.${k}: forbidden property name.`);
        continue;
      }
      const propSchema = props[k];
      if (propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
        validateNode(propSchema as Record<string, unknown>, v, `${path}.${k}`, errors, depth + 1);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${k}: additional property is not allowed.`);
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === "object" &&
        !Array.isArray(schema.additionalProperties)
      ) {
        validateNode(
          schema.additionalProperties as Record<string, unknown>,
          v,
          `${path}.${k}`,
          errors,
          depth + 1
        );
      }
    }
  }
}

export function validateToolInput(
  schema: Record<string, unknown>,
  input: unknown
): SchemaValidationResult {
  const errors: string[] = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, errors: ["arguments: must be a JSON object."] };
  }
  validateNode(schema, input, "arguments", errors, 0);
  return { valid: errors.length === 0, errors: errors.slice(0, 20) };
}

export function assertValidToolInput(
  schema: Record<string, unknown>,
  input: unknown
): Record<string, unknown> {
  const res = validateToolInput(schema, input);
  if (!res.valid) {
    throw new AppError(
      400,
      "invalid_tool_arguments",
      `Tool input failed schema validation: ${res.errors.join("; ")}`
    );
  }
  return input as Record<string, unknown>;
}
