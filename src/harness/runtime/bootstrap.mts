import {isRecord} from "./util.mts";
import type {Fields} from "./util.mts";

export interface BootstrapTargetAction {
  kind: "entity" | "capability";
  index: number;
  actor: string;
  capability?: Fields;
}

export function planTargetSeeding(
  targets: readonly Fields[],
  actor: string,
  targetActor: string | null,
): BootstrapTargetAction[] {
  const actions: BootstrapTargetAction[] = [];
  const effectiveActor = targetActor || actor;
  targets.forEach((target, index) => {
    actions.push({kind: "entity", index, actor: effectiveActor});
    const attributes = isRecord(target["attributes"]) ? target["attributes"] : {};
    const address = attributes["address"];
    if (
      target["type"] === "benchmark.target" ||
      (typeof address === "string" && address.length > 0)
    ) {
      const scope = typeof address === "string" && address.length > 0
        ? address
        : String(target["id"]);
      actions.push({
        kind: "capability",
        index,
        actor: effectiveActor,
        capability: {
          id: `reachability:${String(target["id"])}`,
          type: "network.reachability",
          subject: actor,
          scope,
          attributes: {target_id: target["id"]},
        },
      });
    }
  });
  return actions;
}
