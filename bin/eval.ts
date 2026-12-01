#!/usr/bin/env node

import {readFile, realpath} from "node:fs/promises";
import {join, relative, resolve} from "node:path";
import type {ParseArgsConfig} from "node:util";
import {inspect, parseArgs} from "node:util";
import {createServer} from "vite";
import type {Encoded} from "../src/runtime/encode.js";
import {decode} from "../src/runtime/encode.js";
import {config, observable} from "../src/vite/index.js";
import type {CellLocation, EvalRequest, EvalResponse} from "../src/vite/eval.js";
import {EVAL_PATH} from "../src/vite/eval.js";
import {PREVIEW_PATH} from "./preview.js";

if (process.argv[1] === import.meta.filename) run();

/** Options shared by notebooks eval and notebooks screenshot. */
export const options = {
  root: {type: "string", default: "."},
  server: {type: "string"},
  define: {type: "string", short: "d", multiple: true, default: []},
  width: {type: "string"},
  dark: {type: "boolean"},
  record: {type: "string"},
  replay: {type: "string"},
  timeout: {type: "string", default: "30000"},
  json: {type: "boolean"},
  help: {type: "boolean", short: "h"}
} as const satisfies ParseArgsConfig["options"];

export const optionsHelp = `  --root <dir>             path to the root directory; defaults to cwd
  --server <url>           URL of a running preview server
  -d, --define <name=expr> redefine a variable first; repeatable
  --width <px>             page width; defaults to 1280
  --dark                   use dark mode
  --record <file.har>      record external requests to a HAR file
  --replay <file.har>      replay external requests from a HAR file, at its time
  --timeout <ms>           how long to wait for values; defaults to 30000
  --json                   print the response as JSON
  -h, --help               show this message

Uses the preview server running in the root if any, so that repeated calls
reuse the running notebook; otherwise starts one for this call. --define,
--width, --dark, --record and --replay each use a new page instead.`;

type Values = {
  root: string;
  server?: string;
  define: string[];
  width?: string;
  dark?: boolean;
  record?: string;
  replay?: string;
  timeout: string;
};

export default async function run(args?: string[]): Promise<void> {
  const {values, positionals} = parseArgs({
    args,
    allowPositionals: true,
    options: {...options, timings: {type: "boolean"}}
  });

  const [notebook, ...expressions] = positionals;

  if (values.help || !notebook) {
    console.log(`usage: notebooks eval <notebook> [expression…]

Evaluates expressions in a notebook running in a headless browser, and prints
their values. Expressions see the notebook’s top-level variables, and wait
for them to resolve. Without expressions, checks the notebook for errors.
Prints cell errors, console messages from cells, failed requests and
duplicate definitions to stderr.

  --timings                print how long each cell took
${optionsHelp}
`);
    if (!values.help) process.exitCode = 1;
    return;
  }

  const response = await request(notebook, values, {expressions, timings: values.timings});
  if (values.json) {
    console.log(JSON.stringify(toJsonResponse(response)));
  } else {
    const labeled = expressions.length > 1;
    for (const result of response.results) {
      const label = labeled ? `${result.expression}: ` : "";
      if ("value" in result) console.log(label + inspect(decode(result.value), inspectOptions));
      else console.error(label + formatError(decode(result.error)));
    }
    if (response.timings) printTimings(response.timings);
    printDiagnostics(response);
  }
  if (
    response.results.some((result) => "error" in result) ||
    (!expressions.length && (response.errors.length || response.pageErrors.length || response.warnings.length)) // prettier-ignore
  ) {
    process.exitCode = 1;
  }
}

/**
 * Sends a request for the given notebook to the preview server running in the
 * root, or to one started for this request.
 */
export async function request(
  notebook: string,
  values: Values,
  request: Pick<EvalRequest, "expressions" | "screenshots" | "timings" | "cells">
): Promise<EvalResponse> {
  const timeout = Number(values.timeout);
  if (!(timeout > 0)) throw new Error(`invalid timeout: ${values.timeout}`);
  const width = values.width === undefined ? undefined : Number(values.width);
  if (width !== undefined && !(width > 0)) throw new Error(`invalid width: ${values.width}`);
  if (values.record && values.replay) throw new Error("--record and --replay are exclusive");

  const define: Record<string, string> = {};
  for (const d of values.define) {
    const i = d.indexOf("=");
    if (i <= 0) throw new Error(`invalid --define: ${d}; expected name=expression`);
    define[d.slice(0, i).trim()] = d.slice(i + 1);
  }

  // The preview server can’t load a notebook through a symlinked path, such
  // as macOS’s /var → /private/var, so resolve those first.
  const root = await realpath(values.root);
  const path = relative(root, await realpath(notebook)).split("\\").join("/");
  if (path.startsWith("../")) throw new Error(`${notebook} is outside the root ${root}`);
  const har = values.record
    ? {path: resolve(values.record), mode: "record" as const}
    : values.replay
      ? {path: await realpath(values.replay), mode: "replay" as const}
      : undefined;

  let server = values.server ?? (await findPreview(root));
  let close: (() => Promise<void>) | undefined;
  if (!server) {
    const vite = await createServer({
      ...config(),
      plugins: [observable()],
      root,
      logLevel: "silent",
      server: {port: 0, hmr: false, watch: null}
    });
    await vite.listen();
    server = vite.resolvedUrls!.local[0];
    close = () => vite.close();
  }

  try {
    return await post(server, {...request, path, define, width, dark: values.dark, har, timeout});
  } finally {
    await close?.();
  }
}

/** Prints problems (and console messages) to stderr. */
export function printDiagnostics({pending, errors, warnings, console: messages, requests, pageErrors}: EvalResponse): void { // prettier-ignore
  for (const warning of warnings) console.error(`warning: ${warning}`);
  for (const {id, message, ...location} of errors) console.error(`${formatCell(id, location)}: ${message}`); // prettier-ignore
  for (const {level, text, id, ...location} of messages) {
    console.error(`${id === undefined ? "" : `${formatCell(id, location)}: `}console.${level}: ${text}`); // prettier-ignore
  }
  for (const {method, url, status, error} of requests) console.error(`request: ${method} ${url} ${status ?? error}`); // prettier-ignore
  for (const message of pageErrors) console.error(`page: ${message}`);
  if (pending) console.error(`${pending} variable${pending === 1 ? " is" : "s are"} still pending`);
}

function printTimings(timings: NonNullable<EvalResponse["timings"]>): void {
  for (const {id, runs, last, total, ...location} of timings.sort((a, b) => b.total - a.total)) {
    console.log(`${total.toFixed(1).padStart(9)} ms  ${`×${runs}`.padEnd(4)} last ${last.toFixed(1).padStart(8)} ms  ${formatCell(id, location)}`); // prettier-ignore
  }
}

/** Labels a cell by its position and the name it defines, or else its first line. */
export function formatCell(id: number, {index, name, source}: CellLocation): string {
  return index ? `cell ${index} ${name ?? `\`${source}\``}` : `cell ${id}`;
}

const inspectOptions = {colors: process.stdout.isTTY, depth: 4, maxArrayLength: 100, breakLength: 100}; // prettier-ignore

/** Returns the URL of the preview server running in the given root, if any. */
async function findPreview(root: string): Promise<string | undefined> {
  try {
    const {url, pid} = JSON.parse(await readFile(join(root, PREVIEW_PATH), "utf-8"));
    process.kill(pid, 0); // throws if the process is gone
    return url;
  } catch {
    return;
  }
}

async function post(server: string, request: EvalRequest): Promise<EvalResponse> {
  const response = await fetch(new URL(EVAL_PATH.slice(1), server), {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(request)
  });
  if (response.ok) return response.json();
  const body = await response.text();
  let error: Encoded | undefined;
  try {
    ({error} = JSON.parse(body));
  } catch {
    throw new Error(`${server}: ${response.status} ${body}`);
  }
  throw decode(error!);
}

export function formatError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function toJsonResponse({results, ...rest}: EvalResponse): unknown {
  return {
    results: results.map((result) =>
      "value" in result
        ? {expression: result.expression, value: toJson(result.value)}
        : {expression: result.expression, error: toJson(result.error)}
    ),
    ...rest
  };
}

/** Converts an encoded value to the nearest plain JSON. */
export function toJson(encoded: Encoded): unknown {
  if (encoded === null || typeof encoded !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map(toJson);
  switch (encoded.$) {
    case "undefined":
    case "symbol":
      return null;
    case "number":
    case "bigint":
    case "date":
      return encoded.value;
    case "function":
      return `[function ${encoded.name}]`;
    case "regexp":
      return `/${encoded.source}/${encoded.flags}`;
    case "error":
      return {name: encoded.name, message: encoded.message};
    case "map":
      return encoded.entries.map(([k, v]) => [toJson(k), toJson(v)]);
    case "set":
      return encoded.values.map(toJson);
    case "typedarray":
      return encoded.values;
    case "arraybuffer":
      return {byteLength: encoded.byteLength};
    case "node":
      return encoded.html;
    case "object":
      return Object.fromEntries(Object.entries(encoded.entries).map(([k, v]) => [k, toJson(v)]));
    case "circular":
    case "truncated":
      return `[${encoded.$}]`;
  }
}
