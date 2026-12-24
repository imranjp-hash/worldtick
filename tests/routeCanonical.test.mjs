import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { matchPath, matchRoutes } from "react-router-dom";
import { build } from "vite";
import React from "react";
import { cities } from "../src/data/cities.js";
import { getCountryBySlug } from "../src/data/countries.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const canonicalTag = /<link\b[^>]*\brel\s*=\s*["']canonical["']/i;
const stripImports = (source) => source.replace(/^import[^\n]*\n/gm, "");

test("source and production HTML have no static canonical", async () => {
  assert.doesNotMatch(await read("index.html"), canonicalTag);

  const outDir = await mkdtemp(path.join(tmpdir(), "youhora-canonical-"));
  const nodeEnv = process.env.NODE_ENV;
  try {
    await build({ root, logLevel: "silent", build: { outDir } });
    assert.doesNotMatch(await readFile(path.join(outDir, "index.html"), "utf8"), canonicalTag);
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    await rm(outDir, { recursive: true, force: true });
  }
});

async function createHarness() {
  const elements = [];
  const document = {
    head: {
      querySelector(selector) {
        const [, tagName, attribute, value] = selector.match(/^(\w+)\[(\w+)="([^"]+)"\]$/);
        return elements.find((element) =>
          element.tagName === tagName && element.attributes[attribute] === value) ?? null;
      },
      appendChild(element) { elements.push(element); },
    },
    createElement(tagName) {
      return {
        tagName,
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
      };
    },
  };
  // Seed the existing HTML metadata so navigation verifies reuse as well as creation.
  const html = await read("index.html");
  for (const [, tagName, attributes] of html.matchAll(/<(meta|link)\b([^>]*?)>/g)) {
    const element = document.createElement(tagName);
    for (const [, name, value] of attributes.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) {
      element.setAttribute(name, value);
    }
    document.head.appendChild(element);
  }
  let currentUrl = new URL("https://www.youhora.com/");
  let previousPathname;
  const context = vm.createContext({
    document,
    matchPath,
    cities,
    getCountryBySlug,
    siteConfig: { publicSiteName: "YouHora" },
    getSiteUrl: (pathname) => new URL(pathname, "https://www.youhora.com").toString(),
    useLocation: () => ({ pathname: currentUrl.pathname, search: currentUrl.search }),
    useEffect(effect, [pathname]) {
      if (pathname !== previousPathname) {
        previousPathname = pathname;
        effect();
      }
    },
  });
  vm.runInContext(stripImports(await read("src/utils/routeMetadata.js"))
    .replace("export function resolveRouteMetadata", "function resolveRouteMetadata"), context);
  vm.runInContext(stripImports(await read("src/components/RouteMetadata.jsx"))
    .replace("export default function RouteMetadata", "function RouteMetadata"), context);

  function render(url) {
    currentUrl = new URL(url, "https://www.youhora.com");
    context.RouteMetadata();
    const canonicals = elements.filter((element) => element.attributes.rel === "canonical");
    assert.equal(canonicals.length, 1, `canonical count at ${currentUrl}`);
    return {
      href: canonicals[0].attributes.href,
      robots: document.head.querySelector('meta[name="robots"]').attributes.content,
    };
  }
  return { render, elements, document };
}

test("one route-aware canonical covers homepage, city, country, comparison, calculator and planner", async () => {
  const { render } = await createHarness();
  for (const [route, canonical] of [
    ["/", "/"],
    ["/city/toronto", "/city/toronto"],
    ["/country/canada", "/country/canada"],
    ["/compare/toronto/london", "/compare/toronto/london"],
    ["/time-difference", "/time-difference"],
    ["/meeting-planner", "/meeting-planner"],
    ["/time-in/toronto", "/city/toronto"],
  ]) {
    assert.deepEqual(render(route), {
      href: `https://www.youhora.com${canonical}`,
      robots: "index, follow",
    }, route);
  }
});

test("query strings and trailing slashes normalize without duplicating the canonical", async () => {
  const { render } = await createHarness();
  assert.equal(render("/city/toronto/?from=search").href, "https://www.youhora.com/city/toronto");
  assert.equal(render("/city/toronto/?from=share").href, "https://www.youhora.com/city/toronto");
  assert.equal(render("/meeting-planner/?v=2&cities=toronto,london").href,
    "https://www.youhora.com/meeting-planner");
  assert.equal(render("/time-difference/?from=toronto&to=london").href,
    "https://www.youhora.com/time-difference");
});

test("React Router navigation and history update the single canonical", async (t) => {
  class HostNode {
    constructor(nodeType, nodeName, ownerDocument) {
      Object.assign(this, { nodeType, nodeName, ownerDocument, parentNode: null, childNodes: [],
        tagName: nodeType === 1 ? nodeName : undefined, namespaceURI: "http://www.w3.org/1999/xhtml",
        attributes: new Map(), style: { setProperty() {}, removeProperty() {} } });
    }
    get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
    get firstChild() { return this.childNodes[0] ?? null; }
    appendChild(node) { node.parentNode?.removeChild(node); node.parentNode = this; this.childNodes.push(node); return node; }
    insertBefore(node, before) {
      node.parentNode?.removeChild(node); node.parentNode = this;
      const index = this.childNodes.indexOf(before);
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node); return node;
    }
    removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; return node; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener() {}
    removeEventListener() {}
    getRootNode() { let node = this; while (node.parentNode) node = node.parentNode; return node; }
    querySelector(selector) {
      const [, tagName, attribute, value] = selector.match(/^(\w+)\[(\w+)="([^"]+)"\]$/);
      return this.childNodes.find((node) =>
        node.nodeName === tagName.toUpperCase() && node.getAttribute(attribute) === value) ?? null;
    }
  }
  const document = new HostNode(9, "#document", null);
  document.createElement = (name) => new HostNode(1, name.toUpperCase(), document);
  document.createElementNS = (namespace, name) =>
    Object.assign(document.createElement(name), { namespaceURI: namespace });
  document.createTextNode = (value) =>
    Object.assign(new HostNode(3, "#text", document), { nodeValue: String(value) });
  document.documentElement = document.createElement("html");
  document.appendChild(document.documentElement);
  document.head = document.createElement("head");
  document.documentElement.appendChild(document.head);
  document.body = document.createElement("body");
  document.documentElement.appendChild(document.body);
  document.activeElement = document.body;
  const window = { document, HTMLIFrameElement: class {} };
  document.defaultView = window;
  const keys = ["document", "window", "IS_REACT_ACT_ENVIRONMENT"];
  const originals = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    keys.forEach((key, index) => {
      if (originals[index]) Object.defineProperty(globalThis, key, originals[index]);
      else delete globalThis[key];
    });
  });
  const { createRoot } = await import("react-dom/client");
  const router = await import("react-router-dom");
  const context = vm.createContext({
    document, matchPath, cities, getCountryBySlug,
    siteConfig: { publicSiteName: "YouHora" },
    getSiteUrl: (pathname) => new URL(pathname, "https://www.youhora.com").toString(),
    useEffect: React.useEffect,
    useLocation: router.useLocation,
  });
  vm.runInContext(stripImports(await read("src/utils/routeMetadata.js"))
    .replace("export function resolveRouteMetadata", "function resolveRouteMetadata"), context);
  vm.runInContext(stripImports(await read("src/components/RouteMetadata.jsx"))
    .replace("export default function RouteMetadata", "function RouteMetadata"), context);
  let navigate;
  function Probe() {
    navigate = router.useNavigate();
    return React.createElement(context.RouteMetadata);
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const canonical = () => {
    const links = document.head.childNodes.filter((node) => node.getAttribute("rel") === "canonical");
    assert.equal(links.length, 1);
    return links[0].getAttribute("href");
  };
  await React.act(async () => root.render(React.createElement(router.MemoryRouter, null,
    React.createElement(Probe))));
  assert.equal(canonical(), "https://www.youhora.com/");
  await React.act(async () => navigate("/city/toronto?from=search"));
  assert.equal(canonical(), "https://www.youhora.com/city/toronto");
  await React.act(async () => navigate("/country/canada/"));
  assert.equal(canonical(), "https://www.youhora.com/country/canada");
  await React.act(async () => navigate(-1));
  assert.equal(canonical(), "https://www.youhora.com/city/toronto");
  await React.act(async () => navigate(-1));
  assert.equal(canonical(), "https://www.youhora.com/");
  await React.act(async () => navigate(1));
  assert.equal(canonical(), "https://www.youhora.com/city/toronto");
});

test("invalid routes retain noindex and their own canonical", async () => {
  const { render } = await createHarness();
  assert.deepEqual(render("/city/not-a-city/?source=broken"), {
    href: "https://www.youhora.com/city/not-a-city",
    robots: "noindex, follow",
  });
  assert.deepEqual(render("/not-a-route/"), {
    href: "https://www.youhora.com/not-a-route",
    robots: "noindex, follow",
  });
});


test("Athens-Dubai pilot preserves canonical policy and reuses every metadata element", async () => {
  const { render, elements, document } = await createHarness();
  const selectors = [
    ["name", "description"], ["name", "robots"], ["property", "og:url"],
    ["property", "og:title"], ["property", "og:description"],
    ["name", "twitter:title"], ["name", "twitter:description"],
  ];
  for (const [route, canonical, title] of [
    ["/compare/athens/dubai", "/compare/athens/dubai", "Time Difference Between Athens and Dubai | YouHora"],
    ["/compare/athens/dubai/?source=pilot", "/compare/athens/dubai", "Time Difference Between Athens and Dubai | YouHora"],
    ["/compare/dubai/athens", "/compare/dubai/athens", "Time Difference Between Dubai and Athens | YouHora"],
    ["/time-difference?from=athens&to=dubai", "/time-difference", "Time Difference Calculator | YouHora"],
    ["/compare/athens/dubai", "/compare/athens/dubai", "Time Difference Between Athens and Dubai | YouHora"],
  ]) {
    for (let repeat = 0; repeat < 2; repeat += 1) {
      assert.deepEqual(render(route), { href: "https://www.youhora.com" + canonical, robots: "index, follow" });
      assert.equal(document.title, title);
      for (const [attribute, value] of selectors) {
        assert.equal(elements.filter((element) => element.tagName === "meta" && element.attributes[attribute] === value).length, 1, route + ": " + value);
      }
      for (const [attribute, value] of [["property", "og:title"], ["name", "twitter:title"]]) {
        assert.equal(document.head.querySelector('meta[' + attribute + '="' + value + '"]').attributes.content, title);
      }
      assert.equal(document.head.querySelector('meta[property="og:url"]').attributes.content, "https://www.youhora.com" + canonical);
      if (canonical === "/compare/athens/dubai") {
        const description = "Compare the current local time and time difference between Athens, Greece and Dubai, United Arab Emirates.";
        for (const [attribute, value] of [["name", "description"], ["property", "og:description"], ["name", "twitter:description"]]) {
          assert.equal(document.head.querySelector('meta[' + attribute + '="' + value + '"]').attributes.content, description);
        }
      }
    }
  }
});


test("application route matching preserves static routes, dynamic parameters and the fallback", async () => {
  const source = await read("src/App.jsx");
  const routes = [...source.matchAll(/\bpath\s*=\s*"([^"]+)"/g)]
    .map(([, routePath]) => ({ path: routePath }));
  for (const [pathname, routePath, params] of [
    ["/", "/", {}],
    ["/cities", "/cities", {}],
    ["/countries", "/countries", {}],
    ["/city/toronto", "/city/:city", { city: "toronto" }],
    ["/time-in/athens", "/time-in/:city", { city: "athens" }],
    ["/country/united-arab-emirates", "/country/:countrySlug", { countrySlug: "united-arab-emirates" }],
    ["/compare/athens/dubai", "/compare/:fromCity/:toCity", { fromCity: "athens", toCity: "dubai" }],
    ["/time-difference", "/time-difference", {}],
    ["/meeting-planner", "/meeting-planner", {}],
  ]) {
    const [match] = matchRoutes(routes, pathname);
    assert.equal(match.route.path, routePath, pathname);
    assert.deepEqual(match.params, params, pathname);
  }
  for (const pathname of ["/unknown", "/city", "/compare/athens", "/city/toronto/extra"]) {
    const [match] = matchRoutes(routes, pathname);
    assert.equal(match.route.path, "*", pathname);
  }
});

test("route parameters and trailing slashes preserve matching and canonical normalization", async () => {
  const { render } = await createHarness();
  for (const [routePath, pathname, params, canonical] of [
    ["/city/:city", "/city/toronto", { city: "toronto" }, "/city/toronto"],
    ["/time-in/:city", "/time-in/athens", { city: "athens" }, "/city/athens"],
    ["/country/:countrySlug", "/country/canada", { countrySlug: "canada" }, "/country/canada"],
    ["/compare/:fromCity/:toCity", "/compare/athens/dubai", { fromCity: "athens", toCity: "dubai" }, "/compare/athens/dubai"],
  ]) {
    for (const suffix of ["", "/", "///"]) {
      const match = matchPath({ path: routePath, end: true }, pathname + suffix);
      assert.ok(match, pathname + suffix);
      assert.deepEqual(match.params, params);
      assert.deepEqual(render(pathname + suffix + "?source=regression"), {
        href: "https://www.youhora.com" + canonical,
        robots: "index, follow",
      });
    }
  }
});

test("end-anchored matching rejects missing, extra and interior empty segments", () => {
  for (const [routePath, invalidPaths] of [
    ["/city/:city", ["/city", "/city/", "/city//toronto", "/city/toronto/extra", "/cityscape/toronto"]],
    ["/country/:countrySlug", ["/country", "/country/", "/country//greece", "/country/greece/extra"]],
    ["/compare/:fromCity/:toCity", ["/compare", "/compare/athens", "/compare/athens/", "/compare//dubai", "/compare/athens/dubai/extra"]],
  ]) {
    for (const pathname of invalidPaths) {
      assert.equal(matchPath({ path: routePath, end: true }, pathname), null, pathname);
    }
  }
});

test("invalid city, country, comparison and unmatched routes retain normalized noindex metadata", async () => {
  const { render } = await createHarness();
  for (const pathname of [
    "/city/unknown-city", "/country/unknown-country", "/country/greece", "/compare/unknown-city/dubai",
    "/compare/athens/unknown-city", "/compare/athens", "/city/toronto/extra", "/unknown-route",
  ]) {
    assert.deepEqual(render(pathname + "/?source=regression"), {
      href: "https://www.youhora.com" + pathname,
      robots: "noindex, follow",
    }, pathname);
  }
});

test("every sitemap URL resolves to its own indexable canonical", async () => {
  const { render } = await createHarness();
  const locations = [...(await read("public/sitemap.xml")).matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map(([, location]) => location);
  assert.ok(locations.length > 0);
  assert.equal(new Set(locations).size, locations.length);
  for (const location of locations) {
    const url = new URL(location);
    assert.equal(url.origin, "https://www.youhora.com");
    assert.equal(url.search, "");
    assert.deepEqual(render(location), { href: location, robots: "index, follow" }, location);
  }
});

test("bounded route and application fallback matching handle long paths with a hard timeout", { timeout: 10_000 }, async () => {
  // A parent-process timeout can interrupt a synchronous matcher that blocks its own event loop.
  // Keep these bounded inputs local; never send them to a running application or production.
  const applicationRoutes = [...(await read("src/App.jsx")).matchAll(/\bpath\s*=\s*"([^"]+)"/g)]
    .map(([, routePath]) => ({ path: routePath }));
  assert.ok(applicationRoutes.some((route) => route.path === "*"), "Application fallback is present");
  const script = `
    import assert from "node:assert/strict";
    import { matchPath, matchRoutes } from "react-router-dom";
    const routes = [{ path: "/city/:city" }, { path: "/compare/:fromCity/:toCity" }];
    const longSegment = "a".repeat(16_384);
    for (const pathname of ["/city/" + longSegment + "/extra", "/compare/athens/" + longSegment + "/extra"]) {
      assert.equal(matchRoutes(routes, pathname), null);
      for (const route of routes) assert.equal(matchPath({ ...route, end: true }, pathname), null);
    }
    for (const [pathname, params] of [
      ["/city/toronto", { city: "toronto" }],
      ["/compare/athens/dubai", { fromCity: "athens", toCity: "dubai" }],
    ]) {
      const [match] = matchRoutes(routes, pathname + "/".repeat(16_384));
      assert.deepEqual(match.params, params);
      assert.deepEqual(matchPath({ path: match.route.path, end: true }, pathname + "/".repeat(16_384)).params, params);
    }
    const applicationRoutes = ${JSON.stringify(applicationRoutes)};
    const fallbackRoute = applicationRoutes.find((route) => route.path === "*");
    // Interior slashes followed by a non-slash must reach the application's splat matcher.
    const fallbackPathname = "/unknown/" + "/".repeat(131_072) + "x";
    const [fallbackMatch] = matchRoutes(applicationRoutes, fallbackPathname);
    assert.equal(fallbackMatch.route.path, "*");
    assert.equal(fallbackMatch.params["*"], fallbackPathname.slice(1));
    const directFallbackMatch = matchPath({ ...fallbackRoute, end: true }, fallbackPathname);
    assert.ok(directFallbackMatch);
    assert.equal(directFallbackMatch.params["*"], fallbackPathname.slice(1));
    process.stdout.write("bounded matching passed");
  `;
  assert.equal(execFileSync(process.execPath, ["--max-old-space-size=128", "--input-type=module", "--eval", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
    maxBuffer: 1024 * 1024,
  }), "bounded matching passed");
});
