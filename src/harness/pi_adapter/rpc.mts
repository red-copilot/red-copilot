import {
  buildPiArgs,
  buildPiCommand,
  buildPrompt,
  gatewayModelsJson,
  systemPromptPrefix,
} from "./config.mts";
import type {GatewayModelsInput, PiConfig} from "./config.mts";
import {
  assistantHasToolCall,
  assistantText,
  normalizeLine,
  refusalSignal,
  TOOL_OUTPUT_LIMIT,
  toolExitCode,
  toolOutputExcerpt,
} from "./normalize.mts";
import type {Fields} from "./util.mts";
import {AgentError, isRecord, pyTruthy} from "./util.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry));
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function decodePiConfig(value: unknown): PiConfig {
  const source: Fields = isRecord(value) ? value : {};
  return {
    binary: typeof source["binary"] === "string" ? source["binary"] : "",
    launcher_args: stringArray(source["launcher_args"]),
    provider: nullableString(source["provider"]),
    model: typeof source["model"] === "string" ? source["model"] : "",
    thinking: nullableString(source["thinking"]),
    tools: stringArray(source["tools"]),
    approve_project: pyTruthy(source["approve_project"]),
    context_files: pyTruthy(source["context_files"]),
    extensions: pyTruthy(source["extensions"]),
    harness_extension: pyTruthy(source["harness_extension"]),
    skills: pyTruthy(source["skills"]),
    prompt_templates: pyTruthy(source["prompt_templates"]),
    themes: pyTruthy(source["themes"]),
    mcp: pyTruthy(source["mcp"]),
    offline: pyTruthy(source["offline"]),
    extra_args: stringArray(source["extra_args"]),
  };
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "normalize.tool_output_excerpt": {
        const limit = data["limit"];
        return toolOutputExcerpt(
          data["event"],
          typeof limit === "number" ? limit : TOOL_OUTPUT_LIMIT,
        );
      }
      case "normalize.tool_exit_code":
        return toolExitCode(data["event"]);
      case "normalize.assistant_text":
        return assistantText(data["message"]);
      case "normalize.assistant_has_tool_call":
        return assistantHasToolCall(data["message"]);
      case "normalize.refusal_signal":
        return refusalSignal(data["message"]);
      case "normalize.normalize_line": {
        const line = typeof data["line"] === "string" ? data["line"] : String(data["line"] ?? "");
        const now = typeof data["now"] === "number" ? data["now"] : 0;
        return normalizeLine(line, {
          model: nullableString(data["model"]),
          accountModel: pyTruthy(data["account_model"]),
          now,
          toolStarted: isRecord(data["tool_started"]) ? data["tool_started"] : {},
        });
      }
      case "config.pi_args":
        return buildPiArgs(decodePiConfig(data["pi"]), {
          gatewayEnabled: data["gateway_enabled"],
          sessionId: nullableString(data["session_id"]),
        });
      case "config.pi_command":
        return buildPiCommand(decodePiConfig(data["pi"]), {
          gatewayEnabled: data["gateway_enabled"],
          sessionId: nullableString(data["session_id"]),
        });
      case "config.gateway_models": {
        const input: GatewayModelsInput = {
          gatewayUrl: typeof data["gateway_url"] === "string" ? data["gateway_url"] : "",
          gatewayTokenPresent: pyTruthy(data["gateway_token_present"]),
          model: typeof data["model"] === "string" ? data["model"] : "",
          thinking: nullableString(data["thinking"]),
          contextWindowTokens: typeof data["context_window_tokens"] === "number"
            ? data["context_window_tokens"]
            : null,
        };
        return gatewayModelsJson(input);
      }
      case "prompt.system_prefix":
        return systemPromptPrefix(typeof data["text"] === "string" ? data["text"] : "");
      case "prompt.build":
        return buildPrompt({
          systemPrompt: typeof data["system_prompt"] === "string" ? data["system_prompt"] : "",
          objective: typeof data["objective"] === "string" ? data["objective"] : "",
          includeSolverProtocol: pyTruthy(data["include_solver_protocol"]),
        });
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof AgentError) return {name: "AgentError", message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
