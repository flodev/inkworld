#!/usr/bin/env node
// One-way mirror: Claude Design -> concepts/. See .claude/skills/sync-concepts/SKILL.md.
//
//   plan   <name> <listing.json>               print what changed, as JSON
//   apply  <name> <listing.json> <downloads>   verify downloads, then update the mirror and lockfile
//   verify                                     fail if the mirror differs from the lockfile
//
// listing.json is the list_files result: { slug, version, files: [{ path, sha256, of_type? }] }
// <downloads> holds the changed files at the same relative paths as in the listing.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(process.env.CONCEPTS_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'concepts'));
const sourcesPath = join(root, 'sources.json');
const lockPath = join(root, 'lock.json');
const OWN_FILES = new Set(['sources.json', 'lock.json', 'README.md']);

const fail = (message) => {
  console.error(`error: ${message}`);
  process.exit(1);
};
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const loadLock = () => (existsSync(lockPath) ? readJson(lockPath) : {});

function loadSource(name) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name ?? '')) fail(`invalid source name: ${name}`);
  const source = readJson(sourcesPath).find((s) => s.name === name);
  if (!source) fail(`"${name}" is not in concepts/sources.json`);
  return source;
}

// Paths come from a remote listing, so never let one leave the mirror folder.
function checkPath(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || posix.isAbsolute(path) ||
      posix.normalize(path) !== path || path.split('/').includes('..')) {
    fail(`unsafe path in listing: ${path}`);
  }
}

function loadListing(source, file) {
  const listing = readJson(file);
  if (listing.slug !== source.slug) fail(`listing is for ${listing.slug}, expected ${source.slug}`);
  if (!listing.version) fail('listing has no version');
  if (!Array.isArray(listing.files)) fail('listing has no files array');
  const files = {};
  // of_type files are the Claude Design editor itself, not the concept.
  for (const f of listing.files.filter((f) => !f.of_type)) {
    checkPath(f.path);
    if (!/^[0-9a-f]{64}$/.test(f.sha256 ?? '')) fail(`no sha256 for ${f.path}`);
    files[f.path] = f.sha256;
  }
  return { version: listing.version, files };
}

function diskHash(name, path) {
  const full = join(root, name, path);
  return existsSync(full) ? sha256(readFileSync(full)) : null;
}

function makePlan(name, listing) {
  const locked = loadLock()[name]?.files ?? {};
  const download = Object.keys(listing.files).filter((p) => diskHash(name, p) !== listing.files[p]);
  const remove = Object.keys(locked).filter((p) => !(p in listing.files));
  return { version: listing.version, blank: Object.keys(listing.files).length === 0, download, remove };
}

function plan(name, listingFile) {
  console.log(JSON.stringify(makePlan(name, loadListing(loadSource(name), listingFile)), null, 2));
}

function apply(name, listingFile, downloads) {
  const source = loadSource(name);
  const listing = loadListing(source, listingFile);
  const lock = loadLock();
  const { blank, download, remove } = makePlan(name, listing);
  if (blank && Object.keys(lock[name]?.files ?? {}).length) {
    fail(`"${name}" is now empty in Claude Design; refusing to delete the whole mirror`);
  }
  // Check every download before touching the mirror, so a bad one changes nothing.
  const contents = download.map((path) => {
    const from = join(downloads ?? '', path);
    if (!downloads || !existsSync(from)) fail(`missing download: ${path}`);
    const data = readFileSync(from);
    if (sha256(data) !== listing.files[path]) fail(`hash mismatch: ${path} (changed during sync? list the files again)`);
    return [path, data];
  });
  for (const [path, data] of contents) {
    const to = join(root, name, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, data);
  }
  for (const path of remove) {
    checkPath(path);
    rmSync(join(root, name, path), { force: true });
  }
  const files = Object.fromEntries(Object.entries(listing.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  lock[name] = { slug: source.slug, version: listing.version, files };
  const sorted = Object.fromEntries(Object.entries(lock).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(lockPath, JSON.stringify(sorted, null, 2) + '\n');
  console.log(`${name}: ${download.length} updated, ${remove.length} removed, version ${listing.version}`);
}

function walk(dir) {
  return readdirSync(dir).flatMap((entry) => {
    if (entry === '.DS_Store') return [];
    const full = join(dir, entry);
    return lstatSync(full).isDirectory() ? walk(full) : [relative(root, full).split(sep).join('/')];
  });
}

function verify() {
  const expected = {};
  for (const [name, entry] of Object.entries(loadLock())) {
    for (const [path, hash] of Object.entries(entry.files)) expected[`${name}/${path}`] = hash;
  }
  const problems = [];
  for (const [path, hash] of Object.entries(expected)) {
    const full = join(root, path);
    if (!existsSync(full)) problems.push(`missing: ${path}`);
    else if (sha256(readFileSync(full)) !== hash) problems.push(`edited by hand: ${path}`);
  }
  for (const path of walk(root)) {
    if (!OWN_FILES.has(path) && !(path in expected)) problems.push(`not from Claude Design: ${path}`);
  }
  if (problems.length) {
    console.error(problems.join('\n'));
    fail('concepts/ is a mirror. Change the concept in Claude Design, then run /sync-concepts.');
  }
  console.log(`ok: ${Object.keys(expected).length} mirrored file(s) match the lockfile`);
}

const [command, ...args] = process.argv.slice(2);
if (command === 'plan' && args.length === 2) plan(...args);
else if (command === 'apply' && (args.length === 2 || args.length === 3)) apply(...args);
else if (command === 'verify' && args.length === 0) verify();
else fail('usage: concepts.mjs plan <name> <listing.json> | apply <name> <listing.json> [downloads] | verify');
