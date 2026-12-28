import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCatalogQuery } from "../src/catalog/validation.js";
import { catalogStatements } from "../src/catalog/query.js";
import { parseStoreDirectoryQuery } from "../src/discovery/validation.js";
import { createAttributeInput } from "../src/categories/validation.js";
const id = "abcdef00-0000-4000-8000-000000000001";
const attr = "abcdef00-0000-4000-8000-000000000002";
const url = (value: string) => "/products?" + new URLSearchParams({ categoryId: id, [`text[${attr}]`]: value });
test("text filters are normalized and bounded; wildcards remain literal SQL parameters", () => {
 const query = parseCatalogQuery(url("  БаВовна  100%_  "));
 assert.deepEqual(query.attributes, [{ attributeId: attr, kind: "text", value: "бавовна 100%_" }]);
 for (const value of ["", "   ", "x".repeat(201), "\0"]) assert.throws(() => parseCatalogQuery(url(value)));
 assert.throws(() => parseCatalogQuery(url("x") + `&bool[${attr}]=true`));
 assert.throws(() => parseCatalogQuery(url("x") + `&text[${attr}]=y`));
 const sql = catalogStatements(query).page;
 assert(sql.values.includes("%бавовна 100\\%\\_%"));
 assert(!sql.text.includes("бавовна"));
});
test("store suggestions search validates names and preserves ordinary directory requests", () => {
 assert.deepEqual(parseStoreDirectoryQuery("/stores?q=%20Green%20&pageSize=3"), { page: 1, pageSize: 3, q: "green" });
 assert.deepEqual(parseStoreDirectoryQuery("/stores"), { page: 1, pageSize: 24 });
 for (const suffix of ["q=x&q=y", "q=%00", "q=" + "a".repeat(201)]) assert.throws(() => parseStoreDirectoryQuery("/stores?" + suffix));
});
test("admin can enable text filtering while text variant axes stay forbidden", () => {
 const input = { expectedVersion: 1, reason: "Додати фільтр матеріалу", name: "Матеріал", slug: "material", type: "TEXT", filterable: true };
 assert(createAttributeInput.safeParse(input).success);
 assert(!createAttributeInput.safeParse({ ...input, variantable: true }).success);
});
