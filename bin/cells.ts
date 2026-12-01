#!/usr/bin/env node

import {parseArgs} from "node:util";
import type {CellSummary} from "../src/vite/eval.js";
import {options, optionsHelp, printDiagnostics, request} from "./eval.js";

if (process.argv[1] === import.meta.filename) run();

export default async function run(args?: string[]): Promise<void> {
  const {values, positionals} = parseArgs({args, allowPositionals: true, options});
  const [notebook] = positionals;

  if (values.help || !notebook) {
    console.log(`usage: notebooks cells <notebook>

Lists a notebook’s cells as they run in a headless browser, once they settle.
Each line gives the cell’s position and id, whether it has a value, an error
or neither yet, how long its latest run took, the names it defines (or its
first line), and after ← the names it reads from other cells. Either the
position, the id (as #id) or a defined name can target the cell in
notebooks screenshot. An id is stable across edits only if the notebook
declares it, as in <script id="7">.

${optionsHelp}
`);
    if (!values.help) process.exitCode = 1;
    return;
  }

  const response = await request(notebook, values, {cells: true});
  const cells = response.cells!;
  if (values.json) {
    console.log(JSON.stringify(cells));
  } else {
    for (const cell of cells) console.log(formatSummary(cell));
    printDiagnostics({...response, errors: []}); // errors appear in the listing
  }
  if (cells.some((cell) => cell.status === "rejected")) process.exitCode = 1;
}

function formatSummary({index, id, status, last, outputs, inputs, source, error}: CellSummary): string {
  const time = last === undefined ? "" : `${last.toFixed(1)} ms`;
  const label = outputs.length ? outputs.join(", ") : `\`${source}\``;
  const reads = inputs.length ? `  ← ${inputs.join(", ")}` : "";
  return `${String(index).padStart(3)}  ${`#${id}`.padEnd(12)} ${status.padEnd(9)} ${time.padStart(10)}  ${label}${reads}${error ? `\n${" ".repeat(39)}${error}` : ""}`; // prettier-ignore
}
