import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { transformWithOxc } from "vite";
import { cities } from "../src/data/cities.js";
import * as dateTime from "../src/utils/dateTime.js";
import {
  buildInteractiveComparisonSearch,
  parseTimeComparisonSearch,
} from "../src/utils/timeComparisonUrl.js";

const source = await readFile(new URL("../src/pages/ComparisonPage.jsx", import.meta.url), "utf8");
const { code } = await transformWithOxc(source, "ComparisonPage.jsx", {
  jsx: { runtime: "classic", pragma: "createElement" },
});
const withoutImports = (value) => value.replace(/^import[\s\S]*?;\r?\n/gm, "");
const text = (node) => node == null || typeof node === "boolean" ? "" : Array.isArray(node)
  ? node.map(text).join("") : typeof node === "object" ? node.children.map(text).join("") : String(node);
function findAll(node, predicate) {
  if (node == null || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, predicate));
  return [...(predicate(node) ? [node] : []), ...node.children.flatMap((child) => findAll(child, predicate))];
}
function render(fromCity = "athens", toCity = "dubai", now = new Date("2027-01-15T07:00:00Z")) {
  const context = vm.createContext({
    ...dateTime, cities, Link: "Link",
    useNow: () => now,
    useParams: () => ({ fromCity, toCity }),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  });
  vm.runInContext(withoutImports(code).replace("export default function", "function"), context);
  return context.ComparisonPage();
}
const seasonalSections = (tree) => findAll(tree, (node) =>
  node.type === "section" && node.props["aria-labelledby"] === "athens-dubai-seasonal-heading");

// Independent expectations transcribed from IANA Europe/Athens + EU rules and
// Asia/Dubai, reviewed December 1, 2026; never derived from application output.
// https://data.iana.org/time-zones/tzdb/europe (Athens base +02; EU summer +01)
// https://data.iana.org/time-zones/tzdb/asia (Dubai +04; no seasonal rules)
const examples = [
  { date: "2027-01-15", label: "January 15, 2027", offset: "+02:00", utc: "2027-01-15T07:00:00Z", time: "11:00:00", hours: 2 },
  { date: "2027-07-15", label: "July 15, 2027", offset: "+03:00", utc: "2027-07-15T06:00:00Z", time: "10:00:00", hours: 1 },
];
for (const example of examples) {
  test(example.date + ": published example agrees with the existing engine and independent rules", () => {
    const result = dateTime.convertLocalDateTime({
      date: example.date, time: "09:00", sourceTimeZone: "Europe/Athens",
      destinationTimeZone: "Asia/Dubai", disambiguation: "reject",
    });
    assert.equal(result.status, "success");
    assert.equal(result.instant, example.utc);
    assert.deepEqual(result.source, {
      timeZone: "Europe/Athens", date: example.date, time: "09:00:00", offset: example.offset,
    });
    assert.deepEqual(result.destination, {
      timeZone: "Asia/Dubai", date: example.date, time: example.time, offset: "+04:00",
    });
    assert.equal(result.dayDifference, 0);
    assert.equal(result.dayRelation, "same-day");
    assert.equal(dateTime.getTimeDifferenceMinutes("Europe/Athens", "Asia/Dubai", new Date(example.utc)), example.hours * 60);
    const rows = findAll(seasonalSections(render())[0], (node) => node.type === "li");
    const row = rows.find((node) => text(node).includes(example.label));
    assert.ok(row, "The verified example must be visible");
    assert.match(text(row), new RegExp("9:00 AM in Athens \\(UTC\\+" + example.offset.slice(2, 3) + "\\) is " + Number(example.time.slice(0, 2)) + ":00 AM in Dubai \\(UTC\\+4\\), the same day\\."));
    assert.match(text(row), new RegExp("Dubai is " + example.hours + " hours? ahead\\."));
    const [date] = findAll(row, (node) => node.type === "time");
    assert.equal(date.props.dateTime, example.date);
    assert.equal(text(date), example.label);
  });
}

test("the selected page explains seasonal differences and keeps examples separate from live clocks", () => {
  const winter = render();
  const summer = render("athens", "dubai", new Date("2027-07-15T06:00:00Z"));
  const [section] = seasonalSections(winter);
  assert.equal(seasonalSections(winter).length, 1);
  assert.match(text(section), /Athens observes daylight saving time; Dubai does not/);
  assert.match(text(section), /UTC\+4 all year/);
  assert.match(text(section), /UTC\+2 in winter to UTC\+3 in summer/);
  assert.equal(findAll(section, (node) => node.type === "li").length, 2);
  const [heading] = findAll(section, (node) => node.type === "h2");
  assert.equal(heading.props.id, section.props["aria-labelledby"]);
  assert.equal(text(seasonalSections(summer)[0]), text(section));
  assert.notEqual(text(winter), text(summer), "Live clocks and difference still follow now");
  assert.equal(findAll(winter, (node) => node.type === "h1").length, 1);
  assert.equal(findAll(winter, (node) => ["meta", "link", "title", "script"].includes(node.type)).length, 0);
});

test("the calculator link hydrates Athens and Dubai and retains both when selecting a date", () => {
  const [section] = seasonalSections(render());
  const [link] = findAll(section, (node) => node.type === "Link");
  assert.equal(link.props.to, "/time-difference?from=athens&to=dubai");
  assert.match(text(link), /Athens\u2013Dubai Time Difference calculator/);
  const url = new URL(link.props.to, "https://www.youhora.com");
  const state = parseTimeComparisonSearch(url.search);
  assert.equal(state.mode, "current");
  assert.deepEqual([state.fromCity.slug, state.toCity.slug], ["athens", "dubai"]);
  const specific = parseTimeComparisonSearch(buildInteractiveComparisonSearch(url.search, {
    ...state, mode: "specific", date: "2027-07-15", time: "09:00",
  }));
  assert.deepEqual([specific.fromCity.slug, specific.toCity.slug], ["athens", "dubai"]);
  assert.equal(specific.status, "success");
  assert.equal(specific.selectedConversion.destination.time, "10:00:00");
});

test("reversed and unrelated comparisons retain their original sections, clocks and links", () => {
  for (const [from, to] of [
    ["dubai", "athens"], ["athens", "london"], ["london", "dubai"],
    ["dubai", "london"], ["toronto", "london"], ["athens", "athens"],
  ]) {
    const tree = render(from, to);
    assert.equal(seasonalSections(tree).length, 0, from + "/" + to);
    assert.doesNotMatch(text(tree), /daylight saving time|January 15, 2027|July 15, 2027|Check your date/);
    assert.equal(findAll(tree, (node) => node.type === "section").length, 2);
    assert.equal(findAll(tree, (node) => node.props.className === "time-zone-clarity").length, 2);
    const links = findAll(tree, (node) => node.type === "Link");
    assert.deepEqual(links.map((node) => node.props.to), ["/compare/" + to + "/" + from, "/time-difference"]);
  }
  assert.equal(seasonalSections(render("unknown", "dubai")).length, 0);
  assert.equal(seasonalSections(render("athens", "unknown")).length, 0);
});
