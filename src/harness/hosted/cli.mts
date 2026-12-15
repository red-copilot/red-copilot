import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {main} from "./driver.mts";
import {errorName} from "./util.mts";

export {main};
export {completed, correctCount, flagTotal} from "./solver.mts";

const invokedPath = process.argv[1];
const isMain = invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href;

if (isMain) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`[arena] driver failed: ${errorName(error)}\n`);
      process.exitCode = 1;
    },
  );
}
