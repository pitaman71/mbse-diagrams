"""The layout driver: a diagram's layout followed from its journal, one transaction at a time
([CAP-261: layout driven by any journal transaction](mbse:mbse-basis/docs/capabilities/README.md#CAP-261)).

A `Driver` follows one store, the layout store, which holds a replica of the logical layout and what the layouts derive
from it. `follow(transaction)` is given a journal's transaction, a `Changes.Transaction`, what a transaction changed as
mbse-schemas gathers it at its commit
([CAP-270: a transaction's changes observed at its commit](mbse:mbse-basis/docs/capabilities/README.md#CAP-270)), in the
store's own schemas, and needs to know nothing else of it: it sections the journal transaction into the logical
layout's changes, as data, anticipates what they remove, applies it (`Changes.apply`), and calls the container layout
and placement functions they imply, so that the layout is a function of the journal alone. It follows it in
transactions of the layout store, each reading again what it reads: one anticipating what it removes; one applying it,
by `store.transduce`; one following what it adds, which placement follows too; and one for each mutation placement
writes. Each object the journal transaction names is read within them: one held before by its reference, read along
its path from its singleton; one it makes, once it is applied, through an entry it inserts that links it to one
already read. It returns the container layout's adjustments, in order, each object they name by its
reference (`References.OfObject`), a value that outlives the transaction, and the mutation placement wrote, which it
has run, or None. `placement(diagram)` gives a diagram's placement, a `Placement.Layout`, as followed.

The changes it reads, and what follows each:

- A shape that leaves the grid that holds it, by a containment entry removed or one inserted that moves it from the
  top level into a container: before the journal transaction, `Container.removing`, where it has a cell, and
  placement's `removing`; placement then follows the grid it left, as well as the one it joins.
- A shape that joins a grid, by a containment entry inserted or removed, or a new member of the diagram: after the
  journal transaction, `Container.added`, where a grid holds it and it has no cell.
- An adjacency spec deleted, or one whose shapes or rotation change: before the journal transaction,
  `Container.unjoining`, where it has a rule and neither of its shapes is leaving its grid, whose `removing` drops it.
- An adjacency spec made, or changed: after the journal transaction, `Container.adjoined`, where its shapes have cells.
- A grid made, or its span, axis or cell rotation set: after the journal transaction, `Container.configured`, first.
- The diagram's `grid_span` or `grid_grows` set: after the journal transaction, `Container.defaulted`.

Then, where the store holds the physical layout's schemas, placement follows what the journal transaction and the
container layout's adjustments touched, in each diagram they touched. What it cannot follow it leaves, as it is: a
shape no grid holds is not placed, an entry change that names an object by anything but a symbol of the journal
transaction is not followed, and nothing is refused, since every recipient of a journal transaction must accept or
reject it alike: where the store refuses to apply it, the driver raises a `ValueError` with the refusal's message,
the store's refusal, not one of its own, having anticipated what it would remove.
"""

from __future__ import annotations

from typing import Any

from mbse.Schemas.Framework import Changes, Plain, References

from . import Container, Logical, Placement

__all__ = ["Driver"]

SETTINGS = ("span", "grows", "cell_rotation")  # a grid's
DEFAULTS = ("grid_span", "grid_grows")  # the diagram's
NAMED = ("shape", "container", "from_shape", "to_shape")  # what an adjustment names


class Driver:
    """The layout of a store, followed one journal transaction at a time."""

    def __init__(self, store: Any) -> None:
        self._store = store
        self._layouts: dict[str, Placement.Layout] = {}  # placement, by its diagram's name
        try:
            store.registered("Physical.OfFrame")
            self._physical = True
        except LookupError:
            self._physical = False

    def follow(self, transaction: Any) -> tuple[list[dict[str, Any]], Any]:
        """Follows a journal's transaction, `transaction`, a `Changes.Transaction`: anticipates what it removes,
        applies it, and follows what it adds. Returns the container layout's adjustments, in order, each object they
        name by its reference, and the placement mutation run, or None."""
        store = self._store
        plain = Plain.ToPlain(store)(store.registered("Changes.Transaction"), transaction)
        journal = Plain.FromPlain(store)(store.registered("Changes.Journal"), [plain])
        held_paths = {name: given["reference"]["path"] for name, given in plain["symbols"].items()
                      if "reference" in given}  # a store following its journal holds what it names

        # before: what the journal transaction removes, while it still exists
        with store.interpreter().transaction():  # the layer's transaction, as its interpreter gives it
            held = {name: _designated(store, path) for name, path in held_paths.items()}
            schemas = {name: held[name].as_schema() if name in held else
                       store.registered(_schema_name(given["schema"]["path"]))
                       for name, given in plain["symbols"].items()}
            entries, assigned = _sectioned(plain, schemas)

            moving: dict[str, None] = {}  # shapes whose grid may change, in order
            specs_gone: dict[str, None] = {}  # specs deleted or changed
            specs_new: dict[str, None] = {}  # specs made or changed
            gone_specs: list[Any] = []  # the specs deleted, by their owner's key
            for verb, relation, links, values in entries:
                if relation.name == "Logical.Containment":
                    moving[links["child"]] = None
                elif relation.name == "Logical.InDiagram" and verb == "insert":
                    moving[links["shape"]] = None
                elif relation.name in ("Logical.AdjacencyFrom", "Logical.AdjacencyTo"):
                    (specs_gone if links["adjacency"] in held else specs_new)[links["adjacency"]] = None
                    specs_new[links["adjacency"]] = None
                elif relation.name == "Logical.Owns" and verb == "remove" and "owned" not in links:
                    for e in held[links["owner"]].owns:
                        if e.name.get() == values.get("name") and e.owned.as_schema().name == "Logical.OfAdjacency":
                            gone_specs.append(e.owned)
            for symbol, name in assigned:
                if name == "rotation" and schemas[symbol].name == "Logical.OfAdjacency":
                    if symbol in held:
                        specs_gone[symbol] = None
                    specs_new[symbol] = None

            adjustments: list[dict[str, Any]] = []
            leaving = [held[s] for s in moving if s in held and list(held[s].cell)]
            left = [References.of(store, Logical.holding(shape)) for shape in leaving]  # the grids they leave, which
            unjoined = [*gone_specs, *(held[s] for s in specs_gone)]  # placement follows too
            for shape in leaving:
                adjustments += Container.removing(shape)
            for spec in unjoined:
                shapes = [e.shape for e in [*spec.from_shape, *spec.to_shape]]
                if list(spec.rule) and not any(any(s is x for x in leaving) for s in shapes):
                    adjustments += Container.unjoining(spec)
            for shape in leaving:
                layout = self._layouts.get(Logical.name_of(_diagram_of(shape)))
                if layout is not None:
                    layout.removing(shape)
            before = _named(store, adjustments)

        _run(store, lambda t: Changes.apply(t, journal))

        # after: what the journal transaction adds
        with store.interpreter().transaction():
            frame = _found(entries, {name: _designated(store, path) for name, path in held_paths.items()})
            grids = [frame[s] for s in frame if schemas[s].name == "Logical.OfGrid"
                     and (s not in held or any(n in SETTINGS for symbol, n in assigned if symbol == s))]
            diagrams = [frame[s] for s, n in assigned if n in DEFAULTS and schemas[s].name == "Logical.OfDiagram"]
            adjustments = []
            for grid in grids:
                adjustments += Container.configured(grid)
            for diagram in dict.fromkeys(diagrams):
                adjustments += Container.defaulted(diagram)
            for s in moving:
                shape = frame[s]
                if Logical.holding(shape) is not None and not list(shape.cell):
                    adjustments += Container.added(shape)
            for s in specs_new:
                spec = frame[s]
                shapes = [e.shape for e in [*spec.from_shape, *spec.to_shape]]
                if len(shapes) == 2 and all(list(x.cell) for x in shapes) and not list(spec.rule):
                    adjustments += Container.adjoined(spec)
            touched = [_designated(store, _path(store, x)) for x in [*left, *_touched(before)]]
            placed = self._place([*frame.values(), *touched, *grids, *_touched(adjustments)])
            after = _named(store, adjustments)
        for tx in placed:
            _run(store, tx)
        return [*before, *after], placed[-1] if placed else None

    def placement(self, diagram: Any) -> Placement.Layout | None:
        """The placement of `diagram`, as followed; None before it is first placed."""
        return self._layouts.get(Logical.name_of(diagram))

    def _place(self, touched: list[Any]) -> list[Any]:
        """Placement follows what was touched, in each diagram touched: the mutations it writes, which the caller runs
        once the transaction open ends."""
        if not self._physical:
            return []
        by: dict[Any, list[Any]] = {}
        for x in touched:
            diagram = _diagram_of(x)
            if diagram is not None:
                by.setdefault(diagram, []).append(x)
        written = []
        for diagram, xs in by.items():
            name = Logical.name_of(diagram)
            layout = self._layouts.get(name)
            if layout is None:
                layout = self._layouts[name] = Placement.Layout(diagram)
            tx = layout.follow(xs)
            if tx is not None:
                written.append(tx)
        return written


def _run(store: Any, expression: Any) -> None:
    """Executes a transaction's expression, a transaction of its own (`store.transduce`); raises the error that
    refused it, where it was refused, as its outcome, the stream's end, gives it."""
    *_, end = store.transduce(expression)()
    if not end.committed.get():
        raise ValueError(end.refusal.message.get())


def _path(store: Any, reference: Any) -> Any:
    """The path of an object's reference, its plain form."""
    return Plain.ToPlain(store)(reference.as_schema(), reference)["path"]


def _named(store: Any, adjustments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Adjustments, each object they name by its reference, a value that outlives the transaction."""
    return [{k: References.of(store, v) if k in NAMED else v for k, v in a.items()} for a in adjustments]


def _designated(store: Any, path: dict[str, Any]) -> Any:
    """The object a reference's path designates, its plain form, read within the transaction open: from its singleton,
    through each entry it passes, by the keys it gives."""
    x, at = store.singleton(path["singleton"]), path["next"]
    while "entry" in at:
        x = getattr(x, at["entry"]["i"])(at["entry"]["properties"])
        at = at["entry"]["next"]
    return x


def _schema_name(path: dict[str, Any]) -> str:
    """The name of the schema a schema object's path designates: its module's, then its own."""
    names, at = [], path["next"]
    while "entry" in at:
        names.append(at["entry"]["properties"]["name"])
        at = at["entry"]["next"]
    return ".".join(names)


def _sectioned(plain: dict[str, Any], schemas: dict[str, Any]) -> tuple[list[Any], list[tuple[str, str]]]:
    """A journal transaction's changes, as data: each relation entry inserted or removed, as its verb, its relation,
    its links' symbols, the holder's among them, and its properties; and each property set or cleared, by symbol and
    name. A link that names an object by anything but a symbol is left out."""
    entries: list[Any] = []
    assigned: list[tuple[str, str]] = []
    for change in plain["changes"]:
        ((kind, action),) = change.items()
        ((verb, body),) = action.items()
        if kind == "property":
            assigned.append((body["holder"], body["name"]))
            continue
        holder = body["holder"]["symbol"]
        adjacency = schemas[holder].adjacencies[body["adjacency"]]
        links = {adjacency.me: holder, **{n: link["symbol"] for n, link in body.get("links", {}).items()
                                          if "symbol" in link}}
        entries.append((verb, adjacency.relation, links, body.get("properties", {})))
    return entries, assigned


def _found(entries: list[Any], bound: dict[str, Any]) -> dict[str, Any]:
    """Each symbol of a journal transaction just applied, bound to its object: one held before as `bound` has it; one
    it made through an entry it inserted, linking it and an object bound, read from that object's adjacency, until
    none is left to bind."""
    found = True
    while found:
        found = False
        for verb, relation, links, values in entries:
            known = [n for n, s in links.items() if s in bound]
            if verb != "insert" or not known or len(known) == len(links):
                continue
            x = bound[links[known[0]]]
            for name, adjacency in x.as_schema().adjacencies.items():
                if adjacency.relation is not relation or adjacency.me != known[0]:
                    continue
                for e in getattr(x, name):
                    if all(getattr(e, n) is bound[links[n]] for n in known) \
                            and all(getattr(e, k).get() == v for k, v in values.items()):
                        bound.update({s: getattr(e, n) for n, s in links.items() if s not in bound})
                        found = True
    return bound


def _touched(adjustments: list[dict[str, Any]]) -> list[Any]:
    """The shapes and containers the container layout's adjustments name."""
    return [a[k] for a in adjustments for k in NAMED if k in a]


def _diagram_of(x: Any) -> Any:
    """The diagram `x` is in, or is; None for what is in none, the directory or a schema's."""
    while x is not None and x.as_schema().name != "Logical.OfDiagram":
        x = Logical.owner_of(x)
    return x
