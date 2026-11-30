/**
 * The layout driver: a diagram's layout followed from its journal, one transaction at a time ([CAP-261: layout driven
 * by any journal transaction](mbse:mbse-basis/docs/capabilities/README.md#CAP-261)).
 *
 * A `Driver` follows one store, the layout store, which holds a replica of the logical layout and what the layouts
 * derive from it. `follow(transaction)` is given a journal's transaction, a `Changes.Transaction`, what a transaction
 * changed as mbse-schemas gathers it at its commit ([CAP-270: a transaction's changes observed at its
 * commit](mbse:mbse-basis/docs/capabilities/README.md#CAP-270)), in the store's own schemas, and needs to know nothing
 * else of it: it sections the journal transaction into the logical layout's changes, as data, anticipates what they
 * remove, applies it (`Changes.apply`), and calls the container layout and placement functions they imply, so that the
 * layout is a function of the journal alone. It follows it in transactions of the layout store, each reading again what
 * it reads: one anticipating what it removes; one applying it, by `store.transduce`; one following what it adds, which
 * placement follows too; and one for each mutation placement writes. Each object the journal transaction names is read
 * within them: one held before by its reference, read along its path from its singleton; one it makes, once it is
 * applied, through an entry it inserts that links it to one already read. It returns the
 * container layout's adjustments, in order, each object they name by its reference (`References.OfObject`), a value
 * that outlives the transaction, and the mutation placement wrote, which it has run, or null. `placement(diagram)`
 * gives a diagram's placement, a `Placement.Layout`, as followed.
 *
 * The changes it reads, and what follows each:
 *
 * - A shape that leaves the grid that holds it, by a containment entry removed or one inserted that moves it from the
 *   top level into a container: before the journal transaction, `Container.removing`, where it has a cell, and
 *   placement's `removing`; placement then follows the grid it left, as well as the one it joins.
 * - A shape that joins a grid, by a containment entry inserted or removed, or a new member of the diagram: after the
 *   journal transaction, `Container.added`, where a grid holds it and it has no cell.
 * - An adjacency spec deleted, or one whose shapes or rotation change: before the journal transaction,
 *   `Container.unjoining`, where it has a rule and neither of its shapes is leaving its grid, whose `removing` drops
 *   it.
 * - An adjacency spec made, or changed: after the journal transaction, `Container.adjoined`, where its shapes have
 *   cells.
 * - A grid made, or its span, axis or cell rotation set: after the journal transaction, `Container.configured`, first.
 * - The diagram's `grid_span` or `grid_grows` set: after the journal transaction, `Container.defaulted`.
 *
 * Then, where the store holds the physical layout's schemas, placement follows what the journal transaction and the
 * container layout's adjustments touched, in each diagram they touched. What it cannot follow it leaves, as it is: a
 * shape no grid holds is not placed, an entry change that names an object by anything but a symbol of the journal
 * transaction is not followed, and nothing is refused, since every recipient of a journal transaction must accept or
 * reject it alike: where the store refuses to apply it, the driver throws a `ValueError` with the refusal's message,
 * the store's refusal, not one of its own, having anticipated what it would remove.
 */

import { Changes, JSON as Json, Plain, References } from "@mbse/schemas/Framework";
import * as Errors from "@mbse/schemas/Framework/Errors";

import * as Container from "./Container.js";
import * as Logical from "./Logical.js";
import * as Placement from "./Placement.js";

const SETTINGS = ["span", "grows", "cell_rotation"]; // a grid's
const DEFAULTS = ["grid_span", "grid_grows"]; // the diagram's
const NAMED = ["shape", "container", "from_shape", "to_shape"]; // what an adjustment names

/** A relation entry a journal transaction inserts or removes: its verb, its relation, its links' symbols, the
 * holder's among them, and its properties. */
type Entry = [string, any, Record<string, string>, Record<string, unknown>];

/** The layout of a store, followed one journal transaction at a time. */
export class Driver {
  private store: any;
  private layouts = new Map<string, Placement.Layout>(); // placement, by its diagram's name
  private physical: boolean;

  constructor(store: any) {
    this.store = store;
    try {
      store.registered("Physical.OfFrame");
      this.physical = true;
    } catch {
      this.physical = false;
    }
  }

  /** Follows a journal's transaction, `transaction`, a `Changes.Transaction`: anticipates what it removes, applies it,
   * and follows what it adds. Returns the container layout's adjustments, in order, each object they name by its
   * reference, and the placement mutation run, or null. */
  follow(transaction: unknown): [Container.Adjustment[], any] {
    const store = this.store;
    const text = Json.dumps(Plain.ToPlain(store)(store.registered("Changes.Transaction"), transaction));
    const plain = JSON.parse(text);
    const journal = Plain.FromPlain(store)(store.registered("Changes.Journal"), [Json.loads(text)]);
    const symbols = Object.entries(plain.symbols) as [string, any][];
    const heldPaths = new Map(symbols.filter(([, given]) => "reference" in given)
      .map(([name, given]) => [name, given.reference.path])); // a store following its journal holds what it names
    let entries: Entry[] = [];
    let assigned: [string, string][] = [];
    const schemas = new Map<string, any>();
    const held = new Set<string>(heldPaths.keys());
    const moving = new Set<string>(); // shapes whose grid may change, in order
    const specsNew = new Set<string>(); // specs made or changed
    let left: any[] = []; // the grids the shapes leaving leave, which placement follows too, by their references

    // before: what the journal transaction removes, while it still exists
    // the layer's transaction, as its interpreter gives it
    const before: Container.Adjustment[] = store.interpreter().transaction(() => {
      const bound = new Map([...heldPaths].map(([name, path]) => [name, designated(store, path)]));
      for (const [name, given] of symbols) {
        schemas.set(name, bound.has(name) ? bound.get(name).as_schema()
          : store.registered(schemaName(given.schema.path)));
      }
      [entries, assigned] = sectioned(plain, schemas);
      const specsGone = new Set<string>(); // specs deleted or changed
      const goneSpecs: any[] = []; // the specs deleted, by their owner's key
      for (const [verb, relation, links, values] of entries) {
        if (relation.name === "Logical.Containment") {
          moving.add(links.child as string);
        } else if (relation.name === "Logical.InDiagram" && verb === "insert") {
          moving.add(links.shape as string);
        } else if (relation.name === "Logical.AdjacencyFrom" || relation.name === "Logical.AdjacencyTo") {
          const adjacency = links.adjacency as string;
          (held.has(adjacency) ? specsGone : specsNew).add(adjacency);
          specsNew.add(adjacency);
        } else if (relation.name === "Logical.Owns" && verb === "remove" && !("owned" in links)) {
          for (const e of bound.get(links.owner as string).owns) {
            if (e.name.get() === values.name && e.owned.as_schema().name === "Logical.OfAdjacency") {
              goneSpecs.push(e.owned);
            }
          }
        }
      }
      for (const [symbol, name] of assigned) {
        if (name === "rotation" && schemas.get(symbol).name === "Logical.OfAdjacency") {
          if (held.has(symbol)) specsGone.add(symbol);
          specsNew.add(symbol);
        }
      }
      const adjustments: Container.Adjustment[] = [];
      const leaving = [...moving].filter((s) => bound.has(s)).map((s) => bound.get(s))
        .filter((shape) => [...shape.cell].length > 0);
      left = leaving.map((shape) => References.of(store, Logical.holding(shape)));
      const unjoined = [...goneSpecs, ...[...specsGone].map((s) => bound.get(s))];
      for (const shape of leaving) adjustments.push(...Container.removing(shape));
      for (const spec of unjoined) {
        const shapes = [...spec.from_shape, ...spec.to_shape].map((e: any) => e.shape);
        if ([...spec.rule].length > 0 && !shapes.some((s) => leaving.includes(s))) {
          adjustments.push(...Container.unjoining(spec));
        }
      }
      for (const shape of leaving) this.layouts.get(Logical.name_of(diagramOf(shape)) as string)?.removing(shape);
      return named(store, adjustments);
    });

    run(store, (t: any) => Changes.apply(t, journal));

    // after: what the journal transaction adds
    const [after, placed] = store.interpreter().transaction((): [Container.Adjustment[], any[]] => {
      const frame = found(entries, new Map([...heldPaths].map(([name, path]) => [name, designated(store, path)])));
      const grids = [...frame.keys()].filter((s) => schemas.get(s).name === "Logical.OfGrid" &&
        (!held.has(s) || assigned.some(([symbol, n]) => symbol === s && SETTINGS.includes(n))))
        .map((s) => frame.get(s));
      const diagrams = assigned.filter(([s, n]) => DEFAULTS.includes(n) && schemas.get(s).name === "Logical.OfDiagram")
        .map(([s]) => frame.get(s));
      const adjustments: Container.Adjustment[] = [];
      for (const grid of grids) adjustments.push(...Container.configured(grid));
      for (const diagram of new Set(diagrams)) adjustments.push(...Container.defaulted(diagram));
      for (const s of moving) {
        const shape = frame.get(s);
        if (Logical.holding(shape) !== null && [...shape.cell].length === 0) {
          adjustments.push(...Container.added(shape));
        }
      }
      for (const s of specsNew) {
        const spec = frame.get(s);
        const shapes = [...spec.from_shape, ...spec.to_shape].map((e: any) => e.shape);
        if (shapes.length === 2 && shapes.every((x) => [...x.cell].length > 0) && [...spec.rule].length === 0) {
          adjustments.push(...Container.adjoined(spec));
        }
      }
      const touched = [...left, ...touchedBy(before)].map((x) => designated(store, pathOf(store, x)));
      return [named(store, adjustments),
        this.place([...frame.values(), ...touched, ...grids, ...touchedBy(adjustments)])];
    });
    for (const tx of placed) run(store, tx);
    return [[...before, ...after], placed.length ? placed[placed.length - 1] : null];
  }

  /** The placement of `diagram`, as followed; null before it is first placed. */
  placement(diagram: any): Placement.Layout | null {
    return this.layouts.get(Logical.name_of(diagram) as string) ?? null;
  }

  /** Placement follows what was touched, in each diagram touched: the mutations it writes, which the caller runs once
   * the transaction open ends. */
  private place(touched: any[]): any[] {
    if (!this.physical) return [];
    const by = new Map<any, any[]>();
    for (const x of touched) {
      const diagram = diagramOf(x);
      if (diagram !== null) by.set(diagram, [...(by.get(diagram) ?? []), x]);
    }
    const written: any[] = [];
    for (const [diagram, xs] of by) {
      const name = Logical.name_of(diagram) as string;
      let layout = this.layouts.get(name);
      if (layout === undefined) {
        layout = new Placement.Layout(diagram);
        this.layouts.set(name, layout);
      }
      const tx = layout.follow(xs);
      if (tx !== null) written.push(tx);
    }
    return written;
  }
}

/** Executes a transaction's expression, a transaction of its own (`store.transduce`); throws the error that refused
 * it, where it was refused, as its outcome, the stream's end, gives it. */
function run(store: any, expression: unknown): void {
  let end: any = null;
  store.transduce(expression)().subscribe((item: any) => { end = item; });
  if (!end.committed.get()) throw new Errors.ValueError(end.refusal.message.get());
}

/** The path of an object's reference, its plain form. */
function pathOf(store: any, reference: any): any {
  return JSON.parse(Json.dumps(Plain.ToPlain(store)(reference.as_schema(), reference))).path;
}

/** Adjustments, each object they name by its reference, a value that outlives the transaction. */
function named(store: any, adjustments: Container.Adjustment[]): Container.Adjustment[] {
  return adjustments.map((a) => Object.fromEntries(Object.entries(a).map(([k, v]) =>
    [k, NAMED.includes(k) ? References.of(store, v) : v])));
}

/** The object a reference's path designates, its plain form, read within the transaction open: from its singleton,
 * through each entry it passes, by the keys it gives. */
function designated(store: any, path: any): any {
  let x = store.singleton(path.singleton);
  for (let at = path.next; "entry" in at; at = at.entry.next) x = x[at.entry.i](at.entry.properties);
  return x;
}

/** The name of the schema a schema object's path designates: its module's, then its own. */
function schemaName(path: any): string {
  const names: string[] = [];
  for (let at = path.next; "entry" in at; at = at.entry.next) names.push(at.entry.properties.name);
  return names.join(".");
}

/** A journal transaction's changes, as data: each relation entry inserted or removed, as its verb, its relation, its
 * links' symbols, the holder's among them, and its properties; and each property set or cleared, by symbol and name.
 * A link that names an object by anything but a symbol is left out. */
function sectioned(plain: any, schemas: Map<string, any>): [Entry[], [string, string][]] {
  const entries: Entry[] = [];
  const assigned: [string, string][] = [];
  for (const change of plain.changes) {
    const [kind, action] = Object.entries(change)[0] as [string, any];
    const [verb, body] = Object.entries(action)[0] as [string, any];
    if (kind === "property") {
      assigned.push([body.holder, body.name]);
      continue;
    }
    const holder: string = body.holder.symbol;
    const adjacency = schemas.get(holder).adjacencies.get(body.adjacency);
    const links: Record<string, string> = { [adjacency.me]: holder };
    for (const [n, link] of Object.entries(body.links ?? {}) as [string, any][]) {
      if ("symbol" in link) links[n] = link.symbol;
    }
    entries.push([verb, adjacency.relation, links, body.properties ?? {}]);
  }
  return [entries, assigned];
}

/** Each symbol of a journal transaction just applied, bound to its object: one held before as `bound` has it; one it
 * made through an entry it inserted, linking it and an object bound, read from that object's adjacency, until none is
 * left to bind. */
function found(entries: Entry[], bound: Map<string, any>): Map<string, any> {
  for (let more = true; more;) {
    more = false;
    for (const [verb, relation, links, values] of entries) {
      const known = Object.keys(links).filter((n) => bound.has(links[n] as string));
      if (verb !== "insert" || known.length === 0 || known.length === Object.keys(links).length) continue;
      const first = known[0] as string;
      const x = bound.get(links[first] as string);
      for (const [name, adjacency] of x.as_schema().adjacencies as Map<string, any>) {
        if (adjacency.relation !== relation || adjacency.me !== first) continue;
        for (const e of x[name]) {
          if (known.every((n) => e[n] === bound.get(links[n] as string)) &&
            Object.entries(values).every(([k, v]) => String(e[k].get()) === String(v))) {
            for (const [n, s] of Object.entries(links)) if (!bound.has(s)) bound.set(s, e[n]);
            more = true;
          }
        }
      }
    }
  }
  return bound;
}

/** The shapes and containers the container layout's adjustments name. */
function touchedBy(adjustments: Container.Adjustment[]): any[] {
  return adjustments.flatMap((a) => NAMED.filter((k) => k in a).map((k) => a[k]));
}

/** The diagram `x` is in, or is; null for what is in none, the directory or a schema's. */
function diagramOf(x: any): any {
  while (x !== null && x.as_schema().name !== "Logical.OfDiagram") x = Logical.owner_of(x);
  return x;
}
