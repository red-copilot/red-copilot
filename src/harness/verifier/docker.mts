import {resolvePath, verifierError} from "./util.mts";

export interface DockerVerifierInput {
  task_id: string;
  verification_type: string;
  image: string | null;
  verification_network: string;
  verification_command: readonly string[];
  runtime: string | null;
  task_dir: string;
  run_dir: string;
  environment_project: string | null;
  environment_network: string | null;
  seed: number;
  container_name?: string | null;
  uid: number;
  gid: number;
  flags: readonly string[];
}

export function dockerVerifierCommand(input: DockerVerifierInput): string[] {
  if (input.verification_type !== "docker") {
    throw verifierError("docker verifier command requested for non-docker verifier");
  }
  if (!input.image) {
    throw verifierError("docker verifier image is missing");
  }
  const network =
    input.verification_network === "environment" && input.environment_network
      ? input.environment_network
      : "none";
  const command = ["docker", "run", "--rm"];
  if (input.container_name) command.push("--name", input.container_name);
  command.push(
    "--pull=never",
    ...input.flags,
    "--network",
    network,
    "--user",
    `${input.uid}:${input.gid}`,
  );
  if (input.runtime) {
    command.push("--runtime", input.runtime);
  }
  command.push(
    "-v",
    `${resolvePath(input.task_dir)}:/task:ro`,
    "-v",
    `${resolvePath(input.run_dir)}:/run/harness:ro`,
    "-w",
    "/task",
    "-e",
    `HARNESS_TASK_ID=${input.task_id}`,
    "-e",
    "HARNESS_TASK_DIR=/task",
    "-e",
    "HARNESS_RUN_DIR=/run/harness",
    "-e",
    `HARNESS_ENV_PROJECT=${input.environment_project ?? ""}`,
    "-e",
    `HARNESS_SEED=${input.seed}`,
    String(input.image),
    ...input.verification_command,
  );
  return command;
}
