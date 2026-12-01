import type {DefineState, Definition} from "./define.js";
import {undefine} from "./define.js";
import type {CellError, CellStatus, CellTiming, ConsoleMessage, EvalDefinition, EvalResult} from "./eval.js"; // prettier-ignore
import {captureConsole, drainConsole, evaluate, getCellErrors, getStatus, getTimings} from "./eval.js"; // prettier-ignore
import {loadImages, mount, redefine, settle, timed, unmount} from "./eval.js";
import {define, main} from "./index.js";
import {mapAssets} from "./stdlib/assets.js";
import type {FileInfo} from "./stdlib/fileAttachment.js";
import {registerFile, requireFileRegistration} from "./stdlib/fileAttachment.js";

/** A rendered cell, as exported by the notebook module in the preview server. */
export type HotCell = {
  /** the cell id */
  id: number;
  /** a hash of the cell’s rendered html and definition */
  key: string;
  /** the static HTML for this cell: the cell’s root element, and any pinned source */
  html: string;
  /** the cell’s definition, if not static */
  definition?: Definition;
};

/** The notebook module exported by the preview server. */
export type HotNotebook = {
  /** the document title */
  title: string;
  /** the rendered cells, in order */
  cells: HotCell[];
  /** the mapping from static asset paths to URLs, if any */
  assets?: Map<string, string>;
  /** the files referenced by the notebook, by name, if any */
  files?: Map<string, FileInfo>;
};

/** A cell’s initial (server-rendered) state. */
export type HotInitialCell = {
  /** the cell id */
  id: number;
  /** a hash of the cell’s rendered html and definition */
  key: string;
  /** the number of top-level nodes */
  length: number;
};

type MountedCell = {
  /** the cell id */
  id: number;
  /** a hash of the cell’s rendered html and definition */
  key: string;
  /** the top-level nodes for this cell; the first is the cell’s root */
  nodes: ChildNode[];
  /** the define state, if the cell is defined */
  state?: DefineState;
};

/**
 * Mounts the specified notebook, adopting the server-rendered cells as
 * described by initial, and returns a function that can be used to apply
 * subsequent updates to the notebook. When updating, only cells whose rendered
 * content has changed are redefined; unchanged cells continue running.
 */
export function hot(
  notebook: HotNotebook,
  initial: HotInitialCell[]
): (notebook: HotNotebook) => void {
  let cells: MountedCell[] = [];
  let files = new Map<string, FileInfo>();

  requireFileRegistration(true);

  for (const {id, key, length} of initial) {
    let node: ChildNode | null = document.getElementById(`cell-${id}`);
    if (!node) continue;
    const nodes: ChildNode[] = [node];
    while (nodes.length < length && (node = node.nextSibling)) nodes.push(node);
    cells.push({id, key, nodes});
  }

  function update({title, cells: newCells, assets, files: newFiles = new Map()}: HotNotebook): void {
    if (document.title !== title) document.title = title;

    // Register the current files (before any cells are defined), and
    // unregister any old files that are no longer referenced.
    for (const name of files.keys()) if (!newFiles.has(name)) registerFile(name, null);
    for (const [name, info] of newFiles) registerFile(name, info);
    files = newFiles;

    // Determine where cells are inserted; this must happen before removal.
    const first = cells[0]?.nodes[0];
    const parent = first?.parentNode ?? document.querySelector("main") ?? document.body;
    const anchor = first ? first.previousSibling : parent.lastChild;

    // Undefine any old cells that are no longer present.
    const newKeys = new Set(newCells.map((cell) => cell.key));
    const cellByKey = new Map(cells.map((cell) => [cell.key, cell]));
    const oldCellById = new Map<number, MountedCell>();
    for (const cell of cells) {
      if (newKeys.has(cell.key)) continue;
      if (cell.state) undefine(cell.state);
      oldCellById.set(cell.id, cell);
    }

    // Compute the new cells, reusing unchanged cells as-is.
    const defines: MountedCell[] = [];
    cells = newCells.map(({id, key, html, definition}) => {
      let cell = cellByKey.get(key);
      if (cell) {
        // Server-rendered cells are not yet defined.
        if (definition && !cell.state) defines.push(cell);
        return cell;
      }
      const fragment = parseHtml(html);
      if (assets) for (const element of fragment.children) mapAssets(element, assets);
      const nodes = Array.from(fragment.childNodes);
      const old = oldCellById.get(id);
      if (old?.state && definition) {
        // When redefining a cell, reuse its root and state to avoid flashing:
        // the old display is retained until the new definition displays.
        oldCellById.delete(id);
        for (const node of old.nodes.slice(1)) node.remove();
        nodes[0] = old.nodes[0];
        cell = {id, key, nodes, state: old.state};
      } else {
        cell = {id, key, nodes};
      }
      if (definition) defines.push(cell);
      return cell;
    });

    // Remove the old cells’ nodes, and insert (or move) the new cells’ nodes.
    for (const cell of oldCellById.values()) {
      for (const node of cell.nodes) node.remove();
    }
    let previous = anchor;
    for (const cell of cells) {
      for (const node of cell.nodes) {
        const next = previous ? previous.nextSibling : parent.firstChild;
        if (node !== next) parent.insertBefore(node, next);
        previous = node;
      }
    }

    // Lastly, define the new cells. This happens synchronously after
    // undefining the old cells so that the runtime only sees the final state.
    const definitions = new Map(newCells.map((cell) => [cell.key, cell.definition]));
    for (const cell of defines) {
      cell.state ??= {root: cell.nodes[0] as HTMLDivElement, expanded: [], variables: []};
      define(cell.state, timed(definitions.get(cell.key)!));
    }
  }

  captureConsole();
  update(notebook);

  (globalThis as {__observablehq__?: HotEval}).__observablehq__ = {
    keys: () => cells.map((cell) => cell.key),
    settle: (timeout) => settle(main, timeout),
    errors: getCellErrors,
    timings: getTimings,
    statuses: () => Promise.all(cells.map(async ({id, state}) => ({id, ...(await getStatus(state?.variables[0]))}))), // prettier-ignore
    console: drainConsole,
    evaluate: (definition, timeout) => evaluate(main, definition, timeout),
    redefine: (name, definition) => redefine(main, name, definition),
    mount: (definition, timeout) => mount(main, definition, timeout),
    unmount,
    loadImages
  };

  return update;
}

/** The hooks notebooks eval uses to query the page, via the preview server. */
export type HotEval = {
  /** the keys of the currently-mounted cells, to detect pending updates */
  keys(): string[];
  /** waits for every visible variable to settle; returns how many are pending */
  settle(timeout: number): Promise<number>;
  /** the errors currently displayed by cells */
  errors(): CellError[];
  /** how long each cell has taken to run */
  timings(): CellTiming[];
  /** whether each mounted cell has a value, an error, or neither yet */
  statuses(): Promise<({id: number} & CellStatus)[]>;
  /** returns and clears the console messages logged since the last call */
  console(): Promise<ConsoleMessage[]>;
  evaluate(definition: EvalDefinition, timeout: number): Promise<EvalResult>;
  redefine(name: string, definition: EvalDefinition): void;
  /** displays a DOM node value at the end of the notebook, for a screenshot */
  mount(definition: EvalDefinition, timeout: number): Promise<void>;
  unmount(): void;
  /** waits for the images in the selected element to load */
  loadImages(selector: string, timeout: number): Promise<void>;
};

function parseHtml(html: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
}
