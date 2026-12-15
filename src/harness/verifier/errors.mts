import {verifierError} from "./util.mts";

export function selectVerifier(type: string, network: string): "python" | "docker" {
  if (type === "python") {
    if (network !== "none") {
      throw verifierError(
        "Python verifiers cannot receive environment networking; use a Docker verifier",
      );
    }
    return "python";
  }
  if (type === "docker") return "docker";
  throw verifierError(`unsupported verifier type: ${type}`);
}

export function pythonTimeoutMessage(): string {
  return "Python verifier timed out";
}

export function dockerTimeoutMessage(): string {
  return "Docker verifier timed out";
}

export function runtimeUnavailableMessage(kind: string, errorName: string): string {
  return `${kind} verifier runtime unavailable: ${errorName}`;
}

export function exitMessage(returncode: number, stderr: string): string {
  return `verifier exited with ${returncode}: ${stderr.trim()}`;
}

export function missingResultMessage(): string {
  return "verifier produced no JSON result";
}

export function invalidResultMessage(detail: string): string {
  return `invalid verifier result: ${detail}`;
}
