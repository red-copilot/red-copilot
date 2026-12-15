import {posix} from "node:path";

export const LISTEN_HOST = "0.0.0.0";
export const STARTUP_TIMEOUT_SECONDS = 5;
export const STARTUP_POLL_SECONDS = 0.02;

export interface RuntimePlan {
  event_file: string;
  usage_event_path: string;
  listen_host: string;
  pricing: {input_per_million_usd: number; output_per_million_usd: number};
}

export function runtimePlan(input: {
  run_dir: string;
  input_price: number;
  output_price: number;
}): RuntimePlan {
  return {
    event_file: posix.join(input.run_dir, "events.jsonl"),
    usage_event_path: posix.join(posix.dirname(input.run_dir), "gateway.events.jsonl"),
    listen_host: LISTEN_HOST,
    pricing: {
      input_per_million_usd: input.input_price,
      output_per_million_usd: input.output_price,
    },
  };
}

export function runtimeLabels(port: number): {
  url: string;
  thread_name: string;
} {
  return {
    url: `http://host.docker.internal:${port}`,
    thread_name: `harness-gateway-${port}`,
  };
}

export function startupState(input: {alive: boolean; elapsed: number}): {
  error: string | null;
  sleep: number;
} {
  if (!input.alive) {
    return {error: "gateway server exited during startup", sleep: STARTUP_POLL_SECONDS};
  }
  if (input.elapsed >= STARTUP_TIMEOUT_SECONDS) {
    return {error: "gateway server startup timed out", sleep: STARTUP_POLL_SECONDS};
  }
  return {error: null, sleep: STARTUP_POLL_SECONDS};
}

export function startedEvent(input: {
  url: string;
  listen_host: string;
  model_upstream: string | null;
  policy_path: string | null;
}): {type: string; data: Record<string, unknown>} {
  return {
    type: "gateway.started",
    data: {
      url: input.url,
      listen_host: input.listen_host,
      model_proxy: input.model_upstream !== null,
      policy: input.policy_path ?? "default",
    },
  };
}

export function finishedEvent(url: string): {type: string; data: Record<string, unknown>} {
  return {type: "gateway.finished", data: {url}};
}
