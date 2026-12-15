import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {RpcEngine, decodeSpecial, encodeError} from "./rpc.mts";

function serve(): void {
  const engine = new RpcEngine();
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let id: unknown = null;
      let response: Record<string, unknown>;
      try {
        const request = JSON.parse(line) as Record<string, unknown>;
        id = request["id"] ?? null;
        const args = decodeSpecial(request["args"] ?? {});
        const result = engine.handle(String(request["op"]), args);
        response = {id, ok: true, result};
      } catch (error) {
        response = {id, ok: false, error: encodeError(error)};
      }
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
  const shutdown = () => {
    engine.closeAll();
    process.exit(0);
  };
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const invoked = process.argv[1];
const isMain = invoked !== undefined &&
  import.meta.url === pathToFileURL(resolve(invoked)).href;
if (isMain || process.argv.includes("--rpc")) serve();
