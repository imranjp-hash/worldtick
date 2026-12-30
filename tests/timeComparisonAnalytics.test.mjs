import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { transformWithOxc } from "vite";
import { cities } from "../src/data/cities.js";
import * as dateTime from "../src/utils/dateTime.js";
import * as timeComparisonUrl from "../src/utils/timeComparisonUrl.js";
import * as calendarEvent from "../src/utils/calendarEvent.js";
import * as ics from "../src/utils/ics.js";

const analyticsSource = await readFile(new URL("../src/utils/analytics.js", import.meta.url), "utf8");
const pageSource = await readFile(new URL("../src/pages/TimeDifferencePage.jsx", import.meta.url), "utf8");
const siteSource = await readFile(new URL("../src/config/site.js", import.meta.url), "utf8");
const { code: pageCode } = await transformWithOxc(pageSource, "TimeDifferencePage.jsx", {
  jsx: { runtime: "classic", pragma: "createElement" },
});
const withoutImports = (source) => source.replace(/^import[\s\S]*?;\r?\n/gm, "");
const siteContext = vm.createContext({ URL, youHoraLogo: "test-logo" });
vm.runInContext(withoutImports(siteSource)
  .replaceAll("export const", "const")
  .replaceAll("export function", "function"), siteContext);

function analyticsHarness(production = true) {
  const scripts = [];
  const window = {};
  const context = vm.createContext({
    window, URL, Date,
    siteConfig: { analytics: { measurementId: "G-TEST" }, productionOrigin: "https://example.test" },
    document: {
      getElementById: (id) => scripts.find((script) => script.id === id),
      createElement: () => ({
        dataset: {}, listeners: {},
        addEventListener(type, listener) {
          (this.listeners[type] ||= []).push(listener);
        },
      }),
      head: { appendChild: (script) => scripts.push(script) },
    },
  });
  vm.runInContext(withoutImports(analyticsSource)
    .replaceAll("export function", "function")
    .replaceAll("export async function", "async function")
    .replaceAll("import.meta.env.PROD", String(production)), context);
  context.initializeConsentDefaults();
  const calls = () => Array.from(window.dataLayer || [], (args) => Array.from(args));
  return {
    context, scripts, window, calls,
    events: () => calls().filter((call) => call[0] === "event" && call[1] === "time_comparison_completed"),
    copyEvents: () => calls().filter((call) => call[0] === "event" && call[1] === "comparison_link_copied"),
    finishLoad(type = "load") {
      for (const listener of scripts[0].listeners[type] || []) listener(new Error("test load failure"));
    },
  };
}

// Isolate real JSX handlers with a small router/hooks harness, without a DOM dependency.
// Navigation commits on render; repeated renders retain the same location object.
// This exercises side-effect isolation and stale handlers, not a real React renderer.
function pageHarness(analytics, calculate = dateTime.getTimeDifferenceMinutes, initialLocation = {}, options = {}) {
  const slots = [];
  const effects = new Map();
  const pendingEffects = new Map();
  const timers = new Map();
  const clipboardWrites = [];
  const calendarDownloads = [];
  const navigator = options.navigator ?? {
    clipboard: { writeText: async (text) => { clipboardWrites.push(text); } },
  };
  const pending = [];
  const navigations = [];
  const history = [{ pathname: "/time-difference", search: "", hash: "", state: null, key: "initial", ...initialLocation }];
  let historyIndex = 0;
  let nextKey = 0;
  let renderedEntry;
  let location;
  let index = 0;
  let tree;
  let renderAgain = false;
  let mounted = true;
  let elapsed = 0;
  let nextTimer = 0;
  let now = new Date("2026-09-07T12:00:00Z");
  let systemNowEpochMilliseconds = options.systemNowEpochMilliseconds ?? Date.now();
  const PageDate = options.systemNowEpochMilliseconds === undefined
    ? Date
    : class extends Date {
        static now() { return systemNowEpochMilliseconds; }
      };
  const context = vm.createContext({
    ...dateTime,
    ...calendarEvent,
    ...ics,
    React: { Fragment: "Fragment" },
    Component: React.Component, RangeError,
    URLSearchParams,
    navigator,
    Date: PageDate,
    window: {
      location: { origin: "http://localhost:5173" },
      setTimeout(callback, delay) {
        const id = ++nextTimer;
        timers.set(id, { callback, due: elapsed + delay });
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    },
    getTimeDifferenceMinutes: calculate,
    getTimeZoneDisplay: options.getTimeZoneDisplay ?? dateTime.getTimeZoneDisplay,
    convertLocalDateTime: options.convertLocalDateTime ?? dateTime.convertLocalDateTime,
    getCurrentEpochMilliseconds: () => systemNowEpochMilliseconds,
    downloadIcsFile: options.downloadIcsFile ?? ((payload) => calendarDownloads.push(payload)),
    ...timeComparisonUrl,
    cities,
    siteConfig: { publicSiteName: "Test" },
    getSiteUrl: options.getSiteUrl ?? ((path) => `https://example.test${path}`),
    Link: "Link", StructuredData: "StructuredData",
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useNow: () => now,
    useLocation: () => location,
    useNavigate: () => (destination, options) => {
      navigations.push({ destination, options });
      const entry = { ...destination, state: options.state, key: String(++nextKey) };
      if (options.replace) history[historyIndex] = entry;
      else history.splice(++historyIndex, history.length, entry);
    },
    useRef(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = { current: initial };
      return slots[slot];
    },
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === "function" ? initial() : initial;
      return [slots[slot], (value) => {
        assert.ok(mounted, "state must not update after unmount");
        const next = typeof value === "function" ? value(slots[slot]) : value;
        if (!Object.is(slots[slot], next)) {
          slots[slot] = next;
          renderAgain = true;
        }
      }];
    },
    useLayoutEffect(setup, deps) {
      const slot = index++;
      const previous = effects.get(slot);
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        pendingEffects.set(slot, { setup, deps });
      }
    },
    useMemo(factory, deps) {
      const slot = index++;
      const previous = slots[slot];
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
        slots[slot] = { value: factory(), deps };
      }
      return slots[slot].value;
    },
    trackTimeComparisonCompleted(params) {
      pending.push(analytics.context.trackTimeComparisonCompleted(params));
    },
    trackComparisonLinkCopied(params) {
      pending.push(analytics.context.trackComparisonLinkCopied(params));
    },
  });
  vm.runInContext(withoutImports(pageCode).replace("export default function", "function"), context);
  function nodes(type, node = tree) {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap((child) => nodes(type, child));
    return [...(node.type === type ? [node] : []), ...nodes(type, node.children)];
  }
  function nodeText(node) {
    if (node === null || node === undefined || typeof node === "boolean") return "";
    if (typeof node !== "object") return String(node);
    if (Array.isArray(node)) return node.map(nodeText).join("");
    return node.children.map(nodeText).join("");
  }
  function render() {
    if (renderedEntry !== history[historyIndex]) {
      renderedEntry = history[historyIndex];
      location = { ...renderedEntry };
    }
    let passes = 0;
    do {
      assert.ok(++passes < 25, "render must settle");
      renderAgain = false;
      index = 0;
      tree = context.TimeDifferenceCalculator();
    } while (renderAgain);
    for (const [slot, effect] of pendingEffects) {
      effects.get(slot)?.cleanup?.();
      effects.set(slot, { ...effect, cleanup: effect.setup() });
    }
    pendingEffects.clear();
  }
  render();
  return {
    render,
    navigator,
    clipboardWrites,
    calendarDownloads,
    copy: () => nodes("button").find((node) => node.props.className === "time-difference-copy-button").props.onClick(),
    copyButton: () => nodes("button").find((node) => node.props.className === "time-difference-copy-button"),
    copyLabel: () => nodes("button").find((node) => node.props.className === "time-difference-copy-button").children.join(""),
    calendarButton: () => nodes("button").find(
      (node) => node.props.className === "time-difference-calendar-button",
    ),
    calendarHandler: () => nodes("button").find(
      (node) => node.props.className === "time-difference-calendar-button",
    )?.props.onClick,
    downloadCalendar: () => nodes("button").find(
      (node) => node.props.className === "time-difference-calendar-button",
    )?.props.onClick(),
    status: () => nodes("span").find((node) => node.props.role === "status"),
    timerCount: () => timers.size,
    advance(milliseconds) {
      const end = elapsed + milliseconds;
      while (timers.size) {
        const [id, timer] = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
        if (timer.due > end) break;
        elapsed = timer.due;
        timers.delete(id);
        timer.callback();
      }
      elapsed = end;
      render();
    },
    replayEffects() {
      for (const effect of effects.values()) effect.cleanup?.();
      for (const effect of effects.values()) effect.cleanup = effect.setup();
    },
    unmount() {
      for (const effect of effects.values()) effect.cleanup?.();
      mounted = false;
    },
    tick() { now = new Date(now.getTime() + 1000); render(); },
    setNow(value) { now = new Date(value); render(); },
    setSystemNow(value) { systemNowEpochMilliseconds = value; },
    select(field, value) { nodes("select")[field].props.onChange({ target: { value } }); },
    swap() { nodes("button").find((node) => node.props.className === "time-difference-swap-button").props.onClick(); },
    setMode(value) {
      const label = value === "specific" ? "Specific date & time" : "Current time";
      nodes("button").find((node) => nodeText(node) === label).props.onClick();
      render();
    },
    mode: () => nodes("button")
      .filter((node) => node.props["aria-pressed"] === true)
      .map(nodeText)[0],
    setInput(type, value) {
      nodes("input").find((node) => node.props.type === type).props.onChange({ target: { value } });
      render();
    },
    input: (type) => nodes("input").find((node) => node.props.type === type),
    chooseOccurrence(value) {
      nodes("input").find((node) => node.props.type === "radio" && node.props.value === value).props.onChange();
      render();
    },
    radios: () => nodes("input").filter((node) => node.props.type === "radio"),
    labels: () => nodes("label"),
    text: () => nodeText(tree),
    pair: () => nodes("select").map((node) => node.props.value),
    links: () => nodes("Link"),
    structuredData: () => nodes("StructuredData")[0].props.data,
    location: () => location,
    navigations,
    historyLength: () => history.length,
    visit(search, extra = {}) {
      history.splice(++historyIndex, history.length, {
        pathname: "/time-difference", search, hash: "", state: null, key: String(++nextKey), ...extra,
      });
      render();
    },
    back() { if (historyIndex > 0) historyIndex--; render(); },
    forward() { if (historyIndex < history.length - 1) historyIndex++; render(); },
    settle: () => Promise.all(pending),
  };
}

async function readyAnalytics() {
  const analytics = analyticsHarness();
  analytics.context.setAnalyticsConsent(true);
  const loading = analytics.context.loadAnalytics();
  analytics.finishLoad();
  await loading;
  return analytics;
}

test("current mode derives timezone clarity from the supplied now instant", async () => {
  const presentationInstants = [];
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  }, {
    getTimeZoneDisplay(timeZone, instant) {
      presentationInstants.push(instant.getTime());
      return dateTime.getTimeZoneDisplay(timeZone, instant);
    },
  });

  assert.deepEqual(presentationInstants, [
    Date.parse("2026-09-07T12:00:00Z"),
    Date.parse("2026-09-07T12:00:00Z"),
  ]);
  assert.match(page.text(), /Eastern Daylight Time · UTC−4/);
  assert.match(page.text(), /British Summer Time · UTC\+1/);
  assert.doesNotMatch(page.text(), /America\/Toronto|Europe\/London/);
});

test("specific-date mode is opt-in, retains values, waits for complete input and copies full state", async () => {
  const analytics = await readyAnalytics();
  let conversions = 0;
  const disambiguations = [];
  const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {}, {
    convertLocalDateTime(input) {
      conversions += 1;
      disambiguations.push(input.disambiguation);
      return dateTime.convertLocalDateTime(input);
    },
  });

  assert.equal(page.mode(), "Current time");
  assert.equal(page.input("date"), undefined);
  assert.equal(conversions, 0);

  page.setMode("specific");
  assert.equal(page.mode(), "Specific date & time");
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(page.copyButton().props.disabled, true);
  assert.equal(conversions, 0);
  page.setInput("date", "2020-01-15");
  assert.equal(conversions, 0);
  page.setInput("time", "09:00");
  assert.equal(conversions, 1);
  assert.equal(page.copyButton().props.disabled, false);

  page.setMode("current");
  assert.equal(page.copyLabel(), "Copy comparison link");
  page.setMode("specific");
  assert.equal(page.input("date").props.value, "2020-01-15");
  assert.equal(page.input("time").props.value, "09:00");
  assert.equal(analytics.events().length, 0);

  const labels = page.labels();
  assert.equal(labels.find((label) => label.props.htmlFor === "time-difference-from-city") !== undefined, true);
  assert.equal(labels.find((label) => label.props.htmlFor === "time-difference-to-city") !== undefined, true);
});

test("specific conversion uses the selected instant and renders complete same-, next- and previous-day output", async () => {
  const analytics = await readyAnalytics();
  const presentationInstants = [];
  const sameDay = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  }, {
    getTimeZoneDisplay(timeZone, instant) {
      presentationInstants.push(instant.getTime());
      return dateTime.getTimeZoneDisplay(timeZone, instant);
    },
  });
  sameDay.setMode("specific");
  presentationInstants.length = 0;
  sameDay.setInput("date", "2027-03-15");
  sameDay.setInput("time", "09:00");
  assert.deepEqual(presentationInstants.slice(-2), [
    Date.parse("2027-03-15T13:00:00Z"),
    Date.parse("2027-03-15T13:00:00Z"),
  ]);
  assert.equal(presentationInstants.includes(Date.parse("2026-09-07T12:00:00Z")), false);
  assert.match(sameDay.text(), /London is ahead of Toronto at this time/);
  assert.match(sameDay.text(), /4h 0m/);
  assert.match(sameDay.text(), /Monday, March 15, 2027/);
  assert.match(sameDay.text(), /9:00 AM/);
  assert.match(sameDay.text(), /1:00 PM/);
  assert.match(sameDay.text(), /Eastern Daylight Time · UTC−4/);
  assert.match(sameDay.text(), /Greenwich Mean Time · UTC\+0/);
  assert.doesNotMatch(sameDay.text(), /Eastern Standard Time · UTC−5/);
  assert.match(sameDay.text(), /Same day/);

  const nextDay = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=tokyo",
  });
  nextDay.setMode("specific");
  nextDay.setInput("date", "2027-12-31");
  nextDay.setInput("time", "23:30");
  assert.match(nextDay.text(), /Friday, December 31, 2027/);
  assert.match(nextDay.text(), /Saturday, January 1, 2028/);
  assert.match(nextDay.text(), /Next day/);

  const previousDay = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?from=tokyo&to=toronto",
  });
  previousDay.setMode("specific");
  previousDay.setInput("date", "2027-01-15");
  previousDay.setInput("time", "00:15");
  assert.match(previousDay.text(), /Thursday, January 14, 2027/);
  assert.match(previousDay.text(), /Previous day/);
});

test("ordinary shared specific URLs hydrate exactly without analytics or initial rewriting", async () => {
  const analytics = await readyAnalytics();
  const search = "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&utm_source=shared";
  const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search, hash: "#calculator", state: { source: "shared" },
  });
  assert.equal(page.mode(), "Specific date & time");
  assert.deepEqual(page.pair(), ["toronto", "london"]);
  assert.equal(page.input("date").props.value, "2027-01-15");
  assert.equal(page.input("time").props.value, "09:00");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.match(page.text(), /Eastern Standard Time · UTC−5/);
  assert.match(page.text(), /Greenwich Mean Time · UTC\+0/);
  assert.equal(page.copyButton().props.disabled, false);
  assert.equal(page.location().search, search);
  assert.equal(page.location().hash, "#calculator");
  assert.deepEqual(page.location().state, { source: "shared" });
  assert.equal(page.navigations.length, 0);
  assert.equal(analytics.events().length, 0);
  assert.equal(analytics.copyEvents().length, 0);
});

test("shared ambiguous URLs restore either occurrence by interpretation", async () => {
  for (const [occurrence, destinationTime, sourceTimeZone] of [
    ["earlier", "5:30 AM", "Eastern Daylight Time · UTC−4"],
    ["later", "6:30 AM", "Eastern Standard Time · UTC−5"],
  ]) {
    const analytics = await readyAnalytics();
    const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
      search: `?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=${occurrence}`,
    });
    assert.equal(page.radios().find((radio) => radio.props.value === occurrence).props.checked, true);
    assert.match(page.text(), new RegExp(destinationTime));
    assert.match(page.text(), new RegExp(sourceTimeZone));
    assert.equal(page.copyButton().props.disabled, false);
    assert.equal(analytics.events().length, 0);
    assert.equal(analytics.copyEvents().length, 0);
  }
});

test("calendar control is Specific-only, remains visible when unavailable and enables for a resolved future instant", async () => {
  const page = pageHarness(await readyAnalytics(), undefined, {
    search: "?from=toronto&to=london",
  });
  assert.equal(page.calendarButton(), undefined);

  page.setMode("specific");
  assert.equal(page.calendarButton().props.disabled, true);
  assert.equal(page.calendarButton().props.type, "button");
  assert.match(page.text(), /Download calendar event \(\.ics\)/);
  page.setInput("date", "2027-03-27");
  page.setInput("time", "09:00");
  assert.equal(page.calendarButton().props.disabled, false);
});

test("shared ordinary, earlier and later URLs download the exact selected instant and canonical description", async () => {
  const cases = [
    [
      "?from=toronto&to=london&mode=specific&date=2027-03-27&time=09%3A00&utm_source=shared",
      "20270327T130000Z",
      null,
    ],
    [
      "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=earlier&utm_source=shared",
      "20271107T053000Z",
      "First occurrence",
    ],
    [
      "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later&utm_source=shared",
      "20271107T063000Z",
      "Second occurrence",
    ],
  ];

  for (const [search, expectedStart, occurrenceLabel] of cases) {
    const analytics = await readyAnalytics();
    const callsBefore = analytics.calls();
    const page = pageHarness(analytics, undefined, { search, hash: "#ignored" }, {
      systemNowEpochMilliseconds: Date.UTC(2026, 0, 1),
    });
    assert.equal(page.calendarButton().props.disabled, false, search);
    page.downloadCalendar();
    assert.equal(page.calendarDownloads.length, 1, search);
    const [{ ics: downloadedIcs, filename }] = page.calendarDownloads;
    const logicalIcs = downloadedIcs.replace(/\r\n[ \t]/g, "");
    assert.match(logicalIcs, new RegExp(`DTSTART:${expectedStart}\\r\\n`), search);
    assert.match(logicalIcs, /DTEND:\d{8}T\d{6}Z\r\n/, search);
    assert.match(logicalIcs, /Toronto: Saturday\\, March 27|Toronto: Sunday\\, November 7/, search);
    assert.match(logicalIcs, /Eastern (?:Daylight|Standard) Time · UTC/, search);
    assert.match(logicalIcs, /London:/, search);
    assert.match(logicalIcs, /Comparison: https:\/\/example\.test\/time-difference\?from=toronto&to=london&mode=specific/, search);
    assert.doesNotMatch(logicalIcs, /utm_source|#ignored/, search);
    if (occurrenceLabel) assert.match(logicalIcs, new RegExp(occurrenceLabel), search);
    assert.equal(filename.startsWith("youhora-toronto-london-2027-"), true);
    assert.deepEqual(analytics.calls(), callsBefore);
  }
});

test("unresolved, nonexistent, incomplete and invalid Specific states cannot download", async () => {
  for (const search of [
    "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30",
    "?from=toronto&to=london&mode=specific&date=2027-03-14&time=02%3A30",
    "?from=toronto&to=london&mode=specific&date=2027-01-15",
    "?from=toronto&to=london&mode=specific&date=2027-02-30&time=09%3A00",
    "?from=unknown&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  ]) {
    const page = pageHarness(await readyAnalytics(), undefined, { search }, {
      systemNowEpochMilliseconds: Date.UTC(2026, 0, 1),
    });
    assert.equal(page.calendarButton().props.disabled, true, search);
    page.downloadCalendar();
    assert.equal(page.calendarDownloads.length, 0, search);
  }
});

test("calendar eligibility is strict at the instant boundary and updates with the live page clock", async () => {
  const start = Date.UTC(2027, 0, 15, 14);
  const search = "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00";
  const page = pageHarness(await readyAnalytics(), undefined, { search }, {
    systemNowEpochMilliseconds: start - 1,
  });

  page.setNow(start - 1);
  assert.equal(page.calendarButton().props.disabled, false);
  page.setNow(start);
  assert.equal(page.calendarButton().props.disabled, true);
  assert.equal(page.calendarButton().props["aria-describedby"], "calendar-download-past-help");
  assert.match(page.text(), /This time has already passed\./);

  page.setNow(start - 1);
  assert.equal(page.calendarButton().props.disabled, false);
  page.tick();
  assert.equal(page.calendarButton().props.disabled, true);
});

test("click-time Date.now recheck blocks a stale enabled calendar download", async () => {
  const start = Date.UTC(2027, 0, 15, 14);
  const page = pageHarness(await readyAnalytics(), undefined, {
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  }, { systemNowEpochMilliseconds: start - 1 });
  page.setNow(start - 1);
  assert.equal(page.calendarButton().props.disabled, false);

  page.setSystemNow(start);
  page.downloadCalendar();
  assert.equal(page.calendarDownloads.length, 0);
});

test("a retained calendar handler exports the latest source conversion", async () => {
  const page = pageHarness(await readyAnalytics(), undefined, {
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  }, { systemNowEpochMilliseconds: Date.UTC(2026, 0, 1) });
  const oldHandler = page.calendarHandler();

  page.select(0, "vancouver");
  page.render();
  oldHandler();

  assert.equal(page.calendarDownloads.length, 1);
  const [{ ics: downloadedIcs, filename }] = page.calendarDownloads;
  const logicalIcs = downloadedIcs.replace(/\r\n[ \t]/g, "");
  assert.match(logicalIcs, /DTSTART:20270115T160000Z\r\n/);
  assert.match(logicalIcs, /Vancouver:/);
  assert.doesNotMatch(logicalIcs, /SUMMARY:Toronto/);
  assert.match(filename, /^youhora-vancouver-london-/);
});

test("a retained calendar handler exports the latest destination and wall-time edit", async () => {
  const page = pageHarness(await readyAnalytics(), undefined, {
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  }, { systemNowEpochMilliseconds: Date.UTC(2026, 0, 1) });
  const oldHandler = page.calendarHandler();

  page.select(1, "tokyo");
  page.render();
  page.setInput("date", "2027-01-16");
  page.setInput("time", "10:00");
  oldHandler();

  assert.equal(page.calendarDownloads.length, 1);
  const [{ ics: downloadedIcs, filename }] = page.calendarDownloads;
  const logicalIcs = downloadedIcs.replace(/\r\n[ \t]/g, "");
  assert.match(logicalIcs, /DTSTART:20270116T150000Z\r\n/);
  assert.match(logicalIcs, /SUMMARY:Toronto .* Tokyo meeting/);
  assert.match(logicalIcs, /Comparison: .*to=tokyo.*date=2027-01-16.*time=10%3A00/);
  assert.match(filename, /^youhora-toronto-tokyo-2027-01-16\.ics$/);
});

test("a retained calendar handler exports the latest swapped comparison", async () => {
  const page = pageHarness(await readyAnalytics(), undefined, {
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  }, { systemNowEpochMilliseconds: Date.UTC(2026, 0, 1) });
  const oldHandler = page.calendarHandler();

  page.swap();
  page.render();
  oldHandler();

  assert.equal(page.calendarDownloads.length, 1);
  const [{ ics: downloadedIcs, filename }] = page.calendarDownloads;
  const logicalIcs = downloadedIcs.replace(/\r\n[ \t]/g, "");
  assert.match(logicalIcs, /DTSTART:20270115T090000Z\r\n/);
  assert.match(logicalIcs, /SUMMARY:London .* Toronto meeting/);
  assert.match(filename, /^youhora-london-toronto-/);
});

test("retained calendar handlers follow Back and Forward state", async () => {
  const torontoSearch = "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00";
  const vancouverSearch = "?from=vancouver&to=tokyo&mode=specific&date=2027-01-15&time=09%3A00";
  const page = pageHarness(await readyAnalytics(), undefined, { search: torontoSearch }, {
    systemNowEpochMilliseconds: Date.UTC(2026, 0, 1),
  });
  const torontoHandler = page.calendarHandler();

  page.visit(vancouverSearch);
  const vancouverHandler = page.calendarHandler();
  page.back();
  vancouverHandler();
  page.forward();
  torontoHandler();

  assert.equal(page.calendarDownloads.length, 2);
  const logicalDownloads = page.calendarDownloads.map(({ ics: value }) => value.replace(/\r\n[ \t]/g, ""));
  assert.match(logicalDownloads[0], /DTSTART:20270115T140000Z\r\n/);
  assert.match(logicalDownloads[0], /SUMMARY:Toronto .* London meeting/);
  assert.match(logicalDownloads[1], /DTSTART:20270115T160000Z\r\n/);
  assert.match(logicalDownloads[1], /SUMMARY:Vancouver .* Tokyo meeting/);
});

test("a formerly future shared URL is disabled once its selected instant is past", async () => {
  const page = pageHarness(await readyAnalytics(), undefined, {
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  });
  page.setNow(Date.UTC(2027, 0, 15, 14, 0, 1));
  assert.equal(page.calendarButton().props.disabled, true);
  assert.match(page.text(), /This time has already passed\./);
});

test("unresolved, invalid, incomplete and nonexistent shared state cannot copy a conversion", async () => {
  for (const [search, message] of [
    ["?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30", /Choose the first or second occurrence/],
    ["?from=toronto&to=london&mode=specific&date=2027-01-15", /incomplete/],
    ["?from=toronto&to=london&mode=specific&date=2027-02-30&time=09%3A00", /valid calendar date/],
    ["?from=toronto&to=london&mode=specific&date=2027-03-14&time=02%3A30", /doesn't occur/],
    ["?from=unknown&to=london&mode=specific&date=2027-01-15&time=09%3A00", /unknown or missing city/],
    ["?from=toronto&to=london&date=2027-01-15&time=09%3A00", /invalid/],
    ["?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&occurrence=later", /happens only once/],
  ]) {
    const analytics = await readyAnalytics();
    const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, { search });
    assert.equal(page.mode(), "Specific date & time", search);
    assert.equal(page.copyButton().props.disabled, true, search);
    assert.match(page.text(), message, search);
    assert.doesNotMatch(page.text(), /currently have the same UTC offset|currently.*ahead|currently.*behind/, search);
    await page.copy();
    await page.settle();
    assert.deepEqual(page.clipboardWrites, [], search);
    assert.equal(analytics.copyEvents().length, 0, search);
    assert.equal(page.navigations.length, 0, search);
  }
});

test("mode uses push while specific edits and occurrence use replace", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london&campaign=test",
    hash: "#calculator",
    state: { returnTo: "/cities" },
  });
  page.setMode("specific");
  assert.equal(page.navigations.at(-1).options.replace, false);
  assert.equal(page.historyLength(), 2);
  page.setInput("date", "2027-11-07");
  assert.equal(page.navigations.at(-1).options.replace, true);
  assert.equal(page.historyLength(), 2);
  page.setInput("time", "01:30");
  assert.equal(page.navigations.at(-1).options.replace, true);
  page.chooseOccurrence("later");
  assert.equal(page.navigations.at(-1).options.replace, true);
  assert.equal(page.historyLength(), 2);
  assert.equal(page.location().search, "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later&campaign=test");
  assert.equal(page.location().hash, "#calculator");
  assert.deepEqual(page.location().state, { returnTo: "/cities" });
  page.setMode("current");
  assert.equal(page.navigations.at(-1).options.replace, false);
  assert.equal(page.historyLength(), 3);
  assert.equal(page.location().search, "?from=toronto&to=london&campaign=test");
});

test("back and forward restore exact current and specific URL state without stale occurrence", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  });
  page.setMode("specific");
  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");
  page.chooseOccurrence("later");
  page.setMode("current");
  assert.equal(page.mode(), "Current time");

  page.back();
  assert.equal(page.mode(), "Specific date & time");
  assert.deepEqual(page.pair(), ["toronto", "london"]);
  assert.equal(page.input("date").props.value, "2027-11-07");
  assert.equal(page.input("time").props.value, "01:30");
  assert.equal(page.radios().find((radio) => radio.props.value === "later").props.checked, true);

  page.back();
  assert.equal(page.mode(), "Current time");
  page.forward();
  assert.equal(page.mode(), "Specific date & time");
  assert.equal(page.radios().find((radio) => radio.props.value === "later").props.checked, true);
  page.select(0, "new-york");
  page.render();
  await page.settle();
  assert.equal(page.radios().length, 2);
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
  assert.equal(page.location().search.includes("occurrence="), false);
  assert.equal(analytics.events().length, 1);
  assert.equal(analytics.copyEvents().length, 0);
});

test("current-mode source changes retain wall fields but invalidate the saved occurrence context", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later",
  });

  page.setMode("current");
  page.select(0, "new-york");
  page.render();
  page.setMode("specific");

  assert.deepEqual(page.pair(), ["new-york", "london"]);
  assert.equal(page.input("date").props.value, "2027-11-07");
  assert.equal(page.input("time").props.value, "01:30");
  assert.equal(page.radios().length, 2);
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
  assert.equal(page.location().search.includes("occurrence="), false);
  assert.match(page.text(), /Choose the first or second occurrence above/);
});

test("current-mode Swap retains wall fields but invalidates the saved occurrence context", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later",
  });

  page.setMode("current");
  page.swap();
  page.render();
  page.setMode("specific");

  assert.deepEqual(page.pair(), ["london", "toronto"]);
  assert.equal(page.input("date").props.value, "2027-11-07");
  assert.equal(page.input("time").props.value, "01:30");
  assert.equal(page.location().search.includes("occurrence="), false);
  assert.equal(page.radios().length, 0);
  assert.equal(page.copyButton().props.disabled, false);
});

test("an unchanged source restores its context-bound occurrence, while a fresh Current mount has no hidden draft", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later",
  });
  page.setMode("current");
  page.setMode("specific");
  assert.equal(page.input("date").props.value, "2027-11-07");
  assert.equal(page.input("time").props.value, "01:30");
  assert.equal(page.radios().find((radio) => radio.props.value === "later").props.checked, true);

  const freshPage = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  });
  freshPage.setMode("specific");
  assert.equal(freshPage.input("date").props.value, "");
  assert.equal(freshPage.input("time").props.value, "");
  assert.equal(freshPage.radios().length, 0);
});

test("history around a Current source change never applies the old occurrence to the new source", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later",
  });
  page.setMode("current");
  page.select(0, "new-york");
  page.render();
  page.setMode("specific");

  page.back();
  assert.equal(page.mode(), "Current time");
  assert.deepEqual(page.pair(), ["new-york", "london"]);
  page.back();
  assert.equal(page.mode(), "Specific date & time");
  assert.deepEqual(page.pair(), ["toronto", "london"]);
  assert.equal(page.radios().find((radio) => radio.props.value === "later").props.checked, true);
  page.forward();
  assert.equal(page.mode(), "Current time");
  page.forward();
  assert.deepEqual(page.pair(), ["new-york", "london"]);
  assert.equal(page.radios().length, 2);
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
  assert.equal(page.location().search.includes("occurrence="), false);
});

test("an invalid specific city is explicit, has no fallback comparison link and recovers by selection", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=unknown&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  });

  assert.deepEqual(page.pair(), ["", "london"]);
  assert.match(page.text(), /Choose a valid source city/);
  assert.match(page.text(), /unknown or missing city/);
  assert.doesNotMatch(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.links().some((link) => String(link.props.to).startsWith("/compare/")), false);
  assert.equal(page.copyButton().props.disabled, true);

  page.select(0, "toronto");
  page.render();
  assert.deepEqual(page.pair(), ["toronto", "london"]);
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.links().some((link) => link.props.to === "/compare/toronto/london"), true);
  assert.equal(page.copyButton().props.disabled, false);

  const incompleteInvalid = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=unknown&to=also-unknown&mode=specific",
  });
  assert.match(incompleteInvalid.text(), /in the source city to see the time in the destination city/);
  assert.equal(incompleteInvalid.links().some(
    (link) => String(link.props.to).startsWith("/compare/"),
  ), false);
});

test("nonexistent local time remains entered, is accessible and has no destination conversion", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  });
  page.setMode("specific");
  page.setInput("date", "2027-03-14");
  page.setInput("time", "02:30");

  assert.equal(page.input("time").props.value, "02:30");
  assert.equal(page.input("time").props["aria-invalid"], true);
  assert.equal(page.input("time").props["aria-describedby"], "specific-time-error");
  assert.match(page.text(), /This time doesn't occur in Toronto/);
  assert.match(page.text(), /clocks move forward/);
  assert.doesNotMatch(page.text(), /London is ahead of Toronto at this time/);
  assert.doesNotMatch(page.text(), /Eastern (?:Standard|Daylight) Time · UTC/);
  assert.doesNotMatch(page.text(), /Greenwich Mean Time · UTC/);

  page.setInput("time", "03:30");
  assert.equal(page.input("time").props["aria-invalid"], undefined);
  assert.doesNotMatch(page.text(), /doesn't occur/);
  assert.match(page.text(), /London is ahead of Toronto at this time/);
});

test("ambiguous local time offers exactly two occurrences and resets the choice on relevant changes", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  });
  page.setMode("specific");
  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");

  assert.match(page.text(), /This local time happens twice in Toronto/);
  assert.equal(page.radios().length, 2);
  assert.deepEqual(page.radios().map((radio) => radio.props.value), ["earlier", "later"]);
  assert.match(page.text(), /First occurrence/);
  assert.match(page.text(), /Second occurrence/);
  assert.match(page.text(), /First occurrence — Eastern Daylight Time · UTC−4/);
  assert.match(page.text(), /Second occurrence — Eastern Standard Time · UTC−5/);

  page.chooseOccurrence("earlier");
  assert.equal(page.radios().find((radio) => radio.props.value === "earlier").props.checked, true);
  assert.match(page.text(), /5:30 AM/);
  page.chooseOccurrence("later");
  assert.equal(page.radios().find((radio) => radio.props.value === "later").props.checked, true);
  assert.match(page.text(), /6:30 AM/);

  page.setInput("time", "01:31");
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
  page.chooseOccurrence("earlier");
  page.setInput("date", "2027-11-08");
  assert.equal(page.radios().length, 0);

  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");
  page.chooseOccurrence("later");
  page.select(0, "montreal");
  page.render();
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
});

test("ambiguous occurrence captions follow interpretation when candidates are reversed", async () => {
  const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  }, {
    convertLocalDateTime(input) {
      const result = dateTime.convertLocalDateTime(input);
      return result.status === "ambiguous"
        ? { ...result, candidates: [...result.candidates].reverse() }
        : result;
    },
  });
  page.setMode("specific");
  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");

  assert.deepEqual(page.radios().map((radio) => radio.props.value), ["later", "earlier"]);
  assert.match(page.text(), /Second occurrence — Eastern Standard Time · UTC−5/);
  assert.match(page.text(), /First occurrence — Eastern Daylight Time · UTC−4/);
});

test("ambiguous occurrence is context-bound, uses one engine evaluation and radio changes do not track", async () => {
  const analytics = await readyAnalytics();
  let conversions = 0;
  const disambiguations = [];
  const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london",
  }, {
    convertLocalDateTime(input) {
      conversions += 1;
      disambiguations.push(input.disambiguation);
      return dateTime.convertLocalDateTime(input);
    },
  });
  page.setMode("specific");
  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");
  assert.equal(conversions, 1);
  assert.deepEqual(disambiguations, ["reject"]);

  page.chooseOccurrence("earlier");
  assert.equal(conversions, 1);
  assert.match(page.text(), /5:30 AM/);
  page.chooseOccurrence("later");
  assert.equal(conversions, 1);
  assert.deepEqual(disambiguations, ["reject"]);
  assert.match(page.text(), /6:30 AM/);
  assert.equal(analytics.events().length, 0);

  page.select(0, "new-york");
  page.render();
  assert.equal(conversions, 2);
  assert.equal(page.radios().some((radio) => radio.props.checked), false);

  page.chooseOccurrence("later");
  assert.equal(conversions, 2);
  page.setInput("date", "2027-11-08");
  assert.equal(conversions, 3);
  page.setInput("date", "2027-11-07");
  assert.equal(conversions, 4);
  page.chooseOccurrence("later");
  page.setInput("time", "01:31");
  assert.equal(conversions, 5);
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
});

test("browser forward navigation restores the occurrence encoded by each specific URL", async () => {
  const analytics = await readyAnalytics();
  let conversions = 0;
  const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later",
  }, {
    convertLocalDateTime(input) {
      conversions += 1;
      return dateTime.convertLocalDateTime(input);
    },
  });
  page.visit("?from=new-york&to=london&mode=specific&date=2027-11-07&time=01%3A30");
  page.back();
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(conversions, 3);

  page.forward();
  assert.equal(page.input("date").props.value, "2027-11-07");
  assert.equal(page.input("time").props.value, "01:30");
  assert.match(page.text(), /This local time happens twice in New York/);
  assert.equal(page.radios().some((radio) => radio.props.checked), false);
  assert.match(page.text(), /Choose the first or second occurrence above/);
  assert.doesNotMatch(page.text(), /London is ahead of New York at this time/);
  assert.equal(conversions, 4);
  assert.equal(analytics.events().length, 0);

  const conversionsBeforeChoice = conversions;
  page.chooseOccurrence("earlier");
  assert.match(page.text(), /London is ahead of New York at this time/);
  assert.equal(conversions, conversionsBeforeChoice);
  assert.equal(analytics.events().length, 0);
});

test("specific swap preserves wall time, resets occurrence and keeps URL, analytics and copy semantics", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, dateTime.getTimeDifferenceMinutes, {
    search: "?campaign=spring&from=toronto&to=london",
    hash: "#calculator",
    state: { returnTo: "/cities" },
  });
  page.setMode("specific");
  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");
  page.chooseOccurrence("later");
  const eventsBeforeSwap = analytics.events().length;

  page.swap();
  page.render();
  assert.deepEqual(page.pair(), ["london", "toronto"]);
  assert.equal(page.input("date").props.value, "2027-11-07");
  assert.equal(page.input("time").props.value, "01:30");
  assert.equal(page.mode(), "Specific date & time");
  assert.equal(page.radios().length, 0);
  assert.equal(analytics.events().length, eventsBeforeSwap);
  assert.equal(page.location().hash, "#calculator");
  assert.deepEqual(page.location().state, { returnTo: "/cities" });
  assert.equal(page.location().search.includes("campaign=spring"), true);
  assert.equal(page.location().search.includes("date=2027-11-07"), true);
  assert.equal(page.location().search.includes("time=01%3A30"), true);
  assert.equal(page.location().search.includes("occurrence="), false);
  assert.equal(page.copyLabel(), "Copy comparison link");
  await page.copy();
  assert.deepEqual(page.clipboardWrites, [
    "https://example.test/time-difference?from=london&to=toronto&mode=specific&date=2027-11-07&time=01%3A30",
  ]);
});

test("specific conversion supports fractional offsets and identical source and destination zones", async () => {
  const fractional = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=london&to=kathmandu",
  });
  fractional.setMode("specific");
  fractional.setInput("date", "2027-01-15");
  fractional.setInput("time", "09:00");
  assert.match(fractional.text(), /5h 45m/);
  assert.match(fractional.text(), /2:45 PM/);

  const sameZone = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=montreal",
  });
  sameZone.setMode("specific");
  sameZone.setInput("date", "2027-01-15");
  sameZone.setInput("time", "09:00");
  assert.match(sameZone.text(), /have the same UTC offset at this time/);
  assert.match(sameZone.text(), /0h 0m/);
  assert.match(sameZone.text(), /Same day/);

  const sameCity = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {
    search: "?from=toronto&to=toronto",
  });
  sameCity.setMode("specific");
  sameCity.setInput("date", "2027-01-15");
  sameCity.setInput("time", "09:00");
  assert.match(sameCity.text(), /Toronto and Toronto have the same UTC offset at this time/);
  assert.match(sameCity.text(), /0h 0m/);
  assert.match(sameCity.text(), /Same day/);
});

test("specific result labels multi-day relationships returned by the conversion engine", async () => {
  for (const [dayDifference, label] of [[2, "2 days later"], [-2, "2 days earlier"]]) {
    const page = pageHarness(await readyAnalytics(), dateTime.getTimeDifferenceMinutes, {}, {
      convertLocalDateTime(input) {
        const result = dateTime.convertLocalDateTime(input);
        return result.status === "success" ? { ...result, dayDifference } : result;
      },
    });
    page.setMode("specific");
    page.setInput("date", "2027-01-15");
    page.setInput("time", "09:00");
    assert.match(page.text(), new RegExp(label));
  }
});

test("default load, repeated renders, clock ticks and fresh mounts never count", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics);
  page.render();
  page.render();
  page.tick();
  pageHarness(analytics);
  assert.deepEqual(page.pair(), ["toronto", "vancouver"]);
  assert.equal(analytics.events().length, 0);
  assert.equal(page.links()[0].props.onClick, undefined);
});

test("a valid selection counts once with only canonical slug parameters", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics);
  page.select(0, "london");
  page.select(0, "london"); // Same handler invoked again before a rerender.
  page.render();
  page.tick();
  page.select(0, "london");
  await page.settle();
  assert.equal(analytics.events().length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(analytics.events()[0][2])), {
    from_city_slug: "london", to_city_slug: "vancouver",
  });
  assert.deepEqual(page.pair(), ["london", "vancouver"]);
});

test("different comparisons and intentional returns can count again", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics);
  page.select(0, "london");
  page.select(1, "paris");
  page.select(1, "vancouver");
  await page.settle();
  assert.deepEqual(analytics.events().map((event) => [event[2].from_city_slug, event[2].to_city_slug]), [
    ["london", "vancouver"], ["london", "paris"], ["london", "vancouver"],
  ]);
});

test("swap never counts, including rapid swaps; later selections use the swapped pair", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics);
  page.swap();
  page.swap();
  page.swap();
  page.select(0, "vancouver");
  await page.settle();
  assert.equal(analytics.events().length, 0);
  page.select(1, "london");
  page.render();
  await page.settle();
  assert.deepEqual(page.pair(), ["vancouver", "london"]);
  assert.equal(analytics.events().length, 1);
});

test("invalid, incomplete, unchanged and same-city selections do not count", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics);
  for (const slug of ["", "unknown", undefined, "Toronto", "toronto"]) page.select(0, slug);
  page.render();
  assert.deepEqual(page.pair(), ["toronto", "vancouver"]);
  page.select(1, "toronto");
  page.render();
  await page.settle();
  assert.deepEqual(page.pair(), ["toronto", "toronto"]);
  assert.equal(analytics.events().length, 0);
  page.select(1, "ottawa"); // Different cities with zero time difference are valid.
  await page.settle();
  assert.equal(analytics.events().length, 1);
});

test("failed and non-finite calculations retain the previous result without counting", async () => {
  const analytics = await readyAnalytics();
  for (const fail of [() => NaN, () => { throw new RangeError("invalid timezone"); }]) {
    const page = pageHarness(analytics, (from, to, now) => from === "Europe/London"
      ? fail() : dateTime.getTimeDifferenceMinutes(from, to, now));
    page.select(0, "london");
    page.render();
    await page.settle();
    assert.deepEqual(page.pair(), ["toronto", "vancouver"]);
  }
  assert.equal(analytics.events().length, 0);
});

test("absent or denied consent never loads analytics or replays earlier selections", async () => {
  for (const reject of [false, true]) {
    const analytics = analyticsHarness();
    if (reject) analytics.context.setAnalyticsConsent(false);
    const page = pageHarness(analytics);
    page.select(0, "london");
    await page.settle();
    assert.equal(analytics.scripts.length, 0);
    assert.equal(analytics.events().length, 0);
    analytics.context.setAnalyticsConsent(true);
    const loading = analytics.context.loadAnalytics();
    analytics.finishLoad();
    await loading;
    page.render();
    page.tick();
    page.select(0, "london");
    await page.settle();
    assert.equal(analytics.events().length, 0);
    page.select(0, "paris");
    await page.settle();
    assert.equal(analytics.events().length, 1);
  }
});

test("loading is shared and a pending selection is sent exactly once after load", async () => {
  const analytics = analyticsHarness();
  analytics.context.setAnalyticsConsent(true);
  const page = pageHarness(analytics);
  page.select(0, "london");
  page.select(0, "london");
  assert.equal(analytics.scripts.length, 1);
  assert.equal(analytics.events().length, 0);
  analytics.finishLoad();
  await page.settle();
  assert.equal(analytics.events().length, 1);
});

test("withdrawal cancels pending events even after reacceptance, but repeated grants do not", async () => {
  for (const choice of ["withdraw", "reaccept", "repeat-grant"]) {
    const analytics = analyticsHarness();
    analytics.context.setAnalyticsConsent(true);
    const page = pageHarness(analytics);
    page.select(0, "london");
    if (choice !== "repeat-grant") analytics.context.setAnalyticsConsent(false);
    if (choice !== "withdraw") analytics.context.setAnalyticsConsent(true);
    analytics.finishLoad();
    await page.settle();
    assert.equal(analytics.events().length, choice === "repeat-grant" ? 1 : 0);
  }
});

test("script failure is contained and development never loads or dispatches", async () => {
  for (const production of [true, false]) {
    const analytics = analyticsHarness(production);
    analytics.context.setAnalyticsConsent(true);
    const page = pageHarness(analytics);
    page.select(0, "london");
    if (production) analytics.finishLoad("error");
    else assert.equal(analytics.scripts.length, 0);
    await page.settle();
    page.render();
    assert.deepEqual(page.pair(), ["london", "vancouver"]);
    assert.equal(analytics.events().length, 0);
  }
});

test("custom events leave page-view deduplication and advertising denial intact", async () => {
  const analytics = await readyAnalytics();
  const trackPage = (path) => analytics.context.trackPageView({ path, title: "Test" });
  trackPage("/time-difference");
  const page = pageHarness(analytics);
  page.select(0, "london");
  await page.settle();
  trackPage("/time-difference");
  trackPage("/compare/london/vancouver");
  trackPage("/compare/london/vancouver");
  trackPage("/time-difference");
  assert.equal(analytics.calls().filter((call) => call[1] === "page_view").length, 3);
  assert.equal(analytics.events().length, 1);
  for (const call of analytics.calls().filter((entry) => entry[0] === "consent")) {
    for (const key of ["ad_storage", "ad_user_data", "ad_personalization"]) {
      assert.equal(call[2][key], "denied");
    }
  }
});

test("valid shared URLs initialize both cities, allow same-city pairs, and never count", async () => {
  const analytics = await readyAnalytics();
  for (const [search, pair] of [
    ["?from=toronto&to=london", ["toronto", "london"]],
    ["?to=paris&from=london", ["london", "paris"]],
    ["?from=london&to=london", ["london", "london"]],
    ["?from=%6Condon&to=paris", ["london", "paris"]],
    ["?from=london&to=paris&utm_source=shared&extra=%ZZ", ["london", "paris"]],
  ]) {
    const page = pageHarness(analytics, undefined, { search });
    assert.deepEqual(page.pair(), pair);
    assert.equal(page.links()[0].props.to, `/compare/${pair[0]}/${pair[1]}`);
    page.render();
    page.tick();
    const refreshed = pageHarness(analytics, undefined, page.location());
    assert.deepEqual(refreshed.pair(), pair);
    assert.equal(page.location().search, search);
    assert.equal(page.navigations.length, 0);
    assert.equal(refreshed.navigations.length, 0);
  }
  assert.equal(analytics.events().length, 0);
});

test("partial, empty, duplicated, malformed or invalid parameters default the entire pair without rewriting", async () => {
  const analytics = await readyAnalytics();
  for (const search of [
    "", "?from=london", "?to=paris", "?utm_source=shared",
    "?from=&to=paris", "?from=london&to=", "?from&to=paris",
    "?from=unknown&to=paris", "?from=london&to=unknown", "?from=unknown&to=unknown",
    "?from=london&from=london&to=paris", "?from=london&from=toronto&to=paris",
    "?from=london&to=paris&to=paris", "?from=london&to=paris&to=unknown",
    "?from=london&%66rom=toronto&to=paris",
    "?from=%&to=paris", "?from=london&to=%ZZ", "?from=%E0%A4%A&to=paris",
    "?from=London&to=paris", "?from=london&to=PARIS", "?from=+london&to=paris",
    "?from=london%00&to=paris", "?from=%256Condon&to=paris",
    "?from[]=london&to=paris", "?from=london;to=paris",
  ]) {
    const page = pageHarness(analytics, undefined, { search });
    page.render();
    page.tick();
    assert.deepEqual(page.pair(), ["toronto", "vancouver"], search);
    assert.equal(page.location().search, search);
    assert.equal(page.navigations.length, 0, search);
  }
  assert.equal(analytics.events().length, 0);
});

test("a later selection writes both slugs and preserves other parameters, hash and router state", async () => {
  const analytics = await readyAnalytics();
  const routerState = { returnTo: "/cities" };
  const page = pageHarness(analytics, undefined, {
    search: "?from=london&to=paris&utm_source=shared&tag=one&tag=two&note=hello%20world",
    hash: "#comparison", state: routerState,
  });
  page.select(0, "toronto");
  page.select(0, "toronto");
  page.render();
  await page.settle();
  const params = new URLSearchParams(page.location().search);
  assert.deepEqual(page.pair(), ["toronto", "paris"]);
  assert.deepEqual(params.getAll("from"), ["toronto"]);
  assert.deepEqual(params.getAll("to"), ["paris"]);
  assert.equal(params.get("utm_source"), "shared");
  assert.deepEqual(params.getAll("tag"), ["one", "two"]);
  assert.equal(params.get("note"), "hello world");
  assert.equal(page.location().hash, "#comparison");
  assert.equal(page.location().state, routerState);
  assert.equal(page.location().pathname, "/time-difference");
  assert.equal(page.historyLength(), 1);
  assert.equal(page.navigations.length, 1);
  assert.equal(page.navigations[0].options.replace, true);
  assert.equal(analytics.events().length, 1);
  assert.equal(analytics.events()[0][2].to_city_slug, "paris");
});

test("an action after a partial or duplicated URL starts from the full fallback pair", async () => {
  const analytics = await readyAnalytics();
  for (const search of ["?from=london&utm_source=shared", "?from=london&from=paris&to=paris&utm_source=shared"]) {
    const page = pageHarness(analytics, undefined, { search });
    page.select(0, "toronto"); // Unchanged fallback selection must not normalize the URL.
    assert.equal(page.navigations.length, 0);
    page.select(1, "london");
    page.render();
    await page.settle();
    assert.deepEqual(page.pair(), ["toronto", "london"]);
    const params = new URLSearchParams(page.location().search);
    assert.deepEqual(params.getAll("from"), ["toronto"]);
    assert.deepEqual(params.getAll("to"), ["london"]);
    assert.equal(params.get("utm_source"), "shared");
  }
  assert.equal(analytics.events().length, 2);
});

test("swap serializes the reversed shared pair and preserves extras without counting", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, {
    search: "?from=london&to=paris&utm_source=shared", hash: "#comparison", state: { saved: true },
  });
  page.swap();
  page.render();
  assert.deepEqual(page.pair(), ["paris", "london"]);
  assert.equal(page.location().search, "?from=paris&to=london&utm_source=shared");
  assert.equal(page.location().hash, "#comparison");
  assert.deepEqual(page.location().state, { saved: true });
  page.select(0, "paris");
  assert.equal(page.navigations.length, 1);
  await page.settle();
  assert.equal(analytics.events().length, 0);
  page.select(1, "toronto");
  page.render();
  await page.settle();
  assert.deepEqual(page.pair(), ["paris", "toronto"]);
  assert.equal(analytics.events().length, 1);
  assert.equal(page.historyLength(), 1);
});

test("rapid changes before router commit retain the latest opposite city and replace one entry", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, { search: "?from=london&to=paris" });
  page.select(0, "toronto");
  page.select(1, "vancouver");
  page.select(1, "vancouver");
  page.render();
  page.tick();
  await page.settle();
  assert.deepEqual(page.pair(), ["toronto", "vancouver"]);
  assert.equal(page.location().search, "?from=toronto&to=vancouver");
  assert.equal(page.navigations.length, 2);
  assert.equal(page.historyLength(), 1);
  assert.deepEqual(analytics.events().map((event) => [event[2].from_city_slug, event[2].to_city_slug]), [
    ["toronto", "paris"], ["toronto", "vancouver"],
  ]);
});

test("back and forward restore URL pairs without events or stale opposite cities", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, { search: "?from=london&to=paris" });
  page.select(0, "toronto");
  page.render();
  await page.settle();
  page.visit("?from=tokyo&to=sydney");
  page.back();
  assert.deepEqual(page.pair(), ["toronto", "paris"]);
  page.forward();
  assert.deepEqual(page.pair(), ["tokyo", "sydney"]);
  assert.equal(analytics.events().length, 1);
  page.select(0, "london");
  page.render();
  await page.settle();
  assert.deepEqual(page.pair(), ["london", "sydney"]);
  assert.equal(analytics.events().length, 2);
  assert.equal(analytics.events()[1][2].to_city_slug, "sydney");
  page.back();
  page.select(1, "london");
  page.render();
  await page.settle();
  assert.deepEqual(page.pair(), ["toronto", "london"]);
  assert.equal(analytics.events().length, 3);
  assert.equal(page.historyLength(), 2);
});

test("revisiting the same history key cannot reuse a pair pending from an earlier render", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, { search: "?from=london&to=paris", key: "revisited" });
  page.select(0, "toronto");
  page.render();
  await page.settle();
  page.visit("?from=tokyo&to=sydney");
  page.visit("?from=london&to=paris", { key: "revisited" });
  page.select(1, "vancouver");
  page.render();
  await page.settle();
  assert.deepEqual(page.pair(), ["london", "vancouver"]);
  assert.equal(analytics.events().length, 2);
  assert.equal(analytics.events()[1][2].from_city_slug, "london");
});

test("navigation to a partial URL discards the old pair, including for a subsequent swap", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, { search: "?from=london&to=paris" });
  page.select(0, "tokyo");
  page.render();
  await page.settle();
  page.visit("?to=london&campaign=test");
  assert.deepEqual(page.pair(), ["toronto", "vancouver"]);
  page.swap();
  page.render();
  assert.deepEqual(page.pair(), ["vancouver", "toronto"]);
  assert.equal(page.location().search, "?to=toronto&campaign=test&from=vancouver");
  assert.equal(analytics.events().length, 1);
});

test("URL hydration and pre-consent URL updates never replay after acceptance", async () => {
  const analytics = analyticsHarness();
  const page = pageHarness(analytics, undefined, { search: "?from=london&to=paris" });
  page.select(0, "toronto");
  page.render();
  await page.settle();
  assert.equal(analytics.scripts.length, 0);
  analytics.context.setAnalyticsConsent(true);
  const loading = analytics.context.loadAnalytics();
  analytics.finishLoad();
  await loading;
  page.tick();
  page.visit("?from=tokyo&to=sydney");
  page.back();
  page.select(0, "toronto");
  await page.settle();
  assert.equal(analytics.events().length, 0);
  page.select(1, "london");
  page.render();
  await page.settle();
  assert.equal(analytics.events().length, 1);
});

test("query changes leave the calculator structured-data URL unchanged", () => {
  const page = pageHarness(analyticsHarness(), undefined, { search: "?from=london&to=paris" });
  assert.equal(page.structuredData().url, "https://example.test/time-difference");
  page.swap();
  page.render();
  assert.equal(page.structuredData().url, "https://example.test/time-difference");
});

test("copy uses the production utility and tracks exactly the canonical slugs without navigation", async () => {
  for (const [search, expected] of [
    ["?from=toronto&to=london&utm_source=test&tag=one&tag=two", "from=toronto&to=london"],
    ["?to=paris&from=%6Condon", "from=london&to=paris"],
    ["", "from=toronto&to=vancouver"],
    ["?from=london", "from=toronto&to=vancouver"],
    ["?from=unknown&to=paris", "from=toronto&to=vancouver"],
    ["?from=london&from=toronto&to=paris", "from=toronto&to=vancouver"],
    ["?from=%ZZ&to=paris", "from=toronto&to=vancouver"],
    ["?from=london&to=london", "from=london&to=london"],
  ]) {
    const analytics = await readyAnalytics();
    const page = pageHarness(analytics, undefined, {
      search, hash: "#calculator", state: { source: "private-router-state" },
    }, { getSiteUrl: siteContext.getSiteUrl });
    const location = page.location();
    const fullComparisonLink = page.links()[0].props.to;
    assert.equal(page.copyLabel(), "Copy comparison link");
    assert.equal(page.status().children.join(""), "");
    await page.copy();
    await page.settle();
    page.render();
    assert.deepEqual(page.clipboardWrites, [`https://www.youhora.com/time-difference?${expected}`]);
    const expectedParams = new URLSearchParams(expected);
    assert.deepEqual(JSON.parse(JSON.stringify(analytics.copyEvents())), [[
      "event", "comparison_link_copied", {
        from_city_slug: expectedParams.get("from"),
        to_city_slug: expectedParams.get("to"),
      },
    ]]);
    assert.equal(analytics.events().length, 0);
    assert.equal(page.location(), location);
    assert.equal(page.historyLength(), 1);
    assert.equal(page.navigations.length, 0);
    assert.equal(page.links()[0].props.to, fullComparisonLink);
    assert.equal(page.copyButton().props.type, "button");
    assert.equal(page.copyButton().props.disabled, undefined);
    assert.equal(page.copyButton().props.key, undefined);
    assert.equal(page.status().props["aria-atomic"], "true");
  }
});

test("specific copy is canonical, strips extras and preserves the analytics contract", async () => {
  for (const [search, expected] of [
    [
      "?campaign=test&from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&tag=one&tag=two",
      "https://www.youhora.com/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
    ],
    [
      "?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later&utm_source=shared",
      "https://www.youhora.com/time-difference?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later",
    ],
  ]) {
    const analytics = await readyAnalytics();
    const page = pageHarness(analytics, undefined, {
      search, hash: "#private", state: { private: true },
    }, { getSiteUrl: siteContext.getSiteUrl });
    const location = page.location();
    await page.copy();
    await page.settle();
    page.render();
    assert.deepEqual(page.clipboardWrites, [expected]);
    assert.deepEqual(JSON.parse(JSON.stringify(analytics.copyEvents())), [[
      "event", "comparison_link_copied", {
        from_city_slug: "toronto",
        to_city_slug: "london",
      },
    ]]);
    assert.equal(analytics.events().length, 0);
    assert.equal(page.location(), location);
    assert.equal(page.historyLength(), 1);
    assert.equal(page.navigations.length, 0);
  }
});

test("specific date, time and occurrence changes invalidate stale copy feedback by full target", async () => {
  const page = pageHarness(analyticsHarness(), undefined, {
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
  });
  await page.copy();
  page.render();
  assert.equal(page.copyLabel(), "Link copied");
  assert.equal(page.timerCount(), 1);

  page.setInput("time", "10:00");
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(page.timerCount(), 0);
  await page.copy();
  page.render();
  assert.equal(page.copyLabel(), "Link copied");

  page.setInput("date", "2027-11-07");
  page.setInput("time", "01:30");
  assert.equal(page.copyButton().props.disabled, true);
  assert.equal(page.copyLabel(), "Copy comparison link");
  page.chooseOccurrence("earlier");
  assert.equal(page.copyButton().props.disabled, false);
  await page.copy();
  assert.deepEqual(page.clipboardWrites, [
    "https://example.test/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00",
    "https://example.test/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=10%3A00",
    "https://example.test/time-difference?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=earlier",
  ]);
});

test("copy tracks dropdown, swap and history results without changing other analytics calls", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, { search: "?from=toronto&to=london" }, {
    getSiteUrl: siteContext.getSiteUrl,
  });
  page.select(1, "paris");
  page.render();
  await page.settle();
  assert.equal(analytics.events().length, 1);
  const beforeCopy = analytics.calls();
  await page.copy();
  page.swap();
  page.render();
  await page.copy();
  page.visit("?from=tokyo&to=sydney");
  await page.copy();
  page.back();
  await page.copy();
  page.forward();
  await page.copy();
  await page.settle();
  assert.deepEqual(page.clipboardWrites, [
    "https://www.youhora.com/time-difference?from=toronto&to=paris",
    "https://www.youhora.com/time-difference?from=paris&to=toronto",
    "https://www.youhora.com/time-difference?from=tokyo&to=sydney",
    "https://www.youhora.com/time-difference?from=paris&to=toronto",
    "https://www.youhora.com/time-difference?from=tokyo&to=sydney",
  ]);
  assert.deepEqual(analytics.copyEvents().map((event) => [event[2].from_city_slug, event[2].to_city_slug]), [
    ["toronto", "paris"], ["paris", "toronto"], ["tokyo", "sydney"],
    ["paris", "toronto"], ["tokyo", "sydney"],
  ]);
  assert.deepEqual(analytics.calls().filter((call) => call[1] !== "comparison_link_copied"), beforeCopy);
  assert.equal(page.navigations.length, 2); // Dropdown and Swap only.
});

test("copy success announces and resets after two seconds, with one timer across repeat clicks and ticks", async () => {
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics);
  page.replayEffects(); // Development Strict Mode cleanup/setup must leave copying usable.
  await page.copy();
  await page.settle();
  page.render();
  assert.equal(page.copyLabel(), "Link copied");
  assert.equal(analytics.copyEvents().length, 1);
  assert.equal(page.status().children.join(""), "Link copied");
  assert.equal(page.timerCount(), 1);
  page.advance(1500);
  page.tick();
  assert.equal(page.copyLabel(), "Link copied");
  await page.copy();
  await page.settle();
  page.render();
  assert.equal(analytics.copyEvents().length, 2);
  assert.equal(page.timerCount(), 1);
  page.advance(500); // The original reset must have been cancelled.
  assert.equal(page.copyLabel(), "Link copied");
  page.advance(1499);
  assert.equal(page.copyLabel(), "Link copied");
  page.advance(1);
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(page.status().children.join(""), "");
  assert.equal(page.timerCount(), 0);
  await page.settle();
  assert.equal(analytics.copyEvents().length, 2);
});

test("unavailable clipboard, synchronous exceptions and rejections briefly announce failure and allow retry", async () => {
  for (const navigator of [
    {},
    { clipboard: {} },
    { clipboard: { writeText: () => { throw new Error("clipboard blocked"); } } },
    { clipboard: { writeText: () => Promise.reject(new Error("permission denied")) } },
    { get clipboard() { throw new Error("clipboard unavailable"); } },
  ]) {
    const analytics = await readyAnalytics();
    const page = pageHarness(analytics, undefined, {}, { navigator });
    await page.copy();
    await page.settle();
    page.render();
    assert.equal(analytics.copyEvents().length, 0);
    assert.equal(page.copyLabel(), "Copy failed");
    assert.equal(page.status().children.join(""), "Copy failed");
    page.advance(1999);
    assert.equal(page.copyLabel(), "Copy failed");
    page.advance(1);
    assert.equal(page.copyLabel(), "Copy comparison link");
    assert.equal(page.status().children.join(""), "");
    await page.settle();
    assert.equal(analytics.copyEvents().length, 0);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
    await page.copy();
    await page.settle();
    page.render();
    assert.equal(page.copyLabel(), "Link copied");
    assert.equal(analytics.copyEvents().length, 1);
  }
});

test("rapid clicks and re-renders track once only after clipboard success, never on the two-second reset", async () => {
  let finish;
  let writes = 0;
  const clipboardPromise = new Promise((resolve) => { finish = resolve; });
  const analytics = await readyAnalytics();
  const page = pageHarness(analytics, undefined, {}, {
    navigator: { clipboard: { writeText: () => { writes++; return clipboardPromise; } } },
  });
  page.replayEffects(); // Exercise the Strict Mode cleanup/setup sequence.
  page.render();
  await page.settle();
  assert.equal(analytics.copyEvents().length, 0);
  const first = page.copy();
  await Promise.all([page.copy(), page.copy(), page.copy()]);
  page.render();
  page.tick();
  await page.settle();
  assert.equal(analytics.copyEvents().length, 0);
  assert.equal(writes, 1);
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(page.timerCount(), 0);
  finish();
  await first;
  await page.settle();
  page.render();
  assert.equal(page.copyLabel(), "Link copied");
  assert.equal(page.timerCount(), 1);
  assert.equal(analytics.copyEvents().length, 1);
  page.render();
  page.render();
  page.tick();
  await page.settle();
  assert.equal(analytics.copyEvents().length, 1);
  page.advance(1999);
  assert.equal(page.copyLabel(), "Link copied");
  page.advance(1);
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(page.timerCount(), 0);
  page.replayEffects();
  page.render();
  await page.settle();
  assert.equal(analytics.copyEvents().length, 1);
});

test("late clipboard results leave feedback untouched after pair changes and track only the successfully copied pair", async () => {
  for (const outcome of ["resolve", "reject"]) {
    for (const returnToOriginal of [false, true]) {
      let finish;
      let writes = 0;
      const clipboardPromise = new Promise((resolve, reject) => {
        finish = outcome === "resolve" ? resolve : () => reject(new Error("late failure"));
      });
      const analytics = await readyAnalytics();
      const page = pageHarness(analytics, undefined, {}, {
        navigator: { clipboard: { writeText: () => { writes++; return clipboardPromise; } } },
      });
      const pendingCopy = page.copy();
      page.select(1, "london");
      page.render();
      if (returnToOriginal) {
        page.select(1, "vancouver");
        page.render();
      }
      await page.copy(); // A comparison change must not unlock an outstanding write.
      assert.equal(writes, 1);
      finish();
      await pendingCopy;
      await page.settle();
      page.render();
      assert.deepEqual(JSON.parse(JSON.stringify(analytics.copyEvents())), outcome === "resolve" ? [[
        "event", "comparison_link_copied", { from_city_slug: "toronto", to_city_slug: "vancouver" },
      ]] : []);
      assert.equal(page.copyLabel(), "Copy comparison link");
      assert.equal(page.status().children.join(""), "");
      assert.equal(page.timerCount(), 0);
      page.navigator.clipboard.writeText = async () => {};
      await page.copy();
      page.render();
      assert.equal(page.copyLabel(), "Link copied");
    }
  }
});

test("comparison changes clear feedback and reset timers without resurrecting an old message", async () => {
  const page = pageHarness(analyticsHarness());
  await page.copy();
  page.render();
  page.advance(1000);
  page.swap();
  page.render();
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(page.status().children.join(""), "");
  assert.equal(page.timerCount(), 0);
  page.swap();
  page.render();
  assert.equal(page.copyLabel(), "Copy comparison link");
  await page.copy();
  page.render();
  page.advance(1000);
  assert.equal(page.copyLabel(), "Link copied");
  page.advance(1000);
  assert.equal(page.copyLabel(), "Copy comparison link");
});

test("unmount clears the reset timer and prevents pending success or failure from updating state", async () => {
  const page = pageHarness(analyticsHarness());
  await page.copy();
  assert.equal(page.timerCount(), 1);
  page.unmount();
  assert.equal(page.timerCount(), 0);
  for (const outcome of ["resolve", "reject"]) {
    let finish;
    const clipboardPromise = new Promise((resolve, reject) => {
      finish = outcome === "resolve" ? resolve : () => reject(new Error("late failure"));
    });
    const pendingPage = pageHarness(analyticsHarness(), undefined, {}, {
      navigator: { clipboard: { writeText: () => clipboardPromise } },
    });
    const operation = pendingPage.copy();
    pendingPage.unmount();
    finish();
    await operation;
    assert.equal(pendingPage.timerCount(), 0);
  }
});

test("copy tracks only with granted consent and leaves other analytics and consent calls untouched", async () => {
  for (const consent of ["absent", "denied", "granted"]) {
    const analytics = consent === "granted" ? await readyAnalytics() : analyticsHarness();
    if (consent === "denied") analytics.context.setAnalyticsConsent(false);
    analytics.context.trackPageView({ path: "/time-difference", title: "Calculator" });
    const page = pageHarness(analytics);
    const before = analytics.calls();
    const scripts = analytics.scripts.length;
    const disabled = analytics.window["ga-disable-G-TEST"];
    await page.copy();
    await page.settle();
    page.advance(2000);
    page.navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    await page.copy();
    page.advance(2000);
    await page.settle();
    assert.equal(analytics.copyEvents().length, consent === "granted" ? 1 : 0);
    assert.deepEqual(analytics.calls().filter((call) => call[1] !== "comparison_link_copied"), before);
    assert.equal(analytics.scripts.length, scripts);
    assert.equal(analytics.window["ga-disable-G-TEST"], disabled);
    assert.equal(page.navigations.length, 0);
    assert.equal(page.historyLength(), 1);
    if (consent !== "granted") {
      assert.equal(scripts, 0);
      analytics.context.setAnalyticsConsent(true);
      const loading = analytics.context.loadAnalytics();
      analytics.finishLoad();
      await loading;
      page.render();
      page.tick();
      page.replayEffects();
      await page.settle();
      assert.equal(analytics.copyEvents().length, 0); // Acceptance must not replay earlier copies.
    }
  }
});

test("copy analytics shares the pending loader and sends once without delaying success feedback", async () => {
  const analytics = analyticsHarness();
  analytics.context.setAnalyticsConsent(true);
  const loading = analytics.context.loadAnalytics();
  const page = pageHarness(analytics);
  await page.copy();
  page.render();
  assert.equal(page.copyLabel(), "Link copied");
  assert.equal(analytics.scripts.length, 1);
  assert.equal(analytics.copyEvents().length, 0);
  page.advance(2000);
  page.tick();
  assert.equal(page.copyLabel(), "Copy comparison link");
  assert.equal(analytics.copyEvents().length, 0);
  analytics.finishLoad();
  await loading;
  await page.settle();
  assert.equal(analytics.copyEvents().length, 1);
  page.render();
  await page.settle();
  assert.equal(analytics.copyEvents().length, 1);
});

test("withdrawal cancels pending copy events even after reacceptance, but repeated grants do not", async () => {
  for (const choice of ["withdraw", "reaccept", "repeat-grant"]) {
    const analytics = analyticsHarness();
    analytics.context.setAnalyticsConsent(true);
    const page = pageHarness(analytics);
    await page.copy();
    assert.equal(analytics.copyEvents().length, 0);
    if (choice !== "repeat-grant") analytics.context.setAnalyticsConsent(false);
    if (choice !== "withdraw") analytics.context.setAnalyticsConsent(true);
    analytics.finishLoad();
    await page.settle();
    page.render();
    assert.equal(page.copyLabel(), "Link copied");
    assert.equal(analytics.copyEvents().length, choice === "repeat-grant" ? 1 : 0);
  }
});

test("consent withdrawn during a pending clipboard write prevents copy tracking and loading", async () => {
  let finish;
  const clipboardPromise = new Promise((resolve) => { finish = resolve; });
  const analytics = analyticsHarness();
  analytics.context.setAnalyticsConsent(true);
  const page = pageHarness(analytics, undefined, {}, {
    navigator: { clipboard: { writeText: () => clipboardPromise } },
  });
  const operation = page.copy();
  assert.equal(analytics.scripts.length, 0);
  analytics.context.setAnalyticsConsent(false);
  finish();
  await operation;
  await page.settle();
  page.render();
  assert.equal(page.copyLabel(), "Link copied");
  assert.equal(analytics.scripts.length, 0);
  assert.equal(analytics.copyEvents().length, 0);
});

test("analytics load or dispatch failures and development preserve successful copy feedback without events", async () => {
  for (const mode of ["load-failure", "dispatch-failure", "development"]) {
    const analytics = mode === "dispatch-failure" ? await readyAnalytics() : analyticsHarness(mode !== "development");
    analytics.context.setAnalyticsConsent(true);
    if (mode === "dispatch-failure") {
      analytics.window.gtag = () => { throw new Error("analytics unavailable"); };
    }
    const page = pageHarness(analytics);
    await page.copy();
    if (mode === "load-failure") analytics.finishLoad("error");
    await page.settle();
    page.render();
    assert.equal(page.clipboardWrites.length, 1);
    assert.equal(page.copyLabel(), "Link copied");
    assert.equal(analytics.copyEvents().length, 0);
    if (mode === "development") assert.equal(analytics.scripts.length, 0);
    page.advance(2000);
    assert.equal(page.copyLabel(), "Copy comparison link");
  }
});

// Reuse the existing React test host pattern without adding a DOM dependency.
function memoryDom() {
  const descendants = (node) => node.childNodes.flatMap((child) => [child, ...descendants(child)]);
  class HostNode {
    constructor(nodeType, nodeName, ownerDocument) {
      Object.assign(this, { nodeType, nodeName, ownerDocument, parentNode: null, childNodes: [],
        tagName: nodeType === 1 ? nodeName : undefined, namespaceURI: "http://www.w3.org/1999/xhtml",
        attributes: new Map(), style: { setProperty() {}, removeProperty() {} }, value: "", checked: false });
      this.text = "";
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
    get options() { return descendants(this).filter((node) => node.nodeName === "OPTION"); }
    get textContent() { return this.nodeType === 3 ? this.nodeValue : this.text + this.childNodes.map((node) => node.textContent).join(""); }
    set textContent(value) {
      this.text = String(value);
      this.childNodes.forEach((node) => { node.parentNode = null; }); this.childNodes = [];
      if (this.nodeType === 3) this.nodeValue = this.text;
    }
    appendChild(node) {
      node.parentNode?.removeChild(node); node.parentNode = this; this.childNodes.push(node); return node;
    }
    insertBefore(node, before) {
      node.parentNode?.removeChild(node); node.parentNode = this;
      const index = this.childNodes.indexOf(before);
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node); return node;
    }
    removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; return node; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener() {}
    removeEventListener() {}
    getRootNode() { let node = this; while (node.parentNode) node = node.parentNode; return node; }
    querySelectorAll() { return []; }
    focus() { this.ownerDocument.activeElement = this; }
  }
  const document = new HostNode(9, "#document", null);
  document.createElement = (name) => new HostNode(1, name.toUpperCase(), document);
  document.createElementNS = (namespace, name) => Object.assign(document.createElement(name), { namespaceURI: namespace });
  document.createTextNode = (text) => Object.assign(new HostNode(3, "#text", document), { nodeValue: String(text) });
  document.documentElement = document.createElement("html"); document.appendChild(document.documentElement);
  document.body = document.createElement("body"); document.documentElement.appendChild(document.body);
  document.activeElement = document.body;
  const intervals = new Map(); let nextInterval = 0;
  const timers = new Map(); let nextTimer = 0;
  const window = { document, HTMLIFrameElement: class {},
    setTimeout(callback) { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(callback) { intervals.set(++nextInterval, callback); return nextInterval; },
    clearInterval(id) { intervals.delete(id); } };
  document.defaultView = window;
  return { document, window, intervals, timers };
}


// Production React, boundary lifecycle, StrictMode, effects and MemoryRouter;
// the host supplies DOM operations, with callbacks invoked inside act().
async function calculatorReactHarness(t, initial = "/time-difference?from=toronto&to=london", options = {}) {
  const dom = memoryDom();
  const globalKeys = ["document", "window", "IS_REACT_ACT_ENVIRONMENT"];
  const originals = globalKeys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, { document: dom.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    globalKeys.forEach((key, index) => {
      if (originals[index]) Object.defineProperty(globalThis, key, originals[index]);
      else delete globalThis[key];
    });
  });
  const { createRoot } = await import("react-dom/client");
  const router = await import("react-router-dom");
  const inputs = new Map(), buttons = new Map();
  const writes = [], downloads = [], events = [], caught = [];
  const now = new Date("2026-09-07T12:00:00Z");
  const createElement = (type, props, ...children) => {
    if (props?.id) inputs.set(props.id, props);
    if (type === "button") {
      const label = children.flat(Infinity).filter((child) => typeof child === "string").join("");
      buttons.set(label, props);
      if (props?.className) buttons.set(props.className, props);
    }
    return React.createElement(type, props, ...children);
  };
  const context = vm.createContext({
    React, ...React, ...router, ...dateTime, ...calendarEvent, ...ics, ...timeComparisonUrl,
    createElement, cities, RangeError, Date, URLSearchParams,
    window: dom.window,
    navigator: { clipboard: { writeText: async (url) => { writes.push(url); } } },
    siteConfig: { publicSiteName: "Test" }, getSiteUrl: (path) => `https://example.test${path}`,
    StructuredData: () => null, useNow: () => now,
    getCurrentEpochMilliseconds: () => now.getTime(),
    downloadIcsFile: (payload) => downloads.push(payload),
    trackTimeComparisonCompleted: (params) => events.push(params),
    trackComparisonLinkCopied: () => {},
    ...options,
  });
  vm.runInContext(withoutImports(pageCode).replace("export default function", "function"), context);
  const Page = vm.runInContext("TimeDifferencePage", context);
  let location, navigate;
  function Probe() {
    const value = router.useLocation();
    const action = router.useNavigate();
    React.useLayoutEffect(() => { location = value; navigate = action; }, [value, action]);
    return null;
  }
  const host = dom.document.createElement("div"); dom.document.body.appendChild(host);
  root = createRoot(host, { onCaughtError: (error) => caught.push(error) });
  const app = () => React.createElement(React.StrictMode, null,
    React.createElement(router.MemoryRouter, { initialEntries: [initial] },
      React.createElement("p", null, "Application shell"), React.createElement(Probe), React.createElement(Page)));
  await React.act(async () => root.render(app()));
  const nodes = (node = host) => [node, ...node.childNodes.flatMap((child) => nodes(child))];
  return {
    writes, downloads, events, caught,
    text: () => host.textContent,
    focusedText: () => dom.document.activeElement.textContent,
    focusedId: () => dom.document.activeElement.getAttribute("id"),
    location: () => location,
    input: (id) => inputs.get(id),
    button: (label) => buttons.get(label),
    element: (id) => nodes().find((node) => node.getAttribute?.("id") === id),
    visibleButtons: () => nodes().filter((node) => node.nodeName === "BUTTON").map((node) => node.textContent),
    async change(id, value) { await React.act(async () => inputs.get(id).onChange({ target: { value } })); },
    async click(label) { await React.act(async () => { await buttons.get(label).onClick(); }); },
    async submit(id) { await React.act(async () => inputs.get(id).onSubmit({ preventDefault() {} })); },
    async invoke(handler) { await React.act(async () => { await handler(); }); },
    async go(destination, navigationOptions) { await React.act(async () => { await navigate(destination, navigationOptions); }); },
    async render() { await React.act(async () => root.render(app())); },
  };
}

const copyControl = "time-difference-copy-button";
const calendarControl = "time-difference-calendar-button";

test("real React ordinary field clearing keeps inputs usable, blocks stale actions and recovers", async (t) => {
  const page = await calculatorReactHarness(t);
  await page.click("Specific date & time");
  await page.change("specific-date", "2027-01-15");
  await page.change("specific-time", "09:00");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  const retainedCopy = page.button(copyControl).onClick;
  const retainedCalendar = page.button(calendarControl).onClick;
  for (const [id, repaired] of [["specific-date", "2027-01-15"], ["specific-time", "10:00"]]) {
    await page.change(id, "");
    assert.equal(page.input(id).value, "");
    assert.ok(page.element(id), "the editable input remains mounted");
    assert.match(page.text(), /incomplete/);
    assert.equal(page.input(id)["aria-describedby"], "specific-time-error");
    assert.equal(page.element("specific-time-error").getAttribute("role"), "alert");
    assert.equal(page.button(copyControl).disabled, true);
    assert.equal(page.button(calendarControl).disabled, true);
    await page.click(copyControl); await page.click(calendarControl);
    await page.invoke(retainedCopy); await page.invoke(retainedCalendar);
    assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
    await page.change(id, repaired);
    assert.doesNotMatch(page.text(), /incomplete/);
    assert.match(page.text(), /London is ahead of Toronto at this time/);
    assert.equal(page.button(copyControl).disabled, false);
    assert.equal(page.button(calendarControl).disabled, false);
  }
  await page.click(copyControl); await page.click(calendarControl);
  assert.match(page.writes[0], /date=2027-01-15&time=10%3A00/);
  assert.match(page.downloads[0].ics, /DTSTART:20270115T150000Z/);
  assert.equal(page.events.length, 0); assert.equal(page.caught.length, 0);
});

test("real React invalid calendar and clock input has associated feedback and valid repair restores results", async (t) => {
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00");
  for (const [id, invalid, valid, message] of [
    ["specific-date", "2027-02-30", "2028-02-29", /valid calendar date/],
    ["specific-time", "25:00", "09:30", /valid local time/],
  ]) {
    await page.change(id, invalid);
    assert.equal(page.input(id)["aria-invalid"], true);
    assert.equal(page.input(id)["aria-describedby"], "specific-time-error");
    assert.equal(page.element("specific-time-error").getAttribute("role"), "alert");
    assert.match(page.text(), message);
    assert.equal(page.button(copyControl).disabled, true);
    assert.equal(page.button(calendarControl).disabled, true);
    await page.click(copyControl); await page.click(calendarControl);
    assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
    await page.change(id, valid);
    assert.equal(page.input(id)["aria-invalid"], undefined);
    assert.equal(page.button(copyControl).disabled, false);
    assert.match(page.text(), /London is ahead of Toronto at this time/);
  }
  assert.equal(page.caught.length, 0);
});

test("ordinary historical and future dates remain convertible without input range restrictions", () => {
  const page = pageHarness(analyticsHarness());
  page.setMode("specific");
  for (const date of ["1900-01-15", "2100-01-15"]) {
    page.setInput("date", date); page.setInput("time", "09:00");
    assert.equal(page.input("date").props.min, undefined);
    assert.equal(page.input("date").props.max, undefined);
    assert.equal(page.copyButton().props.disabled, false);
    assert.match(page.text(), /at this time/);
    assert.ok(page.text().includes(date.slice(0, 4)));
  }
});

test("real React simulated unsupported conversion retains editing and recovers on correction", async (t) => {
  let unavailable = false;
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00", {
    convertLocalDateTime(input) {
      if (unavailable) throw new RangeError("simulated engine availability failure");
      return dateTime.convertLocalDateTime(input);
    },
  });
  const oldCopy = page.button(copyControl).onClick;
  const oldExport = page.button(calendarControl).onClick;
  unavailable = true;
  await page.change("specific-time", "10:00");
  assert.ok(page.element("specific-date")); assert.ok(page.element("specific-time"));
  assert.match(page.text(), /conversion is unavailable.*different date, time, or city/);
  assert.equal(page.element("specific-time-error").getAttribute("role"), "alert");
  assert.equal(page.button(copyControl).disabled, true);
  assert.equal(page.button(calendarControl).disabled, true);
  await page.click(copyControl); await page.click(calendarControl);
  await page.invoke(oldCopy); await page.invoke(oldExport);
  assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
  unavailable = false;
  await page.change("specific-time", "10:30");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.button(copyControl).disabled, false);
  await page.click(copyControl); await page.click(calendarControl);
  assert.equal(page.writes.length, 1); assert.equal(page.downloads.length, 1);
  assert.equal(page.caught.length, 0);
});

test("real React unexpected rendering errors are contained, clear stale actions and allow retry", async (t) => {
  let fail = false;
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00", {
    formatTimeInZone(...args) {
      if (fail) throw new Error("simulated presentation error");
      return dateTime.formatTimeInZone(...args);
    },
  });
  await page.click(copyControl);
  const writesBefore = page.writes.length;
  const retainedCopy = page.button(copyControl).onClick;
  const retainedCalendar = page.button(calendarControl).onClick;
  fail = true;
  await page.render();
  assert.match(page.text(), /Application shell.*Calculator temporarily unavailable/);
  assert.equal(page.visibleButtons().includes("Copy comparison link"), false);
  assert.equal(page.visibleButtons().includes("Download calendar event (.ics)"), false);
  assert.ok(page.caught.length > 0);
  assert.equal(page.focusedText(), "Try calculator again");
  await page.invoke(retainedCopy); await page.invoke(retainedCalendar);
  assert.equal(page.writes.length, writesBefore); assert.equal(page.downloads.length, 0);
  await page.click("Try calculator again");
  assert.match(page.text(), /Calculator temporarily unavailable/);
  fail = false;
  const locationBefore = page.location();
  await page.click("Try calculator again");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.location(), locationBefore);
  await page.click(copyControl); await page.click(calendarControl);
  assert.equal(page.writes.length, writesBefore + 1); assert.equal(page.downloads.length, 1);
});

test("real React unsupported rendering can recover to current time with URL extras and history preserved", async (t) => {
  let unavailable = true;
  const page = await calculatorReactHarness(t,
    "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&utm_source=test#calculator", {
      getTimeZoneDisplay(zone, instant) {
        if (unavailable && instant.getUTCFullYear() === 2027) throw new RangeError("simulated display unavailable");
        return dateTime.getTimeZoneDisplay(zone, instant);
      },
    });
  assert.match(page.text(), /Calculator temporarily unavailable/);
  await page.click("Use current time");
  assert.match(page.text(), /London is ahead of Toronto/);
  assert.equal(page.location().search, "?from=toronto&to=london&utm_source=test");
  assert.equal(page.location().hash, "#calculator");
  assert.equal(page.button(copyControl).disabled, undefined);
  unavailable = false;
  await page.go("/time-difference?from=toronto&to=london&mode=specific&date=2027-02-15&time=10%3A00");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  await page.go(-1);
  assert.equal(page.element("specific-date"), undefined);
  assert.equal(page.location().search, "?from=toronto&to=london&utm_source=test");
  await page.go(1);
  assert.equal(page.element("specific-date").value, "2027-02-15");
});

test("real React history navigation leaves a failed visit and restores an ordinary comparison", async (t) => {
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london", {
    convertLocalDateTime(input) {
      throw new Error("simulated unexpected conversion error");
    },
  });
  await page.go("/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00");
  assert.match(page.text(), /Calculator temporarily unavailable/);
  await page.go(-1);
  assert.doesNotMatch(page.text(), /Calculator temporarily unavailable/);
  assert.match(page.text(), /London is ahead of Toronto/);
  assert.equal(page.events.length, 0);
});


test("real React non-finite calculation is contained and retry restores current results", async (t) => {
  let fail = true;
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london", {
    getTimeDifferenceMinutes(...args) {
      return fail ? NaN : dateTime.getTimeDifferenceMinutes(...args);
    },
  });
  assert.match(page.text(), /Application shell.*Calculator temporarily unavailable/);
  assert.doesNotMatch(page.text(), /NaNh/);
  fail = false;
  await page.click("Try calculator again");
  assert.match(page.text(), /London is ahead of Toronto/);
  assert.equal(page.button(copyControl).disabled, undefined);
});

test("real React persistent conversion failure can be edited without conversion and repaired in the same history entry", async (t) => {
  let conversions = 0;
  const initial = "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-14&time=09%3A00";
  const page = await calculatorReactHarness(t, initial, {
    convertLocalDateTime(input) {
      conversions++;
      if (input.date === "2027-01-15") throw new Error("simulated persistent conversion failure");
      return dateTime.convertLocalDateTime(input);
    },
  });
  const oldCopy = page.button(copyControl).onClick;
  const oldExport = page.button(calendarControl).onClick;
  await page.go({ pathname: "/time-difference",
    search: "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&utm_source=test&extra=one&extra=two",
    hash: "#calculator" }, { state: { origin: "owner-preview" } });
  assert.match(page.text(), /Application shell.*Calculator temporarily unavailable/);
  await page.click("Try calculator again");
  assert.match(page.text(), /Calculator temporarily unavailable/);
  const failedVisit = page.location();
  const attempts = conversions;
  await page.click("Edit comparison details");
  assert.equal(page.focusedId(), "recovery-date");
  assert.equal(page.button("Edit comparison details")["aria-expanded"], true);
  assert.equal(page.element("calculator-recovery-editor").getAttribute("aria-labelledby"), "calculator-recovery-editor-heading");
  assert.equal(page.input("recovery-date")["aria-describedby"], "calculator-recovery-help");
  assert.equal(page.input("recovery-from-city").value, "toronto");
  assert.equal(page.input("recovery-to-city").value, "london");
  assert.equal(page.input("recovery-date").value, "2027-01-15");
  assert.equal(page.input("recovery-time").value, "09:00");
  assert.equal(page.visibleButtons().includes("Copy comparison link"), false);
  assert.equal(page.visibleButtons().includes("Download calendar event (.ics)"), false);
  await page.invoke(oldCopy); await page.invoke(oldExport);
  assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
  await page.change("recovery-date", "2027-01-16");
  await page.change("recovery-time", "10:30");
  assert.equal(page.location(), failedVisit, "opening and editing do not navigate");
  assert.equal(conversions, attempts, "the editor never calls the failing converter");
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.input("specific-date").value, "2027-01-16");
  assert.equal(page.input("specific-time").value, "10:30");
  assert.equal(page.location().hash, "#calculator");
  assert.equal(page.location().search, "?from=toronto&to=london&mode=specific&date=2027-01-16&time=10%3A30&utm_source=test&extra=one&extra=two");
  assert.deepEqual(page.location().state, { origin: "owner-preview" });
  await page.invoke(oldCopy); await page.invoke(oldExport);
  assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
  await page.click(copyControl); await page.click(calendarControl);
  assert.match(page.writes[0], /date=2027-01-16&time=10%3A30$/);
  assert.match(page.downloads[0].ics, /DTSTART:20270116T153000Z/);
  await page.go(-1);
  assert.equal(page.location().search, initial.slice(initial.indexOf("?")));
  assert.doesNotMatch(page.text(), /Calculator temporarily unavailable/);
  await page.go(1);
  assert.equal(page.input("specific-date").value, "2027-01-16");
  assert.equal(page.events.length, 0);
});

test("real React persistent rendering failure retains raw inputs and recovers through a time correction", async (t) => {
  let presentations = 0;
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00", {
    getTimeZoneDisplay(zone, instant) {
      presentations++;
      if (instant.toISOString() === "2027-01-15T15:00:00.000Z") throw new Error("simulated persistent presentation failure");
      return dateTime.getTimeZoneDisplay(zone, instant);
    },
  });
  const oldCopy = page.button(copyControl).onClick;
  const oldExport = page.button(calendarControl).onClick;
  await page.change("specific-time", "10:00");
  assert.match(page.text(), /Application shell.*Calculator temporarily unavailable/);
  await page.click("Try calculator again");
  assert.match(page.text(), /Calculator temporarily unavailable/);
  const attempts = presentations;
  await page.click("Edit comparison details");
  assert.equal(page.input("recovery-date").value, "2027-01-15");
  assert.equal(page.input("recovery-time").value, "10:00");
  await page.change("recovery-time", "11:00");
  assert.equal(presentations, attempts, "editing is independent of presentation helpers");
  await page.invoke(oldCopy); await page.invoke(oldExport);
  assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.input("specific-time").value, "11:00");
  assert.equal(page.input("time-difference-from-city").value, "toronto");
  assert.equal(page.input("time-difference-to-city").value, "london");
  await page.invoke(oldCopy); await page.invoke(oldExport);
  assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
  await page.click(copyControl); await page.click(calendarControl);
  assert.match(page.writes[0], /time=11%3A00$/);
  assert.match(page.downloads[0].ics, /DTSTART:20270115T160000Z/);
});

test("real React repeated failed recovery submissions retain edited values and current-time recovery", async (t) => {
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&utm_source=test#calculator", {
    convertLocalDateTime() { throw new Error("simulated persistent engine outage"); },
  });
  await page.click("Edit comparison details");
  await page.change("recovery-date", "2027-01-16");
  await page.change("recovery-time", "10:30");
  await page.change("recovery-to-city", "tokyo");
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /Application shell.*Calculator temporarily unavailable/);
  await page.click("Edit comparison details");
  assert.equal(page.input("recovery-date").value, "2027-01-16");
  assert.equal(page.input("recovery-time").value, "10:30");
  assert.equal(page.input("recovery-from-city").value, "toronto");
  assert.equal(page.input("recovery-to-city").value, "tokyo");
  assert.equal(page.visibleButtons().includes("Copy comparison link"), false);
  assert.equal(page.visibleButtons().includes("Download calendar event (.ics)"), false);
  await page.click("Use current time");
  assert.doesNotMatch(page.text(), /Calculator temporarily unavailable/);
  assert.equal(page.location().search, "?from=toronto&to=tokyo&utm_source=test");
  assert.equal(page.location().hash, "#calculator");
  assert.match(page.text(), /Tokyo is ahead of Toronto/);
});

test("real React recovery keeps rejected wall fields visible with associated feedback and focus until repaired", async (t) => {
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=unusable-date&time=25%3A00", {
    convertLocalDateTime(input) {
      if (input.date === "unusable-date") throw new Error("simulated input-specific failure");
      return dateTime.convertLocalDateTime(input);
    },
  });
  await page.click("Edit comparison details");
  assert.equal(page.input("recovery-date").type, "text");
  assert.equal(page.input("recovery-date").value, "unusable-date");
  assert.equal(page.input("recovery-time").value, "25:00");
  const failedVisit = page.location();
  const editor = page.element("calculator-recovery-editor");
  await page.change("recovery-date", "2027-02-30");
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /valid calendar date/);
  // Correct the former assertion: recovery must not transfer rejected strings
  // into native date/time inputs, which sanitize them to empty visible values.
  assert.equal(page.element("calculator-recovery-editor"), editor);
  assert.equal(page.location(), failedVisit);
  assert.equal(page.element("specific-date"), undefined);
  assert.equal(page.element("recovery-date").type, "text");
  assert.equal(page.element("recovery-date").value, "2027-02-30");
  assert.equal(page.element("recovery-time").value, "25:00");
  assert.equal(page.focusedId(), "recovery-date");
  for (const field of ["date", "time"]) {
    assert.equal(page.input(`recovery-${field}`)["aria-invalid"], true);
    assert.equal(page.input(`recovery-${field}`)["aria-describedby"], `calculator-recovery-help recovery-${field}-error`);
    assert.equal(page.element(`recovery-${field}-error`).getAttribute("role"), "alert");
  }
  assert.equal(page.visibleButtons().includes("Copy comparison link"), false);
  assert.equal(page.visibleButtons().includes("Download calendar event (.ics)"), false);
  await page.change("recovery-date", "2028-02-29");
  assert.equal(page.input("recovery-date")["aria-invalid"], undefined);
  assert.equal(page.element("recovery-date-error"), undefined);
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /valid local time/);
  assert.equal(page.focusedId(), "recovery-time");
  assert.equal(page.element("recovery-date").value, "2028-02-29");
  assert.equal(page.element("recovery-time").value, "25:00");
  await page.change("recovery-time", "09:30");
  assert.equal(page.input("recovery-time")["aria-invalid"], undefined);
  await page.submit("calculator-recovery-editor");
  assert.equal(page.element("calculator-recovery-editor"), undefined);
  assert.equal(page.element("specific-date").value, "2028-02-29");
  assert.equal(page.element("specific-time").value, "09:30");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
  assert.equal(page.button(copyControl).disabled, false);
});

test("real React invalid recovery drafts never convert or navigate and repeated submissions refocus the affected field", async (t) => {
  let conversions = 0;
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-14&time=09%3A00", {
    convertLocalDateTime(input) {
      conversions++;
      if (input.date === "2027-01-15") throw new Error("simulated input-specific conversion failure");
      return dateTime.convertLocalDateTime(input);
    },
  });
  const oldCopy = page.button(copyControl).onClick;
  const oldExport = page.button(calendarControl).onClick;
  await page.go("/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00&utm_source=test#calculator");
  await page.click("Edit comparison details");
  const failedVisit = page.location();
  const attempts = conversions;
  const editor = page.element("calculator-recovery-editor");
  await page.change("recovery-to-city", "tokyo");
  for (const [date, time, field] of [
    ["", "09:00", "date"], ["1900-02-29", "09:00", "date"],
    ["2027-13-01", "09:00", "date"], ["2027-01-16\n", "09:00", "date"],
    ["2027-01-16", "", "time"], ["2027-01-16", "9:00", "time"],
    ["2027-01-16", "23:60", "time"], ["2027-01-16", "09:00\n", "time"],
  ]) {
    await page.change("recovery-date", date); await page.change("recovery-time", time);
    for (let submission = 0; submission < 2; submission++) {
      page.element("recovery-from-city").focus();
      await page.submit("calculator-recovery-editor");
      assert.equal(page.focusedId(), `recovery-${field}`);
      assert.equal(page.element("calculator-recovery-editor"), editor);
      assert.equal(page.element("recovery-date").value, date);
      assert.equal(page.element("recovery-time").value, time);
      assert.equal(page.input("recovery-to-city").value, "tokyo");
      assert.equal(page.element(`recovery-${field}-error`).getAttribute("role"), "alert");
      assert.equal(page.input(`recovery-${field}`)["aria-invalid"], true);
      assert.equal(page.location(), failedVisit);
      assert.equal(conversions, attempts, "invalid drafts do not invoke the converter");
      assert.equal(page.element("specific-date"), undefined);
      assert.doesNotMatch(page.text(), /London is ahead of Toronto at this time/);
      await page.invoke(oldCopy); await page.invoke(oldExport);
      assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
    }
  }
  await page.change("recovery-date", "2027-01-16"); await page.change("recovery-time", "10:30");
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /Tokyo is ahead of Toronto at this time/);
  assert.equal(page.location().hash, "#calculator");
  assert.match(page.location().search, /to=tokyo.*date=2027-01-16&time=10%3A30&utm_source=test/);
  await page.invoke(oldCopy); await page.invoke(oldExport);
  assert.equal(page.writes.length, 0); assert.equal(page.downloads.length, 0);
  await page.click(copyControl); await page.click(calendarControl);
  assert.match(page.writes[0], /to=tokyo.*date=2027-01-16&time=10%3A30$/);
  assert.match(page.downloads[0].ics, /DTSTART:20270116T153000Z/);
});

test("real React recovery accepts Gregorian leap years and documented historical and future dates without range restrictions", async (t) => {
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00", {
    convertLocalDateTime(input) {
      if (input.date === "2027-01-15") throw new Error("simulated input-specific conversion failure");
      return dateTime.convertLocalDateTime(input);
    },
  });
  const failedSearch = page.location().search;
  for (const date of ["1900-01-15", "2000-02-29", "2100-01-15", "2400-02-29"]) {
    if (page.location().search !== failedSearch) await page.go(`/time-difference${failedSearch}`);
    await page.click("Edit comparison details");
    assert.equal(page.input("recovery-date").min, undefined);
    assert.equal(page.input("recovery-date").max, undefined);
    await page.change("recovery-date", date);
    await page.submit("calculator-recovery-editor");
    assert.equal(page.element("calculator-recovery-editor"), undefined);
    assert.equal(page.element("specific-date").value, date);
    assert.match(page.text(), /at this time/);
    assert.equal(page.button(copyControl).disabled, false);
  }
});

test("real React recovery validation retains Retry, current-time reset and history escape", async (t) => {
  const initial = "/time-difference?from=toronto&to=tokyo";
  const page = await calculatorReactHarness(t, initial, {
    convertLocalDateTime() { throw new Error("simulated persistent conversion failure"); },
  });
  await page.go(`${initial}&mode=specific&date=2027-01-15&time=09%3A00&utm_source=test#calculator`);
  await page.click("Edit comparison details");
  await page.change("recovery-date", "2027-02-30");
  await page.submit("calculator-recovery-editor");
  await page.click("Try calculator again");
  assert.match(page.text(), /Calculator temporarily unavailable/);
  assert.equal(page.element("recovery-date").value, "2027-01-15", "Retry uses the saved comparison");
  await page.change("recovery-time", "25:00");
  await page.submit("calculator-recovery-editor");
  assert.equal(page.focusedId(), "recovery-time");
  await page.click("Use current time");
  assert.match(page.text(), /Tokyo is ahead of Toronto/);
  assert.equal(page.location().search, "?from=toronto&to=tokyo&utm_source=test");
  assert.equal(page.location().hash, "#calculator");
  await page.go(-1);
  assert.equal(page.location().search, initial.slice(initial.indexOf("?")));
  await page.go(1);
  assert.doesNotMatch(page.text(), /Calculator temporarily unavailable/);
  assert.equal(page.events.length, 0);
});

test("real React recovery preserves an unchanged overlap selection and clears it when its context changes", async (t) => {
  let unavailable = true;
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london&mode=specific&date=2027-11-07&time=01%3A30&occurrence=later", {
    formatTimeInZone(...args) {
      if (unavailable) throw new Error("simulated presentation outage");
      return dateTime.formatTimeInZone(...args);
    },
  });
  await page.click("Edit comparison details");
  unavailable = false;
  await page.submit("calculator-recovery-editor");
  assert.equal(page.input("specific-occurrence-later").checked, true);
  assert.match(page.location().search, /occurrence=later/);
  unavailable = true;
  await page.render();
  await page.click("Edit comparison details");
  await page.change("recovery-date", "2027-11-08");
  unavailable = false;
  await page.submit("calculator-recovery-editor");
  assert.doesNotMatch(page.location().search, /occurrence=/);
  assert.equal(page.input("specific-date").value, "2027-11-08");
  assert.match(page.text(), /London is ahead of Toronto at this time/);
});

test("real React navigation remains usable with the recovery editor open and city repair preserves wall time", async (t) => {
  const page = await calculatorReactHarness(t, "/time-difference?from=toronto&to=london", {
    convertLocalDateTime(input) {
      if (input.sourceTimeZone === "America/Toronto") throw new Error("simulated source-specific outage");
      return dateTime.convertLocalDateTime(input);
    },
  });
  const failedSearch = "?from=toronto&to=london&mode=specific&date=2027-01-15&time=09%3A00";
  await page.go(`/time-difference${failedSearch}`);
  await page.click("Edit comparison details");
  await page.change("recovery-date", "2027-01-16");
  await page.go(-1);
  assert.match(page.text(), /Application shell.*London is ahead of Toronto/);
  assert.equal(page.element("calculator-recovery-editor"), undefined);
  await page.go(1);
  assert.equal(page.location().search, failedSearch);
  assert.match(page.text(), /Application shell.*Calculator temporarily unavailable/);
  await page.click("Edit comparison details");
  assert.equal(page.input("recovery-date").value, "2027-01-15", "history reopens saved values, not an unsubmitted draft");
  await page.change("recovery-from-city", "tokyo");
  await page.submit("calculator-recovery-editor");
  assert.match(page.text(), /London is behind Tokyo at this time/);
  assert.equal(page.input("specific-date").value, "2027-01-15");
  assert.equal(page.input("specific-time").value, "09:00");
  assert.equal(page.input("time-difference-to-city").value, "london");
  await page.click(copyControl); await page.click(calendarControl);
  assert.match(page.writes[0], /from=tokyo&to=london&mode=specific&date=2027-01-15&time=09%3A00$/);
  assert.match(page.downloads[0].ics, /DTSTART:20270115T000000Z/);
  assert.equal(page.events.length, 0);
});
