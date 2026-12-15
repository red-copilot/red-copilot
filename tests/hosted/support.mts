import {createServer} from "node:http";
import type {IncomingMessage, ServerResponse} from "node:http";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {TestContext} from "node:test";

export interface ServerRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface TestServer {
  url: string;
  requests: ServerRequest[];
  close: () => Promise<void>;
}

export async function startServer(
  handler: (request: ServerRequest, response: ServerResponse) => void | Promise<void>,
): Promise<TestServer> {
  const requests: ServerRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: ServerRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(entry);
      try {
        const result = handler(entry, res);
        if (result instanceof Promise) {
          result.catch(() => {
            try { res.destroy(); } catch { /* already closed */ }
          });
        }
      } catch {
        try { res.destroy(); } catch { /* already closed */ }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test server has no address");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export function tempDir(t: TestContext, prefix = "hosted-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
