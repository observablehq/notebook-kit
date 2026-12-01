#!/usr/bin/env node

import {mkdir, writeFile} from "node:fs/promises";
import {basename, dirname, extname, join} from "node:path";
import {parseArgs} from "node:util";
import {decode} from "../src/runtime/encode.js";
import {formatError, options, optionsHelp, printDiagnostics, request, toJson} from "./eval.js";

if (process.argv[1] === import.meta.filename) run();

export default async function run(args?: string[]): Promise<void> {
  const {values, positionals} = parseArgs({
    args,
    allowPositionals: true,
    options: {...options, output: {type: "string", short: "o"}}
  });

  const [notebook, ...targets] = positionals;

  if (values.help || !notebook || !targets.length) {
    console.log(`usage: notebooks screenshot <notebook> <target…>

Screenshots parts of a notebook running in a headless browser, as PNGs. A
target is a cell’s position, counting from 1 (as in notebooks eval’s error
messages), or an expression whose value is a DOM node, such as a chart.
Waits for every cell to settle and for images such as map tiles to load.

  -o, --output <path>      where to write; a file for one target, else a directory
${optionsHelp}
`);
    if (!values.help) process.exitCode = 1;
    return;
  }

  const response = await request(notebook, values, {screenshots: targets});
  const stem = basename(notebook, extname(notebook));
  const paths: (string | null)[] = [];
  for (const [i, shot] of response.screenshots.entries()) {
    if ("error" in shot) {
      console.error(`${shot.target}: ${formatError(decode(shot.error))}`);
      paths.push(null);
      continue;
    }
    const name = `${stem}-${/^\d+$/.test(shot.target) ? `cell-${shot.target}` : i + 1}.png`;
    const path = values.output
      ? targets.length === 1 && values.output.endsWith(".png")
        ? values.output
        : join(values.output, name)
      : name;
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, Buffer.from(shot.png, "base64"));
    paths.push(path);
  }

  if (values.json) {
    const {screenshots, results, ...rest} = response; // eslint-disable-line @typescript-eslint/no-unused-vars
    console.log(JSON.stringify({screenshots: screenshots.map(({target}, i) => ({target, path: paths[i], ...("error" in screenshots[i] ? {error: toJson(screenshots[i].error)} : {})})), ...rest})); // prettier-ignore
  } else {
    for (const path of paths) if (path) console.log(path);
    printDiagnostics(response);
  }
  if (paths.includes(null)) process.exitCode = 1;
}
