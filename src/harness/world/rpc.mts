import {reduceEvent} from "./reducer.mts";
import {retrieve} from "./retrieval.mts";
import {buildFocus} from "./focus.mts";
import type {FocusRequestFields} from "./focus.mts";
import {configureContext, estimateTokens, render} from "./context.mts";
import type {RenderOptions} from "./context.mts";
import {isRecord} from "./util.mts";
import {WorldStore} from "./store.mts";
import type {Fields, Snapshot} from "./util.mts";

class RpcError extends Error {
  readonly errorName: string;
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

export class RpcEngine {
  private readonly stores = new Map<number, WorldStore>();
  private nextId = 1;

  private store(data: Fields): WorldStore {
    const store = this.stores.get(Number(data["store_id"]));
    if (!store) throw new RpcError("RuntimeError", "unknown world store handle");
    return store;
  }

  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "reduce":
        return reduceEvent(data["event"] as Fields);
      case "retrieve": {
        const snapshot = data["snapshot"] as Snapshot;
        const limits = isRecord(data["limits"]) ? data["limits"] as Record<string, number> : {};
        return retrieve(snapshot, data["query"] as string | null, limits, BigInt(Date.now()) * 1000n);
      }
      case "focus": {
        const snapshot = data["snapshot"] as Snapshot;
        const request = data["request"] as FocusRequestFields;
        return buildFocus(snapshot, request, BigInt(Date.now()) * 1000n);
      }
      case "render": {
        const snapshot = data["snapshot"] as Snapshot;
        const config = data["config"] as Parameters<typeof render>[1];
        const options = (data["options"] ?? {}) as RenderOptions;
        return render(snapshot, config, options);
      }
      case "store.open": {
        const store = new WorldStore({
          db_path: String(data["db_path"]),
          export_event_path: String(data["export_event_path"]),
          snapshot_path: String(data["snapshot_path"]),
          snapshot_interval: Number(data["snapshot_interval"] ?? 500),
        });
        const id = this.nextId++;
        this.stores.set(id, store);
        return {store_id: id, revision: store.revision()};
      }
      case "store.close": {
        const id = Number(data["store_id"]);
        const store = this.stores.get(id);
        if (store) {
          this.stores.delete(id);
          store.close();
        }
        return null;
      }
      case "store.revision":
        return this.store(data).revision();
      case "store.snapshot":
        return this.store(data).snapshot();
      case "store.append":
        return this.store(data).append(
          data["event"] as Fields,
          String(data["payload_json"]),
          data["expected_revision"] === null || data["expected_revision"] === undefined
            ? null
            : Number(data["expected_revision"]),
        );
      case "store.events":
        return this.store(data).events(
          data["limit"] === null || data["limit"] === undefined ? null : Number(data["limit"]),
          data["after_sequence"] === null || data["after_sequence"] === undefined
            ? null
            : Number(data["after_sequence"]),
        );
      case "store.sequenced_events":
        return this.store(data).sequencedEvents(
          data["limit"] === null || data["limit"] === undefined ? null : Number(data["limit"]),
          data["after_sequence"] === null || data["after_sequence"] === undefined
            ? null
            : Number(data["after_sequence"]),
        );
      case "store.replay":
        return this.store(data).replay();
      case "store.export_data":
        return this.store(data).exportData();
      case "store.flush_exports": {
        this.store(data).flushExports();
        return null;
      }
      case "store.import_legacy":
        return this.store(data).importLegacy();
      case "store.backup":
        return this.store(data).backup(String(data["destination"] ?? ""));
      case "store.integrity":
        return this.store(data).integrity();
      case "store.compact": {
        this.store(data).compact();
        return null;
      }
      case "context.configure":
        return configureContext(data["config"] as Parameters<typeof configureContext>[0]);
      case "estimate_tokens":
        return estimateTokens(String(data["text"] ?? ""));
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

const ERRNO_NAMES: Record<string, string> = {
  ENOENT: "FileNotFoundError",
  EEXIST: "FileExistsError",
  EACCES: "PermissionError",
  EPERM: "PermissionError",
  ENOTDIR: "NotADirectoryError",
  EISDIR: "IsADirectoryError",
};

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof Error) {
    const code = (error as {code?: unknown}).code;
    if (typeof code === "string" && ERRNO_NAMES[code]) {
      return {name: ERRNO_NAMES[code]!, message: error.message};
    }
    return {name: error.name || "Error", message: error.message};
  }
  return {name: "Error", message: String(error)};
}
