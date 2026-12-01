// @vitest-environment jsdom
import {expect, test} from "vitest";
import {decode, encode, EncodedNode} from "./encode.js";

function roundtrip(value: unknown): unknown {
  return decode(JSON.parse(JSON.stringify(encode(value))));
}

test("encode round-trips JSON values", () => {
  for (const value of [null, true, 0, 42.5, "hello", [1, "a", [null]]]) {
    expect(roundtrip(value)).toEqual(value);
  }
  expect(roundtrip({a: 1, b: {c: [2]}})).toEqual({a: 1, b: {c: [2]}});
});

test("encode round-trips values JSON can’t represent", () => {
  expect(roundtrip(undefined)).toBe(undefined);
  expect(roundtrip(NaN)).toBe(NaN);
  expect(roundtrip(-Infinity)).toBe(-Infinity);
  expect(Object.is(roundtrip(-0), -0)).toBe(true);
  expect(roundtrip(10n ** 20n)).toBe(10n ** 20n);
  expect(roundtrip(new Date(Date.UTC(2020, 0, 1)))).toEqual(new Date(Date.UTC(2020, 0, 1)));
  expect(String(roundtrip(new Date(NaN)))).toBe("Invalid Date");
  expect(roundtrip(/a+/gi)).toEqual(/a+/gi);
  expect(roundtrip(new Map([[1, {a: new Set(["x"])}]]))).toEqual(new Map([[1, {a: new Set(["x"])}]])); // prettier-ignore
  expect(roundtrip(new Float64Array([1.5, 2]))).toEqual(new Float64Array([1.5, 2]));
  expect(roundtrip(new BigInt64Array([1n]))).toEqual(new BigInt64Array([1n]));
  expect(roundtrip([1, undefined, 3])).toEqual([1, undefined, 3]);
});

test("encode keeps errors, functions and class names", () => {
  const error = roundtrip(new TypeError("nope")) as Error;
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("TypeError");
  expect(error.message).toBe("nope");
  expect((roundtrip(Math.max) as () => void).name).toBe("max");
  class Point {
    constructor(
      readonly x: number,
      readonly y: number
    ) {}
  }
  const point = roundtrip(new Point(1, 2)) as object;
  expect(point.constructor.name).toBe("Point");
  expect({...point}).toEqual({x: 1, y: 2});
});

test("encode distinguishes plain objects from tags", () => {
  expect(roundtrip({$: "date", value: "x"})).toEqual({$: "date", value: "x"});
});

test("encode marks cycles but not shared references", () => {
  const shared = {a: 1};
  expect(roundtrip([shared, shared])).toEqual([{a: 1}, {a: 1}]);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  expect(roundtrip(cycle)).toEqual({self: Symbol.for("circular")});
});

test("encode represents DOM nodes by their HTML", () => {
  const div = document.createElement("div");
  div.innerHTML = "<b>hi</b>";
  const node = roundtrip(div) as EncodedNode;
  expect(node).toBeInstanceOf(EncodedNode);
  expect(String(node)).toBe("<div><b>hi</b></div>");
  div.textContent = "x".repeat(5000);
  expect(String(roundtrip(div))).toMatch(/… \(5011 characters\)$/);
});
