#!/usr/bin/env node
/**
 * The file names of descriptors and included files, and the newest revision
 * of each descriptor. It has no dependencies, so each CI script can use it.
 *
 * Names:
 *   registry/<entity>/<descriptor name>.<number>.<descriptor hash>.json
 *   registry/<entity>/common-<name>.<number>.json
 *   ercs/<name>.<number>.json
 *   registry/<entity>/testsv2/<descriptor name>.tests.json
 *
 * The descriptor ID is "<entity>/<descriptor name>". The newest revision of
 * a descriptor has the highest number in its highest schema MAJOR.
 *
 * A file without a number is from the layout before the numbers. It can be
 * in an old commit, or in a working tree before update-revisions.js ran. It
 * counts as number 1.
 *
 * Usage:
 *   node descriptor-files.js [<file>...]
 *       Prints the path of the newest revision of each descriptor, one path
 *       on each line. With files, prints only those that are a newest
 *       revision.
 *   node descriptor-files.js --each-major [<file>...]
 *       The same for the newest revision of each schema MAJOR of a descriptor.
 *   node descriptor-files.js --test-tree <folder>
 *       Writes a copy of the registry for the test runners: it has only the
 *       newest revisions, as registry/<entity>/<descriptor name>.json. The
 *       "descriptor" key of a test file names that path.
 */

const fs = require('fs');
const path = require('path');

const REVISION_NAME = /^((?:calldata|eip712)-.+)\.([1-9][0-9]*)\.(0x[0-9a-f]{64})\.json$/;
const DESCRIPTOR_NAME = /^(?:calldata|eip712)-.+\.json$/;
const INCLUDED_PATH = /^((?:ercs|registry\/[^/]+)\/([^/]+))\.([1-9][0-9]*)\.json$/;

function listDir(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
}

/**
 * The parts of a repo-relative descriptor path, or null if the path is not a
 * descriptor. `numbered` is false for the layout without numbers.
 */
function parseDescriptorPath(file) {
  const parts = file.split('/');
  if (parts.length !== 3 || parts[0] !== 'registry') return null;
  const [, entity, base] = parts;
  if (!DESCRIPTOR_NAME.test(base) || base.endsWith('.tests.json')) return null;
  const match = REVISION_NAME.exec(base);
  const name = match ? match[1] : base.replace(/\.json$/, '');
  return {
    path: file,
    entity,
    name,
    id: `${entity}/${name}`,
    number: match ? Number(match[2]) : 1,
    hash: match ? match[3] : null,
    numbered: Boolean(match),
  };
}

/**
 * The parts of the path of an included file: { path, key, number }, or null.
 * `key` is the path without the number, the same for each version.
 */
function parseIncludedPath(file) {
  const match = INCLUDED_PATH.exec(file);
  if (match && (file.startsWith('ercs/') || match[2].startsWith('common-'))) {
    return { path: file, key: match[1], number: Number(match[3]), numbered: true };
  }
  if (/^(ercs\/[^/]+|registry\/[^/]+\/common-[^/]+)\.json$/.test(file)) {
    return { path: file, key: file.replace(/\.json$/, ''), number: 1, numbered: false };
  }
  return null;
}

/** Schema MAJOR from the "$schema" key, which can be a path or a URL. */
function schemaMajor(descriptor) {
  const match = /erc7730-v(\d+)(?:\.\d+\.\d+)?(?:-[a-z0-9.]+)?\.schema\.json$/.exec(descriptor.$schema ?? '');
  if (!match) throw new Error(`cannot read the schema MAJOR from "$schema": ${descriptor.$schema}`);
  return match[1];
}

/** All revision files below `root`, sorted by path. */
function listRevisions(root) {
  const found = [];
  for (const entity of listDir(path.join(root, 'registry'))) {
    if (!entity.isDirectory()) continue;
    for (const entry of listDir(path.join(root, 'registry', entity.name))) {
      const parsed = entry.isFile() && parseDescriptorPath(`registry/${entity.name}/${entry.name}`);
      if (parsed) found.push(parsed);
    }
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** All files below `root` that a descriptor can include, sorted by path. */
function listIncludedFiles(root) {
  const found = [];
  const add = (dir) => {
    for (const entry of listDir(path.join(root, dir))) {
      const parsed = entry.isFile() && parseIncludedPath(`${dir}/${entry.name}`);
      if (parsed) found.push(parsed);
    }
  };
  add('ercs');
  for (const entity of listDir(path.join(root, 'registry'))) {
    if (entity.isDirectory()) add(`registry/${entity.name}`);
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Orders revisions with the newest first: schema MAJOR, then number. */
function newestFirst(a, b) {
  return Number(b.major) - Number(a.major) || b.number - a.number;
}

/** Map from the descriptor ID to its revisions below `root`, newest first. */
function groupRevisions(root) {
  const groups = new Map();
  for (const revision of listRevisions(root)) {
    if (!groups.has(revision.id)) groups.set(revision.id, []);
    groups.get(revision.id).push(revision);
  }
  for (const revisions of groups.values()) {
    if (revisions.length === 1) continue; // Most descriptors. This needs no read.
    for (const revision of revisions) {
      try {
        revision.major = schemaMajor(JSON.parse(fs.readFileSync(path.join(root, revision.path), 'utf8')));
      } catch {
        revision.major = '0'; // The schema check reports this file.
      }
    }
    revisions.sort(newestFirst);
  }
  return groups;
}

/** Map from the descriptor ID to its newest revision below `root`. */
function newestRevisions(root) {
  return new Map([...groupRevisions(root)].map(([id, revisions]) => [id, revisions[0]]));
}

/** The newest revision of each schema MAJOR of each descriptor. */
function newestOfEachMajor(root) {
  return [...groupRevisions(root).values()].flatMap((revisions) =>
    revisions.filter((revision, at) => at === 0 || revision.major !== revisions[at - 1].major),
  );
}

/** Path of the newest version of an included file, by its name without the number. */
function newestIncluded(root, key) {
  return (
    listIncludedFiles(root)
      .filter((file) => file.key === key)
      .sort((a, b) => b.number - a.number)[0]?.path ?? null
  );
}

/** The testsv2 file of a descriptor ID. */
function testFileOf(id) {
  const [entity, name] = [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)];
  return `registry/${entity}/testsv2/${name}.tests.json`;
}

/** Path of a descriptor without the number and the hash, as a test file names it. */
function plainPath(id) {
  return `registry/${id}.json`;
}

function writeTestTree(root, out) {
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} is not empty.`);
  const copy = (from, to) => {
    fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true });
    fs.copyFileSync(path.join(root, from), path.join(out, to));
  };
  for (const [id, revision] of newestRevisions(root)) copy(revision.path, plainPath(id));
  for (const file of listIncludedFiles(root)) copy(file.path, file.path);
  for (const entity of listDir(path.join(root, 'registry'))) {
    if (!entity.isDirectory()) continue;
    const folder = `registry/${entity.name}/testsv2`;
    for (const entry of listDir(path.join(root, folder))) {
      if (entry.isFile()) copy(`${folder}/${entry.name}`, `${folder}/${entry.name}`);
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const root = process.cwd();
  if (args[0] === '--test-tree') {
    if (args.length !== 2) {
      process.stderr.write('Usage: node descriptor-files.js --test-tree <folder>\n');
      process.exit(2);
    }
    writeTestTree(root, path.resolve(args[1]));
    return;
  }
  const eachMajor = args[0] === '--each-major';
  if (eachMajor) args.shift();
  const paths = (eachMajor ? newestOfEachMajor(root) : [...newestRevisions(root).values()]).map((revision) => revision.path);
  const wanted = args.length ? new Set(args.map((file) => file.replace(/^\.\//, ''))) : null;
  for (const file of paths) if (!wanted || wanted.has(file)) process.stdout.write(`${file}\n`);
}

if (require.main === module) main();

module.exports = {
  listIncludedFiles,
  listRevisions,
  newestFirst,
  newestIncluded,
  newestRevisions,
  parseDescriptorPath,
  parseIncludedPath,
  plainPath,
  schemaMajor,
  testFileOf,
  writeTestTree,
};
