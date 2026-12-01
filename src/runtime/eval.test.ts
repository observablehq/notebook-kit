import {Runtime} from "@observablehq/runtime";
import {expect, test} from "vitest";
import {transpileJavaScript} from "../javascript/transpile.js";
import {decode} from "./encode.js";
import type {EvalResult} from "./eval.js";
import {evaluate, getTimings, redefine, settle, timed} from "./eval.js";

function compile(input: string) {
  const {body, inputs = []} = transpileJavaScript(input);
  return {body, inputs};
}

function unwrap(result: EvalResult): unknown {
  if ("error" in result) throw decode(result.error);
  return decode(result.value);
}

function notebook() {
  const main = new Runtime().module();
  main.define("x", [], () => 21);
  main.define("slow", [], () => new Promise((resolve) => setTimeout(() => resolve("done"), 20)));
  main.define("gen", [], function* () {
    yield 1;
    yield 2;
  });
  main.variable(true).define("y", ["x"], (x: number) => x * 2);
  return main;
}

test("evaluate returns an expression’s value", async () => {
  const main = notebook();
  expect(unwrap(await evaluate(main, compile("x + y"), 1000))).toBe(63);
});

test("evaluate waits for promised inputs", async () => {
  const main = notebook();
  expect(unwrap(await evaluate(main, compile("slow.toUpperCase()"), 1000))).toBe("DONE");
});

test("evaluate returns a generator’s first value", async () => {
  const main = notebook();
  expect(unwrap(await evaluate(main, compile("gen"), 1000))).toBe(1);
});

test("evaluate returns a program’s declarations", async () => {
  const main = notebook();
  expect(unwrap(await evaluate(main, compile("const a = x, b = await slow;"), 1000))).toEqual({a: 21, b: "done"}); // prettier-ignore
});

test("evaluate reports errors", async () => {
  const main = notebook();
  await expect(evaluate(main, compile("nope"), 1000)).resolves.toMatchObject({error: {$: "error", message: "nope is not defined"}}); // prettier-ignore
  await expect(evaluate(main, compile("x.y.z"), 1000)).resolves.toMatchObject({error: {$: "error", name: "TypeError"}}); // prettier-ignore
});

test("evaluate times out", async () => {
  const main = notebook();
  main.define("never", [], () => new Promise(() => {}));
  await expect(evaluate(main, compile("never"), 50)).resolves.toMatchObject({error: {$: "error", message: "timed out after 50ms"}}); // prettier-ignore
});

test("evaluate leaves no variables behind", async () => {
  const main = notebook();
  const runtime = main._runtime;
  await evaluate(main, compile("x"), 1000);
  const count = runtime._variables.size;
  await evaluate(main, compile("y + 1"), 1000);
  await evaluate(main, compile("x.y.z"), 1000);
  expect(runtime._variables.size).toBe(count);
});

test("redefine replaces a variable for later evaluations", async () => {
  const main = notebook();
  redefine(main, "x", compile("100"));
  expect(unwrap(await evaluate(main, compile("y"), 1000))).toBe(200);
});

test("timed records how long a cell’s body takes, excluding its inputs", async () => {
  const main = new Runtime().module();
  main.define("slow", [], () => new Promise((resolve) => setTimeout(() => resolve(1), 50)));
  const {body} = timed({id: 1, body: (slow: number) => new Promise((resolve) => setTimeout(() => resolve(slow), 20))}); // prettier-ignore
  main.variable(true).define("y", ["slow"], body);
  expect(unwrap(await evaluate(main, compile("y"), 1000))).toBe(1);
  const timing = getTimings().find((t) => t.id === 1)!;
  expect(timing.runs).toBe(1);
  expect(timing.last).toBeGreaterThanOrEqual(15);
  expect(timing.last).toBeLessThan(45);
});

test("timed records synchronous and throwing bodies", () => {
  const {body: sync} = timed({id: 2, body: () => 1});
  const {body: thrown} = timed({id: 3, body: () => { throw new Error("nope"); }}); // prettier-ignore
  expect(sync()).toBe(1);
  expect(() => thrown()).toThrow("nope");
  expect(getTimings().filter((t) => t.id === 2 || t.id === 3).map((t) => t.runs)).toEqual([1, 1]);
});

test("settle waits for visible variables", async () => {
  const main = notebook();
  main.variable(true).define(["slow"], (slow: string) => slow);
  expect(await settle(main, 1000)).toBe(0);
  main.variable(true).define([], () => new Promise(() => {}));
  expect(await settle(main, 50)).toBe(1);
});
