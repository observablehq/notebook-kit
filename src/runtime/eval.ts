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
  {body, inputs}: EvalDefinition,
  timeout: number
): Promise<EvalResult> {
  let variable: Variable | undefined;
  try {
    const definition = new Function(`return (${body});`)();
    variable = main.variable(true).define(inputs, definition);
    const value = await withTimeout(revalue(main, variable), timeout);
    return {value: encode(value)};
  } catch (error) {
    return {error: encode(error)};
  } finally {
    variable?.delete();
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
