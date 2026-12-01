import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import type {Browser, BrowserContext, Page} from "playwright";
import type {ViteDevServer} from "vite";
import {transpileJavaScript} from "../javascript/transpile.js";
import type {CellError, CellStatus, CellTiming, ConsoleMessage, EvalDefinition, EvalResult} from "../runtime/eval.js"; // prettier-ignore
import {MOUNT_ID} from "../runtime/eval.js";
import type {Encoded} from "../runtime/encode.js";
import {encode} from "../runtime/encode.js";
import type {HotEval} from "../runtime/hot.js";

/** The preview server’s endpoint for notebooks eval. */
export const EVAL_PATH = "/_observablehq/eval";

export type EvalRequest = {
  /** the notebook’s path, relative to the root, such as "index.html" */
  path: string;
  /** JavaScript expressions (or programs) to evaluate in the notebook */
  expressions?: string[];
  /** variables to redefine first, by name, as JavaScript expressions */
  define?: Record<string, string>;
  /** what to screenshot: cell positions (such as "3"), or expressions whose values are DOM nodes */
  screenshots?: string[];
  /** whether to report how long each cell took */
  timings?: boolean;
  /** whether to list the notebook’s cells */
  cells?: boolean;
  /** the page width in pixels; defaults to 1280 */
  width?: number;
  /** whether to render in dark mode */
  dark?: boolean;
  /** an absolute path to a HAR file to record external requests to, or replay them from */
  har?: {path: string; mode: "record" | "replay"};
  /** how long to wait for each step, in milliseconds */
  timeout?: number;
};

/**
 * Where a cell is in the notebook: its position, the first name it defines
 * (if any), and the first line of its source.
 */
export type CellLocation = {index?: number; name?: string; source?: string};

export type CellSummary = {
  index: number;
  id: number;
  /** the names the cell defines */
  outputs: string[];
  /** the names the cell reads that other cells define */
  inputs: string[];
  /** milliseconds the cell’s latest run took, if it has run */
  last?: number;
  source: string;
} & CellStatus;

export type FailedRequest = {method: string; url: string; status?: number; error?: string};

export type EvalResponse = {
  /** the result of each expression, in order */
  results: ({expression: string} & EvalResult)[];
  /** a base64-encoded PNG for each screenshot, in order */
  screenshots: ({target: string} & ({png: string} | {error: Encoded}))[];
  /** the number of variables still pending once the notebook settled */
  pending: number;
  /** errors displayed by cells */
  errors: (CellError & CellLocation)[];
  /** problems found without running the notebook, such as duplicate definitions */
  warnings: string[];
  /** console messages logged by cells since the previous request */
  console: (ConsoleMessage & CellLocation)[];
  /** requests that failed since the previous request */
  requests: FailedRequest[];
  /** uncaught errors on the page since the previous request */
  pageErrors: string[];
  /** how long each cell took, if requested */
  timings?: (CellTiming & CellLocation)[];
  /** every cell, if requested */
  cells?: CellSummary[];
};

/** A cell of the notebook as currently on disk. */
export type NotebookCell = {id: number; key: string; value: string; outputs: string[]; inputs: string[]}; // prettier-ignore

type PageOptions = Pick<EvalRequest, "width" | "dark" | "har">;

type NotebookPage = {
  page: Page;
  context: BrowserContext;
  pageErrors: string[];
  requests: FailedRequest[];
};

declare const __observablehq__: HotEval;

/**
 * Serves notebooks eval from the preview server. Each notebook is loaded once
 * into a headless browser and kept open, so its cells keep running across
 * requests and file edits arrive through hot module replacement, as in a
 * browser tab. Before evaluating, the page is brought up to date with the
 * notebook on disk, as given by getCells. Requests that would change the
 * page’s state or setup (say by redefining a variable, or recording requests)
 * get a new page of their own instead.
 */
export function configureEval(
  server: ViteDevServer,
  getCells: (filename: string) => Promise<NotebookCell[] | undefined>
): void {
  let browser: Promise<Browser> | undefined;
  const pages = new Map<string, Promise<NotebookPage>>();

  function getBrowser(): Promise<Browser> {
    return (browser ??= launch());
  }

  async function open(path: string, {width = 1280, dark, har}: PageOptions = {}): Promise<NotebookPage> { // prettier-ignore
    const base = server.resolvedUrls?.local[0];
    if (!base) throw new Error("preview server is not listening");
    const context = await (await getBrowser()).newContext({
      viewport: {width, height: 800},
      deviceScaleFactor: 2, // legible chart text in screenshots
      colorScheme: dark ? "dark" : "light"
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const requests: FailedRequest[] = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text())); // prettier-ignore
    page.on("response", (response) => {
      if (response.status() >= 400) requests.push({method: response.request().method(), url: response.url(), status: response.status()}); // prettier-ignore
    });
    page.on("requestfailed", (request) => {
      const error = request.failure()?.errorText;
      if (error !== "net::ERR_ABORTED") requests.push({method: request.method(), url: request.url(), error}); // canceled, as by Leaflet when zooming
    });
    try {
      if (har) {
        // Only external requests are recorded and replayed; the notebook
        // itself always comes from the preview server.
        const origin = new URL(base).origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const record = har.mode === "record";
        await context.routeFromHAR(har.path, {url: new RegExp(`^(?!${origin})`), update: record, updateContent: "embed", updateMode: "full", notFound: "abort"}); // prettier-ignore
        // Replay at the recorded time, since code often builds requests from the date.
        if (!record) await page.clock.setFixedTime(await getHarTime(har.path));
      }
      const response = await page.goto(new URL(path, base).href);
      if (!response?.ok()) throw new Error(`${path}: ${response?.status() ?? "no response"}`);
      // Module scripts run before the load event, so the hooks are installed by
      // now, unless the notebook failed to load.
      if (!(await page.evaluate(() => typeof __observablehq__ !== "undefined"))) {
        throw new Error(`${path} failed to load: ${[...pageErrors, ...consoleErrors].join("; ") || "unknown error"}`); // prettier-ignore
      }
    } catch (error) {
      await context.close();
      throw error;
    }
    return {page, context, pageErrors, requests};
  }

  function getPage(path: string): Promise<NotebookPage> {
    let page = pages.get(path);
    if (!page) {
      pages.set(path, (page = open(path)));
      page.then(({page}) => page.on("close", () => pages.delete(path)), () => pages.delete(path));
    }
    return page;
  }

  /** Waits for hot module replacement to bring the page up to date. */
  async function sync(page: Page, filename: string, cells: NotebookCell[] | undefined, timeout: number): Promise<void> { // prettier-ignore
    const keys = cells?.map((cell) => cell.key);
    let nudged = false;
    const deadline = performance.now() + timeout;
    while (true) {
      await page.waitForFunction(() => typeof __observablehq__ !== "undefined", null, {timeout});
      const current = await page.evaluate(() => __observablehq__.keys()).catch(() => null); // navigating
      if (!keys || (current && current.join() === keys.join())) return;
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${filename} to update`); // prettier-ignore
      if (current && !nudged) {
        server.watcher.emit("change", filename); // in case the watcher hasn’t noticed yet
        nudged = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function handle(request: EvalRequest): Promise<EvalResponse> {
    const {path, expressions = [], define = {}, screenshots = [], timings, cells: list, width, dark, har, timeout = 30_000} = request; // prettier-ignore
    const filename = resolve(server.config.root, path);
    const definitions = expressions.map(transpileExpression);
    const redefinitions = Object.entries(define).map(([name, value]) => [name, transpileExpression(value)] as const); // prettier-ignore
    const isolated = redefinitions.length > 0 || width !== undefined || dark !== undefined || har !== undefined; // prettier-ignore
    const {page, context, pageErrors, requests} = isolated ? await open(path, {width, dark, har}) : await getPage(path); // prettier-ignore
    try {
      // The notebook is rendered once the page has loaded it.
      const cells = await getCells(filename);
      const locate = (id: number): CellLocation => {
        const index = cells?.findIndex((cell) => cell.id === id) ?? -1;
        if (index < 0) return {};
        const {outputs, value} = cells![index];
        return {index: index + 1, name: outputs[0], source: firstLine(value)};
      };
      await sync(page, filename, cells, timeout);
      for (const [name, definition] of redefinitions) {
        if ("error" in definition) throw decodeError(definition.error);
        await page.evaluate(([name, definition]) => __observablehq__.redefine(name, definition), [name, definition] as const); // prettier-ignore
      }
      const results: EvalResult[] = await page.evaluate(
        ([definitions, timeout]) =>
          Promise.all(
            (definitions as (EvalDefinition | EvalResult)[]).map((d) =>
              "body" in d ? __observablehq__.evaluate(d, timeout) : d
            )
          ) as Promise<unknown>,
        [definitions as unknown, timeout] as const
      ) as EvalResult[];

      // When checking, screenshotting or listing the whole notebook, wait for
      // every cell; otherwise, the expressions’ inputs have resolved, and the
      // rest only get a moment.
      const settleTimeout = expressions.length && !screenshots.length && !list ? Math.min(timeout, 1000) : timeout; // prettier-ignore
      const pending = await page.evaluate((timeout) => __observablehq__.settle(timeout), settleTimeout); // prettier-ignore

      const shots: EvalResponse["screenshots"] = [];
      for (const target of screenshots) {
        try {
          shots.push({target, png: (await screenshot(page, target, cells, timeout)).toString("base64")}); // prettier-ignore
        } catch (error) {
          shots.push({target, error: encode(error)});
        }
      }

      return {
        results: results.map((result, i) => ({expression: expressions[i], ...result})),
        screenshots: shots,
        pending,
        errors: (await page.evaluate(() => __observablehq__.errors())).map((e) => ({...e, ...locate(e.id)})), // prettier-ignore
        warnings: checkCells(cells ?? []),
        console: (await page.evaluate(() => __observablehq__.console())).map((m) => (m.id === undefined ? m : {...m, ...locate(m.id)})), // prettier-ignore
        requests: requests.splice(0),
        pageErrors: pageErrors.splice(0),
        timings: timings ? (await page.evaluate(() => __observablehq__.timings())).map((t) => ({...t, ...locate(t.id)})) : undefined, // prettier-ignore
        cells: list ? await summarize(page, cells ?? []) : undefined
      };
    } finally {
      if (isolated) await context.close(); // also saves any recording
    }
  }

  server.middlewares.use(EVAL_PATH, async (request, response) => {
    if (request.method !== "POST") {
      response.statusCode = 405;
      response.end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      const result = await handle(JSON.parse(body));
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(result));
    } catch (error) {
      response.statusCode = 500;
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({error: encode(error)}));
    }
  });

  server.httpServer?.on("close", async () => {
    const b = browser;
    browser = undefined;
    pages.clear();
    if (b) await (await b).close();
  });
}

/** Lists every cell with what it defines and reads, its state, and its latest run time. */
async function summarize(page: Page, cells: NotebookCell[]): Promise<CellSummary[]> {
  const statuses = new Map((await page.evaluate(() => __observablehq__.statuses())).map(({id, ...s}) => [id, s])); // prettier-ignore
  const timings = new Map((await page.evaluate(() => __observablehq__.timings())).map((t) => [t.id, t.last])); // prettier-ignore
  const defined = new Set(cells.flatMap((cell) => cell.outputs));
  return cells.map(({id, outputs, inputs, value}, i) => ({
    index: i + 1,
    id,
    outputs,
    inputs: inputs.filter((name) => defined.has(name)),
    ...(statuses.get(id) ?? {status: "static"}),
    last: timings.get(id),
    source: firstLine(value)
  }));
}

/**
 * Returns the cell a screenshot target names, if any: a position (such as
 * "3"), an id (such as "#3", stable if declared in the notebook), or a name
 * the cell defines. Other targets are expressions.
 */
export function findCell(cells: NotebookCell[], target: string): NotebookCell | undefined {
  if (/^#\d+$/.test(target)) {
    const cell = cells.find((cell) => cell.id === +target.slice(1));
    if (!cell) throw new Error(`no cell with id ${target.slice(1)}`);
    return cell;
  }
  if (/^\d+$/.test(target)) {
    const cell = cells[+target - 1];
    if (!cell) throw new Error(`no cell ${target}; the notebook has ${cells.length} cells`);
    return cell;
  }
  if (/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(target)) return cells.find((cell) => cell.outputs.includes(target)); // prettier-ignore
}

/**
 * Screenshots a cell, given its position (such as "3") or a name it defines,
 * or else the DOM node returned by an expression, once any images in it (such
 * as map tiles) load.
 */
async function screenshot(page: Page, target: string, cells: NotebookCell[] | undefined, timeout: number): Promise<Buffer> { // prettier-ignore
  let selector: string;
  const cell = findCell(cells ?? [], target);
  if (cell) {
    selector = `#cell-${cell.id}`;
  } else {
    const definition = transpileExpression(target);
    if ("error" in definition) throw decodeError(definition.error);
    await page.evaluate(([d, timeout]) => __observablehq__.mount(d, timeout), [definition, timeout] as const); // prettier-ignore
    selector = `#${MOUNT_ID}`;
  }
  try {
    await page.evaluate(([s, timeout]) => __observablehq__.loadImages(s, timeout), [selector, timeout] as const); // prettier-ignore
    const element = page.locator(selector);
    const box = await element.boundingBox();
    if (!box?.width || !box.height) throw new Error(`cell ${target} displays nothing`);
    return await element.screenshot({animations: "disabled", timeout});
  } finally {
    if (selector === `#${MOUNT_ID}`) await page.evaluate(() => __observablehq__.unmount());
  }
}

function firstLine(source: string): string {
  return source.trim().split("\n")[0];
}

/** Finds problems without running the notebook: for now, duplicate definitions. */
function checkCells(cells: NotebookCell[]): string[] {
  const definers = new Map<string, number[]>();
  cells.forEach(({outputs}, i) => {
    for (const name of outputs) definers.set(name, [...(definers.get(name) ?? []), i + 1]);
  });
  return Array.from(definers)
    .filter(([, indexes]) => indexes.length > 1)
    .map(([name, indexes]) => `${name} is defined in cells ${indexes.join(" and ")}`);
}

/** Returns when a HAR file’s first request was made. */
async function getHarTime(path: string): Promise<Date> {
  const {log} = JSON.parse(await readFile(path, "utf-8"));
  const times = log.entries.map((entry: {startedDateTime: string}) => +new Date(entry.startedDateTime)); // prettier-ignore
  if (!times.length) throw new Error(`${path} has no requests`);
  return new Date(Math.min(...times));
}

function transpileExpression(expression: string): EvalDefinition | {error: Encoded} {
  try {
    const {body, inputs = []} = transpileJavaScript(expression, {resolveLocalImports: true});
    return {body, inputs};
  } catch (error) {
    return {error: encode(error)};
  }
}

function decodeError(error: Encoded): Error {
  return typeof error === "object" && error && "$" in error && error.$ === "error"
    ? Object.assign(new Error(error.message), {name: error.name})
    : new Error(String(error));
}

async function launch(): Promise<Browser> {
  let chromium: typeof import("playwright").chromium;
  try {
    ({chromium} = await import("playwright"));
  } catch {
    throw new Error("notebooks eval requires playwright; run: npm add -D playwright && npx playwright install chromium"); // prettier-ignore
  }
  return chromium.launch();
}
