import {createServer} from "node:http";
import type {IncomingMessage, ServerResponse} from "node:http";
import {request as httpRequest} from "node:http";
import {request as httpsRequest} from "node:https";
import {chmodSync, closeSync, fsyncSync, openSync, writeSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {redact} from "./commander.mts";
import type {Logger} from "./config.mts";
import {
  activeCredential,
  credentialSecretValues,
  loadOrCreateCredentials,
  rotateCredential,
} from "./credentials.mts";
import {
  atomicWriteText,
  ensureStateDir,
  readJsonState,
  stateDir,
} from "./runtime_state.mts";
import {errorName} from "./util.mts";
import {normalizeModelBaseUrl} from "./model_config.mts";

export const MODEL_EVENTS_FILE = "model-events.jsonl";
export const MODEL_MARKER_FILE = "model-marker.json";
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 512 * 1024;

export type ModelEventKind =
  | "auth"
  | "quota"
  | "rate_limit"
  | "upstream_error"
  | "client_error";

export type ModelEventAction =
  | "observe"
  | "rotated"
  | "rotate_denied"
  | "relaunch";

export interface ModelCredentialEvent {
  id: string;
  ts: string;
  kind: ModelEventKind;
  action: ModelEventAction;
  status: number;
  error_type?: string | undefined;
  code?: string | undefined;
  message?: string | undefined;
  generation?: number | undefined;
}

export interface ModelMarker {
  version: 1;
  pending: boolean;
  event: ModelCredentialEvent | null;
  updated_at: string;
}

export function modelEventsPath(env: NodeJS.ProcessEnv): string {
  return join(stateDir(env), MODEL_EVENTS_FILE);
}

export function modelMarkerPath(env: NodeJS.ProcessEnv): string {
  return join(stateDir(env), MODEL_MARKER_FILE);
}

function newEventId(): string {
  return `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function redactMessage(text: string, env: NodeJS.ProcessEnv): string {
  const state = loadOrCreateCredentials(env);
  const secrets = [...credentialSecretValues(state), ...(env.MODEL_API_KEY ? [env.MODEL_API_KEY] : [])];
  const cleaned = redact(text, secrets).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return cleaned.length > 400 ? cleaned.slice(0, 397) + "..." : cleaned;
}

function recordModelEvent(
  env: NodeJS.ProcessEnv,
  input: Omit<ModelCredentialEvent, "id" | "ts">,
  marker: boolean,
): ModelCredentialEvent {
  ensureStateDir(env);
  const event: ModelCredentialEvent = {
    id: newEventId(),
    ts: new Date().toISOString(),
    kind: input.kind,
    action: input.action,
    status: input.status,
    error_type: input.error_type,
    code: input.code,
    message: input.message ? redactMessage(input.message, env) : undefined,
    generation: input.generation,
  };
  const path = modelEventsPath(env);
  const descriptor = openSync(path, "a", 0o600);
  try {
    writeSync(descriptor, JSON.stringify(event) + "\n");
    fsyncSync(descriptor);
    chmodSync(path, 0o600);
  } finally {
    closeSync(descriptor);
  }
  if (marker) writeModelMarker(env, event);
  return event;
}

export function writeModelMarker(env: NodeJS.ProcessEnv, event: ModelCredentialEvent): void {
  ensureStateDir(env);
  const marker: ModelMarker = {
    version: 1,
    pending: true,
    event,
    updated_at: new Date().toISOString(),
  };
  atomicWriteText(modelMarkerPath(env), JSON.stringify(marker, null, 2) + "\n", 0o600);
}

export function readModelMarker(env: NodeJS.ProcessEnv): ModelMarker {
  const marker = readJsonState<ModelMarker | null>(modelMarkerPath(env), null);
  if (!marker) {
    return {version: 1, pending: false, event: null, updated_at: new Date().toISOString()};
  }
  if (marker.version !== 1 || typeof marker.pending !== "boolean") {
    throw new Error(`invalid model marker at ${modelMarkerPath(env)}`);
  }
  return marker;
}

export function ackModelMarker(env: NodeJS.ProcessEnv, id?: string): boolean {
  const marker = readModelMarker(env);
  if (!marker.pending || !marker.event) return false;
  if (id && marker.event.id !== id) return false;
  atomicWriteText(
    modelMarkerPath(env),
    JSON.stringify(
      {version: 1, pending: false, event: null, updated_at: new Date().toISOString()},
      null,
      2,
    ) + "\n",
    0o600,
  );
  return true;
}

/** Consume (read and acknowledge) the latest pending model credential marker. */
export function consumeModelMarker(env: NodeJS.ProcessEnv): ModelCredentialEvent | null {
  const marker = readModelMarker(env);
  if (!marker.pending || !marker.event) return null;
  ackModelMarker(env, marker.event.id);
  return marker.event;
}

function isHopByHop(name: string): boolean {
  return new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]).has(name.toLowerCase());
}

function classifyError(
  status: number,
  body: Buffer,
): {
  kind: ModelEventKind;
  error_type?: string | undefined;
  code?: string | undefined;
  message?: string | undefined;
} {
  let errorType: string | undefined;
  let code: string | undefined;
  let message: string | undefined;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const error = typeof record["error"] === "object" && record["error"] !== null
        ? record["error"] as Record<string, unknown>
        : record;
      if (typeof error["type"] === "string") errorType = error["type"];
      if (typeof error["code"] === "string") code = error["code"];
      if (typeof error["message"] === "string") message = error["message"];
    }
  } catch {
    message = body.toString("utf8").slice(0, 300);
  }
  const haystack = `${errorType ?? ""} ${code ?? ""} ${message ?? ""}`;
  if (status === 401 || status === 403) return {kind: "auth", error_type: errorType, code, message};
  if (status === 402) return {kind: "quota", error_type: errorType, code, message};
  if (status === 429) return {kind: "rate_limit", error_type: errorType, code, message};
  if (status >= 500) return {kind: "upstream_error", error_type: errorType, code, message};
  if (/context_length_exceeded|context length|maximum context|max_tokens|too many tokens/i.test(haystack)) {
    return {kind: "client_error", error_type: errorType, code, message};
  }
  if (/insufficient|balance|quota|exceeded|arrearage|billing|payment|欠费|余额/i.test(haystack)) {
    return {kind: "quota", error_type: errorType, code, message};
  }
  if (/invalid.{0,12}(api.?key|token)|unauthori[sz]ed|authentication/i.test(haystack)) {
    return {kind: "auth", error_type: errorType, code, message};
  }
  if (status >= 400) return {kind: "client_error", error_type: errorType, code, message};
  return {kind: "upstream_error", error_type: errorType, code, message};
}

function upstreamTarget(baseUrl: string, requestUrl: string): URL {
  const base = new URL(normalizeModelBaseUrl(baseUrl));
  const parsed = new URL(requestUrl || "/", "http://localhost");
  let path = parsed.pathname || "/";
  if (path === "/v1") path = "/";
  else if (path.startsWith("/v1/")) path = path.slice(3);
  if (!path.startsWith("/")) path = "/" + path;
  const basePath = base.pathname.replace(/\/+$/, "");
  return new URL(`${base.origin}${basePath}${path}${parsed.search}`);
}

function clientErrorBody(body: Buffer, env: NodeJS.ProcessEnv): Buffer {
  const state = loadOrCreateCredentials(env);
  const secrets = [
    ...credentialSecretValues(state),
    ...(env.MODEL_API_KEY ? [env.MODEL_API_KEY] : []),
  ];
  const text = redact(body.toString("utf8"), secrets);
  return Buffer.from(text, "utf8");
}

interface UpstreamResponse {
  status: number;
  headers: IncomingMessage["headers"];
  stream: IncomingMessage;
}

function forwardRequest(
  target: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer,
  timeoutMs = 600_000,
): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = transport(
      target,
      {
        method,
        headers: {
          ...headers,
          ...(body.length > 0 ? {"content-length": String(body.length)} : {}),
        },
        timeout: timeoutMs,
      },
      (response) => {
        resolve({
          status: response.statusCode ?? 502,
          headers: response.headers,
          stream: response,
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("upstream timeout")));
    request.on("error", (error) => reject(error));
    if (body.length > 0) request.write(body);
    request.end();
  });
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_REQUEST_BYTES) throw new Error("model proxy request too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readBuffered(stream: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total <= limit) chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function sendBuffered(
  res: ServerResponse,
  status: number,
  headers: IncomingMessage["headers"],
  body: Buffer,
): void {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || isHopByHop(key)) continue;
    if (key.toLowerCase() === "content-length" || key.toLowerCase() === "content-encoding") continue;
    out[key] = value;
  }
  out["content-type"] = headers["content-type"] ?? "application/json";
  out["content-length"] = String(body.length);
  res.writeHead(status, out);
  res.end(body);
}

export interface ModelProxyOptions {
  env: NodeJS.ProcessEnv;
  log?: Logger;
  port?: number;
  host?: string;
}

export interface RunningModelProxy {
  url: string;
  port: number;
  close: () => Promise<void>;
}

/** Start a loopback OpenAI-compatible proxy that injects the protected key. */
export async function startModelProxy(options: ModelProxyOptions): Promise<RunningModelProxy> {
  const env = options.env;
  const log = options.log ?? (() => undefined);
  const initial = loadOrCreateCredentials(env);
  if (!initial) throw new Error("no model credentials available for proxy");
  const host = options.host ?? "127.0.0.1";

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      log(`model proxy error: ${errorName(error)}`);
      if (!res.headersSent) {
        const text = JSON.stringify({
          error: {type: "arena_model_proxy_error", message: "upstream request failed"},
        });
        res.writeHead(502, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(text)),
        });
        res.end(text);
      } else {
        res.end();
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const state = loadOrCreateCredentials(env);
    if (!state) {
      const text = JSON.stringify({
        error: {type: "arena_model_proxy_error", message: "model credentials unavailable"},
      });
      res.writeHead(503, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(text)),
      });
      res.end(text);
      return;
    }
    let body: Buffer;
    try {
      body = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);
    } catch {
      const text = JSON.stringify({
        error: {type: "arena_model_proxy_error", message: "bad request"},
      });
      res.writeHead(400, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(text)),
      });
      res.end(text);
      return;
    }

    const makeHeaders = (apiKey: string): Record<string, string> => {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (isHopByHop(lower) || lower === "host" || lower === "content-length") continue;
        if (lower === "authorization" || lower === "x-api-key" || lower === "accept-encoding") continue;
        headers[lower] = Array.isArray(value) ? value.join(", ") : String(value);
      }
      headers["authorization"] = `Bearer ${apiKey}`;
      if (req.headers["x-api-key"] !== undefined) headers["x-api-key"] = apiKey;
      return headers;
    };

    const forward = (baseUrl: string, apiKey: string): Promise<UpstreamResponse> =>
      forwardRequest(
        upstreamTarget(baseUrl, req.url ?? "/"),
        method,
        makeHeaders(apiKey),
        body,
      );

    let active = activeCredential(state);
    let upstream: UpstreamResponse;
    try {
      upstream = await forward(active.base_url, active.api_key);
    } catch (error) {
      recordModelEvent(
        env,
        {
          kind: "upstream_error",
          action: "observe",
          status: 502,
          message: errorName(error),
        },
        false,
      );
      const text = JSON.stringify({
        error: {type: "arena_model_proxy_error", message: "upstream request failed"},
      });
      res.writeHead(502, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(text)),
      });
      res.end(text);
      return;
    }

    const streamSuccess = (response: UpstreamResponse): void => {
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (value === undefined || isHopByHop(key)) continue;
        if (key.toLowerCase() === "content-length") continue;
        headers[key] = value;
      }
      res.writeHead(response.status, headers);
      response.stream.pipe(res);
      response.stream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
    };

    if (upstream.status >= 200 && upstream.status < 300) {
      streamSuccess(upstream);
      return;
    }
    const errorBody = await readBuffered(upstream.stream, MAX_ERROR_BYTES);
    const classification = classifyError(upstream.status, errorBody);
    if (classification.kind !== "auth" && classification.kind !== "quota") {
      recordModelEvent(
        env,
        {
          kind: classification.kind,
          action: "observe",
          status: upstream.status,
          error_type: classification.error_type,
          code: classification.code,
          message: classification.message,
        },
        false,
      );
      sendBuffered(res, upstream.status, upstream.headers, clientErrorBody(errorBody, env));
      return;
    }
    const rotation = rotateCredential(env);
    if (!rotation.rotated || !rotation.active) {
      recordModelEvent(
        env,
        {
          kind: classification.kind,
          action: "rotate_denied",
          status: upstream.status,
          error_type: classification.error_type,
          code: rotation.reason,
          message: classification.message,
          generation: rotation.generation,
        },
        true,
      );
      log(`model credential event: ${classification.kind} error; rotation denied (${rotation.reason})`);
      sendBuffered(res, upstream.status, upstream.headers, clientErrorBody(errorBody, env));
      return;
    }
    active = rotation.active;
    let retry: UpstreamResponse;
    try {
      retry = await forward(active.base_url, active.api_key);
    } catch (error) {
      recordModelEvent(
        env,
        {
          kind: "upstream_error",
          action: "relaunch",
          status: 502,
          message: errorName(error),
          generation: rotation.generation,
        },
        true,
      );
      sendBuffered(res, upstream.status, upstream.headers, clientErrorBody(errorBody, env));
      return;
    }
    if (retry.status >= 200 && retry.status < 300) {
      recordModelEvent(
        env,
        {
          kind: classification.kind,
          action: "rotated",
          status: upstream.status,
          error_type: classification.error_type,
          code: classification.code,
          message: classification.message,
          generation: rotation.generation,
        },
        true,
      );
      log(`model credential rotated to generation ${rotation.generation}`);
      streamSuccess(retry);
      return;
    }
    const retryBody = await readBuffered(retry.stream, MAX_ERROR_BYTES);
    const retryClass = classifyError(retry.status, retryBody);
    recordModelEvent(
      env,
      {
        kind: retryClass.kind,
        action: "relaunch",
        status: retry.status,
        error_type: retryClass.error_type,
        code: retryClass.code,
        message: retryClass.message,
        generation: rotation.generation,
      },
      true,
    );
    sendBuffered(res, retry.status, retry.headers, clientErrorBody(retryBody, env));
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("cannot determine model proxy port");
  }
  return {
    url: `http://${host}:${address.port}/v1`,
    port: address.port,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
