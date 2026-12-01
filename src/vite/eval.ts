import {resolve} from "node:path";
import type {Browser, Page} from "playwright";
import type {ViteDevServer} from "vite";
import {transpileJavaScript} from "../javascript/transpile.js";
import type {CellError, EvalDefinition, EvalResult} from "../runtime/eval.js";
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
  /** how long to wait for each step, in milliseconds */
  timeout?: number;
};

export type EvalResponse = {
  /** the result of each expression, in order */
  results: ({expression: string} & EvalResult)[];
  /** the number of variables still pending once the notebook settled */
  pending: number;
  /** errors displayed by cells, with the cell’s position and first line */
  errors: (CellError & {index?: number; source?: string})[];
  /** uncaught errors on the page since the previous request */
  pageErrors: string[];
};

type NotebookPage = {page: Page; pageErrors: string[]};

/** A cell of the notebook as currently on disk. */
export type NotebookCell = {id: number; key: string; value: string};

declare const __observablehq__: HotEval;

/**
 * Serves notebooks eval from the preview server. Each notebook is loaded once
 * into a headless browser and kept open, so its cells keep running across
 * requests and file edits arrive through hot module replacement, as in a
 * browser tab. Before evaluating, the page is brought up to date with the
 * notebook on disk, as given by getCells.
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

  async function open(path: string): Promise<NotebookPage> {
    const base = server.resolvedUrls?.local[0];
    if (!base) throw new Error("preview server is not listening");
    const page = await (await getBrowser()).newPage();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text())); // prettier-ignore
    try {
      const response = await page.goto(new URL(path, base).href);
      if (!response?.ok()) throw new Error(`${path}: ${response?.status() ?? "no response"}`);
      // Module scripts run before the load event, so the hooks are installed by
      // now, unless the notebook failed to load.
      if (!(await page.evaluate(() => typeof __observablehq__ !== "undefined"))) {
        throw new Error(`${path} failed to load: ${[...pageErrors, ...consoleErrors].join("; ") || "unknown error"}`); // prettier-ignore
      }
    } catch (error) {
      await page.close();
      throw error;
    }
    return {page, pageErrors};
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

  async function handle({path, expressions = [], define = {}, timeout = 30_000}: EvalRequest): Promise<EvalResponse> { // prettier-ignore
    const filename = resolve(server.config.root, path);
    const definitions = expressions.map(transpileExpression);
    const redefinitions = Object.entries(define).map(([name, value]) => [name, transpileExpression(value)] as const); // prettier-ignore

    // Redefining variables would affect later requests, so use a new page.
    const isolated = redefinitions.length > 0;
    const {page, pageErrors} = isolated ? await open(path) : await getPage(path);
    try {
      const cells = await getCells(filename);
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
      // When checking the whole notebook, wait for every cell; otherwise, the
      // expressions’ inputs have resolved, and the rest only get a moment.
      const settleTimeout = expressions.length ? Math.min(timeout, 1000) : timeout;
      const pending = await page.evaluate((timeout) => __observablehq__.settle(timeout), settleTimeout); // prettier-ignore
      const errors = await page.evaluate(() => __observablehq__.errors());
      return {
        results: results.map((result, i) => ({expression: expressions[i], ...result})),
        pending,
        errors: errors.map((error) => {
          const index = cells?.findIndex((cell) => cell.id === error.id) ?? -1;
          if (index < 0) return error;
          const source = cells![index].value.trim().split("\n")[0];
          return {...error, index: index + 1, source};
        }),
        pageErrors: pageErrors.splice(0)
      };
    } finally {
      if (isolated) await page.close();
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
