import {request as httpRequest} from "node:http";
import type {ClientRequest, IncomingMessage} from "node:http";
import {request as httpsRequest} from "node:https";

export class RequestTimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

export class RequestAbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortError";
  }
}

export interface HttpResponse {
  status: number;
  body: Buffer;
  truncated: boolean;
}

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  errorLimit?: number;
  signal?: AbortSignal;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

/**
 * One bounded HTTP request. Redirects are returned as their 3xx status, never
 * followed. Non-2xx bodies are read up to errorLimit bytes; 2xx bodies up to
 * maxBytes + 1 so the caller can reject an oversized response.
 */
export function httpRequestText(url: string, options: HttpRequestOptions): Promise<HttpResponse> {
  let target: URL;
  try {
    target = new URL(url);
  } catch (error) {
    return Promise.reject(error);
  }
  const transporter = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;
    let request: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (options.signal && abortListener) {
        options.signal.removeEventListener("abort", abortListener);
      }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const fail = (error: Error) => finish(() => {
      try { response?.destroy(); } catch { /* already closed */ }
      try { request?.destroy(); } catch { /* already closed */ }
      reject(error);
    });
    const succeed = (value: HttpResponse) => finish(() => {
      try { response?.destroy(); } catch { /* already closed */ }
      try { request?.destroy(); } catch { /* already closed */ }
      resolve(value);
    });
    try {
      const headers: Record<string, string> = {...(options.headers ?? {})};
      if (options.body !== undefined && !hasHeader(headers, "content-length")) {
        headers["content-length"] = String(Buffer.byteLength(options.body, "utf8"));
      }
      request = transporter(
        target,
        {method: options.method ?? "GET", headers},
        (res: IncomingMessage) => {
          response = res;
          const status = res.statusCode ?? 0;
          const success = status >= 200 && status < 300;
          const budget = success ? options.maxBytes + 1 : (options.errorLimit ?? 0);
          if (budget <= 0) {
            succeed({status, body: Buffer.alloc(0), truncated: false});
            return;
          }
          const chunks: Buffer[] = [];
          let length = 0;
          let truncated = false;
          const complete = () => succeed({
            status,
            body: Buffer.concat(chunks, length),
            truncated,
          });
          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            const remaining = budget - length;
            if (chunk.length > remaining) {
              const piece = chunk.subarray(0, remaining);
              chunks.push(piece);
              length += piece.length;
              truncated = true;
              complete();
              return;
            }
            chunks.push(chunk);
            length += chunk.length;
            if (length === budget) {
              if (success) truncated = true;
              complete();
            }
          });
          res.on("end", () => {
            if (!settled) complete();
          });
          res.on("error", (error: Error) => fail(error));
          res.on("close", () => {
            if (!settled) fail(new Error("response closed before completion"));
          });
        },
      );
      request.on("error", (error: Error) => fail(error));
      if (options.signal) {
        abortListener = () => fail(new RequestAbortedError());
        if (options.signal.aborted) {
          abortListener();
          return;
        }
        options.signal.addEventListener("abort", abortListener, {once: true});
      }
      timer = setTimeout(() => fail(new RequestTimeoutError()), options.timeoutMs);
      if (options.body !== undefined) request.write(options.body);
      request.end();
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
