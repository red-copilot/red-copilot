import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from "node:fs";
import {ReportError} from "./metrics.mts";

const maxBytes = 16 * 1024 * 1024;

export function readLocalText(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, {bigint:true});
    if (!before.isFile() || before.size > maxBytes) {
      throw new ReportError("Expected a regular file of at most 16 MiB");
    }
    const bytes = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) throw new ReportError("Input changed during read");
      used += count;
    }
    const after = lstatSync(path, {bigint:true});
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new ReportError("Input changed during read");
    }
    return new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  } finally {
    closeSync(fd);
  }
}
