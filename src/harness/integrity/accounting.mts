import { check, fields, nonnegative, string } from "./contract.mts";
import type { LedgerEvent } from "./contract.mts";

const dimensions = ["tokens", "model_calls", "tool_calls", "cost_usd"] as const;
type Amounts = Record<typeof dimensions[number], number>;
type State = "admitted" | "dispatched" | "unknown" | "settled" | "reconciled";
interface Action { state: State; reserved: Amounts }
interface Expected { kind: LedgerEvent["kind"]; id: string; amount: Amounts }

function amounts(input: unknown): Amounts {
  const data = fields(input);
  check(Object.keys(data).every(key => dimensions.some(name => name === key)));
  const parsed = {} as Amounts;
  for (const key of dimensions) parsed[key] = nonnegative(Object.hasOwn(data, key) ? data[key] : 0);
  return parsed;
}

function same(a: Amounts, b: Amounts) {
  return dimensions.every(key => a[key] === b[key]);
}

/** Reconstruct monetary and usage effects. No dispatch or reservation API. */
export class Accounting {
  #charged = amounts({});
  #actions = new Map<string, Action>();
  #leases = new Set<string>();
  #pending: Expected[] = [];
  #measurements = new Set<string>();
  #debits = new Set<string>();

  accept({kind, payload: p, id, cause}: LedgerEvent) {
    const due = this.#pending.shift();
    if (due) {
      check(kind === due.kind && p.action_id === due.id && same(amounts(p.amounts), due.amount));
    }
    switch (kind) {
      case "claim.recorded":
        if (p.agent_type === "model.usage") this.#measurements.add(id);
        break;
      case "lease.issued": {
        const lease = string(p.lease_id);
        check(!this.#leases.has(lease));
        this.#leases.add(lease);
        break;
      }
      case "action.admitted": {
        const key = string(p.action_id);
        check(!this.#actions.has(key) && this.#leases.has(string(p.lease_id)));
        const reserved = amounts(p.reserved);
        this.#actions.set(key, {state:"admitted", reserved});
        this.#pending.push({kind:"budget.reserved", id:key, amount:reserved});
        break;
      }
      case "action.dispatched":
      case "action.settled":
      case "action.unknown":
      case "action.reconciled": {
        const key = string(p.action_id);
        const action = this.#actions.get(key);
        check(action);
        if (kind === "action.reconciled") {
          check(action.state === "unknown" && (p.outcome === "applied" || p.outcome === "not_applied"));
          action.state = "reconciled";
        } else {
          check(action.state === "admitted" || action.state === "dispatched");
          if (kind === "action.dispatched") {
            check(action.state === "admitted");
            action.state = "dispatched";
            break;
          }
          if (kind === "action.unknown") {
            check(p.severity === "benign" || p.severity === "unsafe");
            action.state = "unknown";
            break;
          }
          action.state = "settled";
        }
        this.#pending.push({kind:"budget.released", id:key, amount:action.reserved});
        if (kind === "action.settled" || p.outcome === "applied") {
          this.#pending.push({kind:"budget.charged", id:key, amount:amounts(p.actual)});
        }
        break;
      }
      case "budget.reserved":
      case "budget.released":
        check(due);
        break;
      case "budget.charged": {
        if (!due) {
          check(p.action_id === null);
          // Older v1 ledgers can have unlinked charges.
          if (cause !== null) {
            check(this.#measurements.has(cause) && !this.#debits.has(cause));
            this.#debits.add(cause);
          }
        }
        const debit = amounts(p.amounts);
        for (const key of dimensions) this.#charged[key] = nonnegative(this.#charged[key] + debit[key]);
        break;
      }
    }
  }

  finish(): Amounts {
    check(!this.#pending.length);
    return {...this.#charged};
  }
}
