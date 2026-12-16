import type {Fields} from "./arena_logic.mts";

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function str(value: unknown): string {
  return String(value ?? "");
}

const ARENA_CLIENT_METHOD_PARAMS: Readonly<Record<string, readonly string[]>> = {
  whoami: [],
  list_competitions: [],
  get_competition: ["competition_id"],
  list_competition_challenges: ["competition_id"],
  list_participants: ["competition_id"],
  list_my_participants: [],
  list_my_attempts: [],
  create_attempt: ["competition_id"],
  get_attempt: ["attempt_id"],
  solver_token: ["attempt_id"],
  list_environments: ["attempt_id"],
  control_environment: ["attempt_id", "action"],
  get_access: ["attempt_id"],
  list_handouts: ["attempt_id"],
  download_handout: ["attempt_id"],
  submit_flag: ["attempt_id"],
  get_report: ["attempt_id"],
  close_attempt: ["attempt_id"],
  solver_list_challenges: [],
  solver_files: ["unique_code"],
  solver_download_file: ["unique_code", "path"],
  solver_start: ["unique_code"],
  solver_submit: ["unique_code", "flag"],
  solver_close: ["unique_code"],
  solver_finish: [],
  solver_help: [],
};

export function arenaClientMethodParams(): Record<string, string[]> {
  const output: Record<string, string[]> = {};
  for (const [op, params] of Object.entries(ARENA_CLIENT_METHOD_PARAMS)) {
    output[op] = [...params];
  }
  return output;
}

export function arenaRequestSpec(op: string, args: Fields): Fields {
  switch (op) {
    case "whoami":
      return {method: "GET", path: "/whoami", solver: false, shape: "dict"};
    case "list_competitions":
      return {method: "GET", path: "/competitions", solver: false, shape: "list"};
    case "get_competition":
      return {
        method: "GET",
        path: `/competitions/${str(args["competition_id"])}`,
        solver: false,
        shape: "dict",
      };
    case "list_competition_challenges":
      return {
        method: "GET",
        path: `/competitions/${str(args["competition_id"])}/challenges`,
        solver: false,
        shape: "list",
      };
    case "list_participants":
      return {
        method: "GET",
        path: `/competitions/${str(args["competition_id"])}/participants`,
        solver: false,
        shape: "list",
      };
    case "list_my_participants":
      return {method: "GET", path: "/participants", solver: false, shape: "list"};
    case "register_participant": {
      const body: Fields = {};
      const participantId = optionalString(args["participant_id"]);
      const name = optionalString(args["name"]);
      if (participantId) body["participantId"] = participantId;
      else if (name) body["name"] = name;
      else throw Object.assign(new Error("register_participant requires a name or participant id"), {name: "ArenaError"});
      const kind = optionalString(args["kind"]);
      if (kind) body["kind"] = kind;
      return {
        method: "POST",
        path: `/competitions/${str(args["competition_id"])}/participants`,
        json_body: body,
        solver: false,
        shape: "dict",
      };
    }
    case "list_my_attempts":
      return {method: "GET", path: "/attempts", solver: false, shape: "list"};
    case "create_attempt": {
      const body: Fields = {
        participantId: str(args["participant_id"]),
        execution: optionalString(args["execution"]) ?? "local",
      };
      const description = optionalString(args["agent_description"]);
      if (description) body["agentDescription"] = description;
      const idempotency = optionalString(args["idempotency_key"]);
      return {
        method: "POST",
        path: `/competitions/${str(args["competition_id"])}/attempts`,
        json_body: body,
        ...(idempotency ? {headers: {"Idempotency-Key": idempotency}} : {}),
        solver: false,
        shape: "dict",
      };
    }
    case "get_attempt":
      return {
        method: "GET",
        path: `/attempts/${str(args["attempt_id"])}`,
        solver: false,
        shape: "dict",
      };
    case "solver_token":
      return {
        method: "POST",
        path: `/attempts/${str(args["attempt_id"])}/solver-token`,
        solver: false,
        shape: "dict",
      };
    case "list_environments":
      return {
        method: "GET",
        path: `/attempts/${str(args["attempt_id"])}/environments`,
        solver: false,
        shape: "list",
      };
    case "control_environment": {
      const challengeId = optionalString(args["challenge_id"]);
      return {
        method: "POST",
        path: `/attempts/${str(args["attempt_id"])}/environment/${str(args["action"])}`,
        ...(challengeId ? {params: {challengeId}} : {}),
        solver: false,
        shape: "dict",
      };
    }
    case "get_access":
      return {
        method: "GET",
        path: `/attempts/${str(args["attempt_id"])}/access`,
        solver: false,
        shape: "dict",
      };
    case "list_handouts": {
      const challengeId = optionalString(args["challenge_id"]);
      return {
        method: "GET",
        path: `/attempts/${str(args["attempt_id"])}/handouts`,
        ...(challengeId ? {params: {challengeId}} : {}),
        solver: false,
        shape: "raw",
      };
    }
    case "download_handout":
      return {
        method: "GET",
        path: `/attempts/${str(args["attempt_id"])}/handouts/content`,
        params: {
          challengeId: str(args["challenge_id"]),
          path: str(args["path"]),
        },
        solver: false,
        shape: "raw",
      };
    case "submit_flag":
      return {
        method: "POST",
        path: `/attempts/${str(args["attempt_id"])}/submissions`,
        json_body: {
          challengeId: str(args["challenge_id"]),
          flag: str(args["flag"]),
        },
        solver: false,
        shape: "dict",
      };
    case "get_report":
      return {
        method: "GET",
        path: `/attempts/${str(args["attempt_id"])}/report`,
        solver: false,
        shape: "dict",
      };
    case "close_attempt":
      return {
        method: "POST",
        path: `/attempts/${str(args["attempt_id"])}/environment/close`,
        solver: false,
        shape: "none",
      };
    case "solver_list_challenges":
      return {method: "GET", path: "/challenges", solver: true, shape: "list"};
    case "solver_files":
      return {
        method: "GET",
        path: "/challenges/files",
        params: {unique_code: str(args["unique_code"])},
        solver: true,
        shape: "raw",
      };
    case "solver_download_file":
      return {
        method: "GET",
        path: "/challenges/files",
        params: {
          unique_code: str(args["unique_code"]),
          path: str(args["path"]),
        },
        solver: true,
        shape: "raw",
      };
    case "solver_start":
      return {
        method: "POST",
        path: "/challenges/start",
        params: {unique_code: str(args["unique_code"])},
        solver: true,
        shape: "dict",
      };
    case "solver_submit":
      return {
        method: "POST",
        path: "/challenges/submit",
        json_body: {
          unique_code: str(args["unique_code"]),
          flag: str(args["flag"]),
        },
        solver: true,
        shape: "dict",
      };
    case "solver_close":
      return {
        method: "POST",
        path: "/challenges/close",
        params: {unique_code: str(args["unique_code"])},
        solver: true,
        shape: "raw",
      };
    case "solver_finish":
      return {method: "POST", path: "/challenges/finish", solver: true, shape: "raw"};
    case "solver_help":
      return {
        method: "GET",
        path: "/challenges/help",
        solver: true,
        shape: "solver_help",
      };
    default:
      throw Object.assign(new Error(`unknown arena request: ${op}`), {name: "ValueError"});
  }
}
