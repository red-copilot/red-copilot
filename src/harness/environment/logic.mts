export class EnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvironmentError";
  }
}

const PY_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

function pyStrip(value: string): string {
  return value.replace(PY_STRIP, "");
}

function pySplitlines(value: string): string[] {
  if (value.length === 0) return [];
  const lines = value.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function providerPlan(provider: string): {kind: "none" | "docker-compose"} {
  if (provider === "none") return {kind: "none"};
  if (provider === "docker-compose") return {kind: "docker-compose"};
  throw new EnvironmentError(`unsupported environment provider: ${provider}`);
}

export function projectName(runId: string): string {
  const replaced = (`rh_${runId.toLowerCase()}`).replace(/-/g, "_");
  return Array.from(replaced).slice(0, 48).join("");
}

export function composeCommand(
  projectNameValue: string,
  manifest: string,
  args: readonly string[],
): string[] {
  return ["docker", "compose", "-p", projectNameValue, "-f", manifest, ...args];
}

export function composeError(args: readonly string[], stderr: string): string {
  return `docker compose ${args.join(" ")} failed: ${pyStrip(stderr)}`;
}

export function validateResume(expectedStdout: string, existingStdout: string): null {
  const expected = new Set(pySplitlines(expectedStdout));
  const existing = new Set(pySplitlines(existingStdout));
  if (expected.size === 0) {
    throw new EnvironmentError("cannot resume: existing Compose services were not found");
  }
  for (const service of expected) {
    if (!existing.has(service)) {
      throw new EnvironmentError("cannot resume: existing Compose services were not found");
    }
  }
  return null;
}

export function stopPlan(preserveState: boolean): {args: string[]; timeout: number} {
  return preserveState
    ? {args: ["stop"], timeout: 180}
    : {args: ["down", "-v", "--remove-orphans"], timeout: 180};
}
