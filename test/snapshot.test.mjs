import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "unslop", "scripts", "snapshot.mjs");
const USAGE = /usage: node snapshot\.mjs/;
const NO_BROWSER = /Playwright is not installed|Executable doesn't exist/;

const page = `<!doctype html><html><head><meta charset="utf-8">` + `<style>body{margin:0;background:#141415;color:#ededed}.card{padding:24px}</style>` + `</head><body><div class="card"><h1>Hello</h1></div></body></html>`;

const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), "unslop-snapshot-"));
  const file = join(dir, "page.html");
  writeFileSync(file, page);
  return { dir, file };
};

const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });

// A run that needs a real browser: skip instead of failing when this
// machine has no Playwright or Chromium to launch. Returns true when it
// skipped, so the test must return right after calling it — t.skip() marks
// the test skipped but does not stop the test function.
const skipIfNoBrowser = (t, result) => {
  if (NO_BROWSER.test(result.stderr ?? "")) {
    t.skip("Playwright or Chromium is not installed here");
    return true;
  }
  return false;
};

const pngSize = (file) => {
  const bytes = readFileSync(file);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

test("no arguments prints the usage and exits 1", () => {
  const result = run([]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, USAGE);
});

const badSizes = [
  ["--width=abc", "a non-number width"],
  ["--width=0", "a zero width"],
  ["--width=-5", "a negative width"],
  ["--width=1.5", "a fractional width"],
  ["--height=abc", "a non-number height"],
  ["--height=0", "a zero height"],
];

for (const [flag, label] of badSizes) {
  test(`${label} (${flag}) fails with a clear error, not a stack trace`, () => {
    const { file } = fixture();
    const result = run([`file://${file}`, "out.html", flag]);
    assert.equal(result.status, 1, `expected a fast failure, got status ${result.status}`);
    assert.match(result.stderr, /must be a whole number above 0/);
    assert.doesNotMatch(result.stderr, /browser\.newPage/);
  });
}

test("--width with no value fails with a clear error", () => {
  const { file } = fixture();
  const result = run([`file://${file}`, "out.html", "--width"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--width needs a value/);
});

test("a local file path is snapshotted, not rejected as an invalid URL", (t) => {
  const { dir, file } = fixture();
  const out = join(dir, "out.html");
  const result = run([file, out]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(out), "saved html is missing");
  assert.ok(existsSync(join(dir, "out.live.png")), "live screenshot is missing");
  assert.deepEqual(pngSize(join(dir, "out.live.png")), { width: 1440, height: 810 });
});

test("--width 800 in space form sets the viewport to 800 wide", (t) => {
  const { dir, file } = fixture();
  const out = join(dir, "out.html");
  const result = run([`file://${file}`, out, "--width", "800"]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /saved .*out\.html\n?$/);
  assert.doesNotMatch(result.stdout, /as 800/, "800 leaked into the pass label instead of the width");
  assert.deepEqual(pngSize(join(dir, "out.live.png")), { width: 800, height: 810 });
});

test("--width=800 in equals form still sets the viewport to 800 wide", (t) => {
  const { dir, file } = fixture();
  const out = join(dir, "out.html");
  const result = run([`file://${file}`, out, "--width=800"]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(pngSize(join(dir, "out.live.png")), { width: 800, height: 810 });
});

test("--height 600 in space form sets the viewport height", (t) => {
  const { dir, file } = fixture();
  const out = join(dir, "out.html");
  const result = run([`file://${file}`, out, "--height", "600"]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(pngSize(join(dir, "out.live.png")), { width: 1440, height: 600 });
});

test("a local file:// page keeps its external stylesheet", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unslop-snapshot-"));
  writeFileSync(join(dir, "styles.css"), "body { background: red; }\nh1 { color: blue; }\n");
  const file = join(dir, "page.html");
  writeFileSync(
    file,
    `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="styles.css"></head>` +
      `<body><h1>Hello</h1></body></html>`,
  );
  const out = join(dir, "out.html");
  const result = run([file, out]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(out, "utf8");
  // The file:// sheet can't be fetched from inside the page, so the script
  // reads it from disk in Node and inlines it — the link itself goes away.
  assert.match(html, /body \{\s*background: red;\s*\}/);
  assert.match(html, /h1 \{\s*color: blue;\s*\}/);
  assert.doesNotMatch(html, /rel="stylesheet"/);
});

test("a stylesheet that can't be read anywhere keeps its link", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unslop-snapshot-"));
  const file = join(dir, "page.html");
  writeFileSync(
    file,
    `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="missing.css"></head>` +
      `<body><h1>Hello</h1></body></html>`,
  );
  const out = join(dir, "out.html");
  const result = run([file, out]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(out, "utf8");
  // No text could be recovered for the sheet, so the link stays (pointing
  // at the original file) instead of the styles being dropped silently.
  assert.match(html, /<link rel="stylesheet" href="file:\/\/[^"]*missing\.css">/);
});

test("the snapshot only includes CSS from approved stylesheet locations", (t) => {
  const { dir } = fixture();
  const root = join(dir, "page");
  const sibling = join(dir, "page-other");
  mkdirSync(root);
  mkdirSync(sibling);
  writeFileSync(join(root, "local.css"), ".local-style { color: red }");
  writeFileSync(join(root, "notes.txt"), ".non-css-file { color: red }");
  writeFileSync(join(sibling, "outside.css"), ".outside-style { color: red }");
  symlinkSync(join(sibling, "outside.css"), join(root, "linked.css"));

  const file = join(root, "index.html");
  const hrefs = ["local.css", "notes.txt", "../page-other/outside.css", "linked.css", "data:text/css,.data-style%7Bcolor:red%7D"];
  const links = hrefs.map((href) => `<link rel="stylesheet" href="${href}">`).join("");
  writeFileSync(file, `<!doctype html><html><head>${links}</head><body>Hello</body></html>`);

  const out = join(root, "out.html");
  const result = run([file, out]);
  if (skipIfNoBrowser(t, result)) return;
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(out, "utf8");
  assert.match(html, /\.local-style/);
  assert.doesNotMatch(html, /non-css-file|outside-style|data-style|rel="stylesheet"/);
});

// Snapshots a page from a small web server. Not with run(): spawnSync would
// block the server, which lives in this process.
const snapshotSite = async (t, files) => {
  const server = createServer((request, response) => {
    const name = new URL(request.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(files, name)) return response.writeHead(404).end();
    const type = name.endsWith(".svg") ? "image/svg+xml" : "text/html";
    response.writeHead(200, { "content-type": type, "access-control-allow-origin": "*" }).end(files[name]);
  });
  await new Promise((done) => server.listen(0, done));
  t.after(() => server.close());
  const { dir } = fixture();
  const out = join(dir, "out.html");
  const args = [script, `http://127.0.0.1:${server.address().port}/`, out];
  const result = await new Promise((done) => execFile(process.execPath, args, { timeout: 60_000 }, (error, stdout, stderr) => done({ error, stderr })));
  if (skipIfNoBrowser(t, result)) return null;
  assert.equal(result.error, null, result.stderr);
  return readFileSync(out, "utf8");
};

const svgFile = (content) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${content}</svg>`;

test("icons from a separate SVG file are copied into the snapshot", async (t) => {
  const html = await snapshotSite(t, {
    "index.html":
      `<!doctype html><html><head><style>.a { color: red }</style></head><body>` +
      `<svg id="one"><use href="img/icons.svg#star"></use></svg>` +
      `<svg id="two"><use xlink:href="/img/icons.svg#star"></use></svg>` +
      `<svg id="three"><use href="img/icons.svg#badge"></use></svg></body></html>`,
    "img/icons.svg": svgFile(
      `<style>.a { fill: url(#shade) }</style><linearGradient id="shade"><stop stop-color="teal"/></linearGradient>` +
        `<path id="dot" d="M1 1h1v1z"/>` +
        // The part from another origin can't be copied, the rest of the star can.
        `<symbol id="star" viewBox="0 0 24 24"><use href="http://localhost/other.svg#part"/><path d="M2 2h2v2z"/></symbol>` +
        `<symbol id="badge" viewBox="0 0 16 16"><path class="a" d="M3 3h3v3z"/><use xlink:href="#dot"/><use href="more.svg#ring"/></symbol>` +
        `<symbol id="unused"><path d="M9 9h9v9z"/></symbol>`,
    ),
    "img/more.svg": svgFile(`<circle id="ring" r="7"/>`),
  });
  if (!html) return;
  const iconOf = (id) => new RegExp(`<svg id="${id}"><use[^>]* href="#([^"]+)"`).exec(html)?.[1];
  const element = (id) => new RegExp(`<(\\w+)[^>]* id="${id}".*?(?:</\\1>)`).exec(html)?.[0];
  assert.ok(iconOf("one"), "the icon still points to the other file");
  assert.match(element(iconOf("one")), /^<symbol viewBox="0 0 24 24".*M2 2h2v2z/);
  assert.equal(iconOf("two"), iconOf("one"), "the same icon was copied twice");
  const badge = element(iconOf("three"));
  assert.match(badge, /^<symbol viewBox="0 0 16 16"/);
  // What the icon refers to comes along: a gradient set by the file's own
  // <style>, a shape next to it, and a shape from yet another file.
  assert.match(element(/fill: url\("?#([^")]+)/.exec(badge)[1]), /^<linearGradient.*teal/);
  const [dot, ring] = [...badge.matchAll(/ href="#([^"]+)"/g)].map(([, id]) => element(id));
  assert.match(dot, /^<path d="M1 1h1v1z"/);
  assert.match(ring, /^<circle r="7"/);
  assert.doesNotMatch(badge, /class=/, "the page's own .a rule would apply to the icon");
  assert.doesNotMatch(html, /M9 9h9v9z/, "an icon the page never uses was copied");
});

test("icons that are in the page or can't be read keep their address", async (t) => {
  const uses = ["#mine", "gone.svg#star", "icons.svg#gone", "icons.svg#100%"].map((href) => `<use href="${href}"></use>`).join("");
  // Another origin: the browser does not draw such an icon either.
  const other =
    `<script>const use = document.querySelector("use").cloneNode();` +
    `use.setAttribute("href", "http://localhost:" + location.port + "/icons.svg#star");` +
    `document.querySelector("svg").append(use);` +
    // Not an SVG element, so it has no address to read.
    `document.body.append(document.createElement("use"));</script>`;
  const html = await snapshotSite(t, {
    "index.html": `<!doctype html><html><head></head><body><svg><symbol id="mine"></symbol>${uses}</svg>${other}</body></html>`,
    "icons.svg": svgFile(`<symbol id="star"><path d="M2 2h2v2z"/></symbol>`),
  });
  if (!html) return;
  assert.ok(html.includes(uses), "an address was changed");
  assert.match(html, /<use href="http:\/\/localhost:\d+\/icons\.svg#star">/);
  assert.doesNotMatch(html, /M2 2h2v2z/);
});

test("a local path that does not exist fails with a clear error, not a stack trace", () => {
  const { dir } = fixture();
  const missing = join(dir, "missing.html");
  const paths = process.platform === "win32" ? [missing, missing.replaceAll("\\", "/")] : [missing];
  for (const path of paths) {
    const result = run([path, "out.html"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is not a file on disk or a URL/);
  }
});

test("a folder is not taken for a page", () => {
  const { dir } = fixture();
  const result = run([dir, "out.html"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not a file on disk or a URL/);
});
