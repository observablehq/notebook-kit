import type {Module, Variable} from "@observablehq/runtime";
import type {Encoded} from "./encode.js";
import {encode} from "./encode.js";

/** A transpiled expression or program, as sent by the preview server. */
export type EvalDefinition = {
  /** the source of a function taking inputs and returning the value */
  body: string;
  /** the names of the variables referenced by body, in order */
  inputs: string[];
};

export type EvalResult = {value: Encoded} | {error: Encoded};

export type CellError = {
  /** the cell id */
  id: number;
  /** the displayed error message */
  message: string;
};

/**
 * Evaluates the given definition against the notebook’s variables without
 * displaying it, returning its first value (or error) once all of its inputs
 * have resolved.
 */
export async function evaluate(
  main: Module,
  definition: EvalDefinition,
  timeout: number
): Promise<EvalResult> {
  try {
    return {value: encode(await evaluateRaw(main, definition, timeout))};
  } catch (error) {
    return {error: encode(error)};
  }
}

async function evaluateRaw(main: Module, {body, inputs}: EvalDefinition, timeout: number): Promise<unknown> { // prettier-ignore
  let variable: Variable | undefined;
  try {
    variable = main.variable(true).define(inputs, new Function(`return (${body});`)());
    return await withTimeout(revalue(main, variable), timeout);
  } finally {
    variable?.delete();
  }
}

/** The id of the element that holds a value mounted for a screenshot. */
export const MOUNT_ID = "observablehq-eval-mount";

/**
 * Evaluates the given definition and, if its value is a DOM node, displays it
 * at the end of the notebook (for a screenshot); otherwise throws.
 */
export async function mount(main: Module, definition: EvalDefinition, timeout: number): Promise<void> {
  const value = await evaluateRaw(main, definition, timeout);
  if (!(value instanceof Node)) throw new Error(`not a DOM node: ${Object.prototype.toString.call(value)}`); // prettier-ignore
  let root = document.getElementById(MOUNT_ID);
  if (!root) {
    root = document.createElement("div");
    root.id = MOUNT_ID;
    root.className = "observablehq observablehq--cell";
    (document.querySelector("main") ?? document.body).appendChild(root);
  }
  root.replaceChildren(value);
}

/** Removes any value mounted for a screenshot. */
export function unmount(): void {
  document.getElementById(MOUNT_ID)?.remove();
}

/** Waits for the images within the given element, such as map tiles, to load. */
export async function loadImages(selector: string, timeout: number): Promise<void> {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const images = Array.from(document.querySelectorAll<HTMLImageElement>(`${selector} img`));
    if (images.every((image) => image.complete)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export type CellTiming = {
  /** the cell id */
  id: number;
  /** how many times the cell has run */
  runs: number;
  /** milliseconds the latest run took, excluding waiting for inputs */
  last: number;
  /** milliseconds all runs took */
  total: number;
};

const timings = new Map<number, CellTiming>();

/**
 * Wraps the definition’s body to time it, from when its inputs have resolved
 * until its returned promise settles. A generator counts only until it’s
 * created, not until it yields.
 */
export function timed<T extends {id: number; body: (...args: never[]) => unknown}>(definition: T): T {
  const {id, body} = definition;
  return {
    ...definition,
    body: function (this: unknown, ...args: never[]) {
      let timing = timings.get(id);
      if (!timing) timings.set(id, (timing = {id, runs: 0, last: 0, total: 0}));
      const start = performance.now();
      const done = () => {
        timing.runs += 1;
        timing.last = performance.now() - start;
        timing.total += timing.last;
      };
      try {
        const result = body.apply(this, args);
        if (result instanceof Promise) result.then(done, done);
        else done();
        return result;
      } catch (error) {
        done();
        throw error;
      }
    }
  };
}

export function getTimings(): CellTiming[] {
  return Array.from(timings.values());
}

export type CellStatus = {
  /** static cells (such as plain Markdown) have no variable */
  status: "static" | "fulfilled" | "rejected" | "pending";
  /** the error, if rejected */
  error?: string;
};

/** Returns the state of a cell’s primary variable, without waiting for it. */
export async function getStatus(variable: Variable | undefined): Promise<CellStatus> {
  if (!variable) return {status: "static"};
  // A settled promise’s callbacks run before the next task, so a timeout only
  // wins the race if the promise is still pending.
  return Promise.race([
    Promise.resolve(variable._promise).then(
      () => ({status: "fulfilled"}) as const,
      (error) => ({status: "rejected", error: String(error)}) as const
    ),
    new Promise<CellStatus>((resolve) => setTimeout(() => resolve({status: "pending"})))
  ]);
}

export type ConsoleMessage = {
  /** the console method, such as "log" or "warn" */
  level: string;
  /** the logged values, formatted */
  text: string;
  /** the cell that logged, if known */
  id?: number;
};

type CapturedMessage = {level: string; text: string; frame?: {url: string; line: number}};

const messages: CapturedMessage[] = [];

/**
 * Records console messages logged by cells (including by libraries that cells
 * call), so notebooks eval can report them. Messages logged outside of cells,
 * such as Vite’s or the runtime’s for each cell error, are skipped.
 */
export function captureConsole(): void {
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level];
    console[level] = function (...args: unknown[]) {
      const frame = findCellFrame(new Error().stack);
      if (frame) messages.push({level, text: args.map(formatArgument).join(" "), frame});
      return original.apply(this, args);
    };
  }
}

/** Returns and clears the captured console messages, attributed to cells. */
export async function drainConsole(): Promise<ConsoleMessage[]> {
  const drained = messages.splice(0);
  const modules = new Map<string, Promise<{line: number; id: number}[]>>();
  return Promise.all(
    drained.map(async ({level, text, frame}) => {
      if (!frame) return {level, text};
      let ranges = modules.get(frame.url);
      if (!ranges) modules.set(frame.url, (ranges = fetchCellRanges(frame.url)));
      let id: number | undefined;
      for (const range of await ranges) if (range.line <= frame.line) id = range.id;
      return {level, text, id};
    })
  );
}

// The notebook module lists each cell’s definition in order, starting with a
// line like `    id: 42,` (see renderNotebookModule), so a line number in
// that module identifies the cell.
async function fetchCellRanges(url: string): Promise<{line: number; id: number}[]> {
  const lines = (await (await fetch(url)).text()).split("\n");
  const ranges: {line: number; id: number}[] = [];
  lines.forEach((text, i) => {
    const match = /^ {4}id: (\d+),$/.exec(text);
    if (match && +match[1] !== ranges.at(-1)?.id) ranges.push({line: i + 1, id: +match[1]});
  });
  return ranges;
}

function findCellFrame(stack = ""): {url: string; line: number} | undefined {
  for (const match of stack.matchAll(/(https?:\/\/[^\s()]+):(\d+):\d+/g)) {
    if (/[?&]observable(&|$)/.test(match[1])) return {url: match[1], line: +match[2]};
  }
}

function formatArgument(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (value instanceof Node) return value instanceof Element ? `<${value.tagName.toLowerCase()}>` : String(value.textContent); // prettier-ignore
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Redefines the named variable, as with notebooks eval --define. */
export function redefine(main: Module, name: string, {body, inputs}: EvalDefinition): void {
  main.redefine(name, inputs, new Function(`return (${body});`)());
}

/**
 * Waits until every visible variable has a value (or error). A generator
 * counts once it yields. Returns how many were still pending at the timeout.
 */
export async function settle(main: Module, timeout: number): Promise<number> {
  const runtime = main._runtime;
  const settled = new WeakSet<Variable>();
  const deadline = performance.now() + timeout;
  while (true) {
    await runtime._compute();
    const pending = Array.from(runtime._variables).filter((v) => v._reachable && !settled.has(v));
    const remaining = deadline - performance.now();
    if (!pending.length || remaining <= 0) return pending.length;
    const promises = pending.map((v) => {
      const promise = v._promise;
      const done = () => void (v._promise === promise && settled.add(v));
      return Promise.resolve(promise).then(done, done);
    });
    let timer: ReturnType<typeof setTimeout>;
    await Promise.race([
      Promise.all(promises),
      new Promise((resolve) => (timer = setTimeout(resolve, remaining)))
    ]).finally(() => clearTimeout(timer));
  }
}

/** Returns the errors currently displayed by cells. */
export function getCellErrors(): CellError[] {
  return Array.from(document.querySelectorAll(".observablehq--error"), (node) => {
    const cell = node.closest<HTMLElement>("[id^=cell-]");
    return {id: cell ? +cell.id.slice(5) : NaN, message: node.textContent ?? ""};
  });
}

// If the variable is invalidated before its value resolves (say because an
// input was redefined), wait for its next value.
async function revalue(main: Module, variable: Variable): Promise<unknown> {
  while (true) {
    await main._runtime._compute();
    const promise = variable._promise;
    try {
      return await promise;
    } catch (error) {
      if (variable._promise === promise) throw error;
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeout}ms`)), timeout);
    })
  ]).finally(() => clearTimeout(timer));
}
