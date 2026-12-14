import {createHash} from "node:crypto";
import type {Puzzle} from "./input.mts";
import {Decoder} from "./codecs.mts";
import type {Step} from "./codecs.mts";

const maxDepth = 5;
const maxTexts = 48;
type Path = Step["codec"][];
type Answer = {value:string; steps:Path};
type Text = {text:string; steps:Path};

class PuzzleState {
  readonly puzzle: Puzzle;
  readonly seen = new Set<string>();
  readonly answers = new Map<string, Answer>();
  readonly pattern: RegExp;
  confirmed: Answer | undefined;
  limited = false;

  constructor(puzzle: Puzzle) {
    this.puzzle = puzzle;
    const prefix = puzzle.prefix ?? "(?:flag|[a-z0-9_]{0,20}ctf)";
    this.pattern = new RegExp("(?<![a-zA-Z0-9_])" + prefix + "\\{[^{}\\r\\n]{1,200}\\}",
      puzzle.prefix ? "gu" : "giu");
  }

  get done() {
    return Boolean(this.confirmed || (!this.puzzle.answerSha256 && this.answers.size));
  }

  inspect({text, steps}: Text) {
    for (const [value] of text.matchAll(this.pattern)) {
      if (this.answers.has(value)) continue;
      if (this.puzzle.answerSha256 &&
          this.puzzle.answerSha256 === createHash("sha256").update(value).digest("hex")) {
        this.confirmed = {value, steps};
        return;
      }
      if (this.answers.size < 8) this.answers.set(value, {value, steps});
      else this.limited = true;
    }
  }

  report() {
    const answers = this.confirmed ? [this.confirmed] : Array.from(this.answers.values());
    let status = "unsolved";
    if (this.confirmed) status = "verified";
    else if (answers.length && this.puzzle.answerSha256) status = "mismatch";
    else if (answers.length > 1) status = "ambiguous";
    else if (answers.length) status = "candidate";
    return {id:this.puzzle.id, status, answers, textsChecked:this.seen.size, limited:this.limited};
  }
}

/** Compare all texts at the same depth before accepting an unverified candidate. */
async function decodeBatch(puzzles: Puzzle[], decoder: Decoder) {
  const states = puzzles.map(p => new PuzzleState(p));
  type Item = Text & {state: PuzzleState};
  let layer: Item[] = states.map(state => ({state, text:state.puzzle.text, steps:[]}));
  for (const item of layer) item.state.seen.add(item.text);
  for (let depth = 0; layer.length; depth++) {
    for (const item of layer) item.state.inspect(item);
    const pending = layer.filter(({state}) => !state.done);
    if (!pending.length) break;
    if (depth === maxDepth) {
      for (const item of pending) item.state.limited = true;
      break;
    }
    const next: Item[] = [];
    const results = await decoder.transform(pending.map(item => item.text));
    for (const [index, {state, steps}] of pending.entries()) {
      for (const {text, codec} of results[index]!) {
        if (state.seen.has(text)) continue;
        if (state.seen.size >= maxTexts) {
          state.limited = true;
          continue;
        }
        state.seen.add(text);
        next.push({state, text, steps:[...steps, codec]});
      }
    }
    layer = next;
  }
  return states.map(s => s.report());
}

export async function solve(puzzles: Puzzle[]) {
  const decoder = new Decoder();
  try {
    const results = await decodeBatch(puzzles, decoder);
    const verified = results.filter(r => r.status === "verified").length;
    return {version:1, total:results.length, verified, results, stats:decoder.stats};
  } finally {
    await decoder.close();
  }
}
