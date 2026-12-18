import {chmodSync, mkdirSync, writeFileSync} from "node:fs";
import {connect} from "node:net";
import {join} from "node:path";
import type {Logger} from "./config.mts";

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!/^[+-]?\d+$/.test(raw)) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Normalize an OpenAI-compatible base URL without discarding provider paths. */
export function normalizeModelBaseUrl(raw: string): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/chat/completions")) {
    pathname = pathname.slice(0, -"/chat/completions".length);
  }
  if (!pathname || pathname === "/") pathname = "/v1";
  return `${parsed.origin}${pathname}`;
}

export function modelChatCompletionsUrl(raw: string): string {
  return `${normalizeModelBaseUrl(raw)}/chat/completions`;
}

export function writeModelConfigFiles(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = () => undefined,
): void {
  const base = normalizeModelBaseUrl(env.MODEL_BASE_URL ?? "");
  const contextWindow = positiveInt(env, "MODEL_CONTEXT_WINDOW", 200_000);
  const maxTokens = positiveInt(env, "MODEL_MAX_TOKENS", 65_536);
  // Compaction triggers at contextWindow - reserveTokens. Keeping the reserve
  // independent from maxTokens (rather than at 65536 against a 1M window)
  // prevents hundreds of thousands of tokens accumulating before a summary.
  const requestedReserve = positiveInt(env, "MODEL_COMPACTION_RESERVE_TOKENS", 32_000);
  const reserveTokens = Math.min(requestedReserve, Math.max(1, Math.floor(contextWindow / 2)));
  const modelName = (env.MODEL_NAME ?? "").trim();
  const modelConfig: Record<string, unknown> = {
    id: modelName,
    reasoning: true,
    contextWindow,
    maxTokens,
  };
  // A platform proxy URL may not contain deepseek.com, so declare the wire
  // format explicitly for DeepSeek models; Pi then sends thinking:{type:enabled}
  // and preserves reasoning content on assistant messages.
  const loweredName = modelName.toLowerCase();
  const loweredBase = base.toLowerCase();
  if (loweredName.includes("deepseek") || loweredBase.includes("deepseek")) {
    modelConfig.compat = {
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
    };
  }
  const config = {
    providers: {
      arena: {
        baseUrl: base,
        api: "openai-completions",
        apiKey: "${MODEL_API_KEY}",
        models: [modelConfig],
      },
    },
  };
  const agentDir = (env.PI_CODING_AGENT_DIR ?? "/work/pi-agent").trim();
  mkdirSync(agentDir, {recursive: true});
  const modelsPath = join(agentDir, "models.json");
  writeFileSync(modelsPath, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o640,
  });
  chmodSync(modelsPath, 0o640);
  const rawThinking = (env.ARENA_THINKING ?? "medium").trim();
  const thinking = new Set([
    "off", "minimal", "low", "medium", "high", "xhigh", "max",
  ]).has(rawThinking)
    ? rawThinking
    : "medium";
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        defaultThinkingLevel: thinking,
        compaction: {enabled: true, reserveTokens},
      },
      null,
      2,
    ) + "\n",
    {encoding: "utf8", mode: 0o640},
  );
  chmodSync(settingsPath, 0o640);
  log(
    `[arena] model provider configured: ${modelName} ` +
      `(context ${contextWindow}, compact reserve ${reserveTokens})`,
  );
}

function probeLoopback(port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({host: "127.0.0.1", port});
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function prepareVshellMcp(
  env: NodeJS.ProcessEnv,
  options: {port?: number; readyPath?: string} = {},
): Promise<boolean> {
  const port = options.port ?? 19080;
  const ready = await probeLoopback(port);
  const agentDir = (env.PI_CODING_AGENT_DIR ?? "/work/pi-agent").trim();
  if (ready) {
    mkdirSync(agentDir, {recursive: true});
    const path = join(agentDir, "mcp.json");
    writeFileSync(
      path,
      JSON.stringify(
        {
          mcpServers: {
            vshell: {
              type: "stdio",
              command: "mcp-remote",
              args: [`http://127.0.0.1:${port}/sse`],
              exposure: "deferred",
            },
          },
        },
        null,
        2,
      ) + "\n",
      {encoding: "utf8", mode: 0o640},
    );
    chmodSync(path, 0o640);
  }
  const readyPath = options.readyPath ?? "/tmp/arena-mcp-ready";
  writeFileSync(readyPath, ready ? "1" : "0", {encoding: "utf8"});
  return ready;
}

export async function prepareRuntime(
  env: NodeJS.ProcessEnv,
  log: Logger = (line) => process.stderr.write(line + "\n"),
): Promise<boolean> {
  writeModelConfigFiles(env, log);
  const ready = await prepareVshellMcp(env);
  log(
    ready
      ? "[arena] vshell bridge ready; mcp.json written"
      : "[arena] vshell bridge unavailable; MCP disabled",
  );
  return ready;
}
