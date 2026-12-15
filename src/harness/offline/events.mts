/** Offline review of an exported CSV. No handler can control a running task. */
import {parse} from "csv-parse";
import {Transform} from "node:stream";
import {pipeline} from "node:stream/promises";
import {TextDecoder} from "node:util";
import {openLocalReadStream} from "./files.mts";
import {ReportError} from "./contract.mts";

const columns = ["时间","事件类型","关联题目","题目编码","附加信息"];
const maxRecords = 100_000;

interface Subject {
  opened: number | null;
  closed: number | null;
  starts: number;
  seconds: number;
  longest: number | null;
  scored: boolean;
  shortGap: boolean;
}

function invalid(): never {
  // Parser errors can include untrusted cell contents.
  throw new ReportError("Invalid or inconsistent event export");
}

// Interpret exported wall times on one fixed clock, independent of the host TZ.
function seconds(value: string) {
  if (!/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d$/.test(value)) invalid();
  const iso = value.replaceAll("/", "-").replace(" ", "T") + ".000Z";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== iso) invalid();
  return ms / 1000;
}

function select(values: number[], index: number): number {
  let left = 0;
  let right = values.length - 1;
  while (left < right) {
    const pivot = values[(left + right) >> 1]!;
    let low = left;
    let high = right;
    while (low <= high) {
      while (values[low]! < pivot) low++;
      while (values[high]! > pivot) high--;
      if (low <= high) {
        const swap = values[low]!;
        values[low] = values[high]!;
        values[high] = swap;
        low++;
        high--;
      }
    }
    if (index <= high) right = high;
    else if (index >= low) left = low;
    else break;
  }
  return values[index]!;
}

/** Average O(n) selection instead of sorting the full array for one median. */
function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const copy = [...values];
  const mid = Math.floor(copy.length / 2);
  if (copy.length % 2) return select(copy, mid);
  const lower = select(copy, mid - 1);
  const upper = select(copy, mid);
  return (lower + upper) / 2;
}

function decodeChunk(decoder: TextDecoder, chunk: Buffer, stream: boolean): void {
  try {
    decoder.decode(chunk, {stream});
  } catch {
    invalid();
  }
}

export async function summarizeExport(path: string) {
  const subjects = new Map<string, Subject>();
  const durations: number[] = [], gaps: number[] = [];
  let records = 0, starts = 0, scoreEvents = 0, failedAnswers = 0, otherEvents = 0;
  let first = 0, last = 0, ended = false;
  let firstStamp = "", lastStamp = "", headerSeen = false;

  function accept(row: string[]) {
    if (!headerSeen) {
      if (row.length !== columns.length || !columns.every((name,i) => row[i] === name)) invalid();
      headerSeen = true;
      return;
    }
    const [stamp, kind, , code] = row;
    if (!stamp || !kind || ended || records >= maxRecords) invalid();
    const time = seconds(stamp);
    if (records === 0) {
      if (kind !== "任务开始") invalid();
      first = time;
      firstStamp = stamp;
    } else if (kind === "任务开始" || time < last) invalid();
    records++;
    last = time;
    lastStamp = stamp;
    if (kind === "任务开始") return;
    if (kind === "任务结束") { ended = true; return; }
    if (!["启动靶场", "关闭靶场", "得分成功", "答题失败"].includes(kind)) {
      otherEvents++;
      return;
    }
    if (!code || !code.trim() || code.length > 256) invalid();
    let item = subjects.get(code);
    if (!item) {
      if (kind !== "启动靶场") invalid();
      item = {opened:null, closed:null, starts:0, seconds:0, longest:null, scored:false, shortGap:false};
      subjects.set(code, item);
    }
    if (kind === "启动靶场") {
      if (item.opened !== null) invalid();
      if (item.closed !== null) {
        const gap = time - item.closed;
        gaps.push(gap);
        if (gap <= 30) item.shortGap = true;
      }
      item.opened = time;
      item.starts++;
      starts++;
    } else if (kind === "关闭靶场") {
      if (item.opened === null) invalid();
      const duration = time - item.opened;
      durations.push(duration);
      item.seconds += duration;
      item.longest = Math.max(item.longest ?? 0, duration);
      item.closed = time;
      item.opened = null;
    } else if (kind === "得分成功") {
      item.scored = true;
      scoreEvents++;
    } else {
      failedAnswers++;
    }
  }

  try {
    const parser = parse({
      bom:true, skip_empty_lines:true, max_record_size:64 * 1024,
      cast(value, context) {
        if (context.index >= columns.length) invalid();
        // Keep the title and free-form detail out of the reducer entirely.
        return headerSeen && (context.index === 2 || context.index === 4) ? "" : value;
      },
      on_record(row: string[]) { accept(row); return null; },
    });
    const decoder = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
    const utf8 = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          decodeChunk(decoder, chunk, true);
          callback(null, chunk);
        } catch (error) {
          callback(error instanceof Error ? error : new Error("invalid UTF-8"));
        }
      },
      flush(callback) {
        try {
          decodeChunk(decoder, Buffer.alloc(0), false);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error("invalid UTF-8"));
        }
      },
    });
    await pipeline(openLocalReadStream(path), utf8, parser);
  } catch (error) {
    if (error instanceof ReportError) throw error;
    invalid();
  }
  if (records === 0) invalid();

  const all = [...subjects.values()];
  const noScore = all.filter(x => !x.scored);
  const maxima = noScore.flatMap(x => x.longest === null ? [] : [x.longest]);
  const openSeconds = all.reduce((sum, x) => sum + (x.opened === null ? 0 : last - x.opened), 0);
  return {
    schema_version:"harness/event-summary/v1",
    records, first_event:firstStamp, last_event:lastStamp,
    window_seconds:last-first, end_recorded:ended,
    starts, closed:durations.length, open_at_cutoff:starts-durations.length,
    closed_seconds:durations.reduce((sum, x) => sum+x, 0), open_observed_seconds:openSeconds,
    subjects_started:all.length, subjects_with_score:all.length-noScore.length,
    score_events:scoreEvents, failed_answer_events:failedAnswers, other_events:otherEvents,
    duration:{
      median_seconds:median(durations),
      max_seconds:durations.length ? durations.reduce((a, b) => (a > b ? a : b)) : null,
      exactly_600s:durations.filter(d => d === 600).length,
      within_600_plus_minus_30s:durations.filter(d => Math.abs(d - 600) <= 30).length,
      above_630s:durations.filter(d => d > 630).length,
    },
    restarts:{
      count:gaps.length, subjects_restarted:all.filter(x => x.starts > 1).length,
      median_gap_seconds:median(gaps),
      within_30s:gaps.filter(g => g <= 30).length,
      subjects_with_short_gap:all.filter(x => x.shortGap).length,
    },
    without_score:{
      subjects:noScore.length, starts:noScore.reduce((sum,x) => sum + x.starts, 0),
      closed:noScore.reduce((sum,x) => sum + x.starts - Number(x.opened !== null), 0),
      closed_seconds:noScore.reduce((sum,x) => sum + x.seconds, 0),
      subjects_with_closed_intervals:maxima.length,
      min_longest_seconds:maxima.length ? Math.min(...maxima) : null,
      max_longest_seconds:maxima.length ? Math.max(...maxima) : null,
    },
  };
}
