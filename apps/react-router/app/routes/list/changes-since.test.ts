import { describe, expect, test } from "vitest";
import { changesSince } from "./changes-since";

const milk = { id: "milk", value: "Milk" };
const bread = { id: "bread", value: "Bread" };
const eggs = { id: "eggs", value: "Eggs" };
const seen = [milk, bread, eggs];

describe("changesSince", () => {
  test("nothing, for a save that only adds", () => {
    expect(changesSince(seen, seen)).toEqual({ editedIds: [], reordered: false });
  });

  test("an edit names just that item", () => {
    const items = [milk, { ...bread, value: "Rye bread" }, eggs];
    expect(changesSince(seen, items)).toEqual({ editedIds: ["bread"], reordered: false });
  });

  test("a delete isn't a reorder, though the rows below move up", () => {
    expect(changesSince(seen, [bread, eggs])).toEqual({ editedIds: [], reordered: false });
  });

  test("a move is a reorder, and not an edit", () => {
    expect(changesSince(seen, [eggs, milk, bread])).toEqual({ editedIds: [], reordered: true });
  });

  test("an edit, a move and a delete in one save", () => {
    const items = [eggs, { ...milk, value: "Oat milk" }];
    expect(changesSince(seen, items)).toEqual({ editedIds: ["milk"], reordered: true });
  });

  // An item added offline is in the form before the server has it.
  test("rows the server hasn't sent don't count", () => {
    const added = { id: "added", value: "Tea" };
    expect(changesSince(seen, [milk, added, bread, eggs])).toEqual({
      editedIds: [],
      reordered: false,
    });
  });
});
