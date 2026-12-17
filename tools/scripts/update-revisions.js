#!/usr/bin/env node
/**
 * Gives the descriptor files their names, and keeps the old files that must
 * stay. Run it after you change or add a descriptor or an included file. Then
 * commit the result.
 *
 * Names:
 *   registry/<entity>/<descriptor name>.<number>.<descriptor hash>.json
 *   registry/<entity>/common-<name>.<number>.json
 *   ercs/<name>.<number>.json
 *
 * Usage:
 *   node tools/scripts/update-revisions.js [--base <ref>] [--move-includers]
 *       Edit a file in place, or add a file without a number and a hash, for
 *       example registry/1inch/calldata-New.json. The script compares the
 *       working tree with <ref> and then:
 *       - renames a changed descriptor: same number, new hash;
 *       - if the old file must stay (it has an attestation, or it is the last
 *         revision of its schema MAJOR), restores that file and writes the
 *         change to a new file with the next number;
 *       - restores a changed included file, and writes the change to a new
 *         file with the next number. With --move-includers, the descriptors
 *         and the included files that use the old version use the new one.
 *       <ref> defaults to the merge base with upstream/master or origin/master.
 *
 *   node tools/scripts/update-revisions.js --restore <commit> <descriptor> [--number <n>]
 *       Restores the revision that was the newest one at <commit>. An auditor
 *       uses it when the descriptor changed after the review. The numbers
 *       follow the age of the revisions: the file gets the number directly
 *       below the newest revision, or <n>, and the newer files move up by one.
 *
 *   node tools/scripts/update-revisions.js --fix <file> <descriptor>
 *       Adds <file> as a correction for an old schema MAJOR. Write its
 *       "includes" key as it must be in the entity folder.
 *
 * <descriptor> is the path of a file of the descriptor. The number and the
 * hash are optional: registry/1inch/calldata-AggregationRouterV6.json.
 */

const fs = require('fs');
const path = require('path');
const { allRevisions, canonicalize, descriptorHash, loadRegistry, revisionPath, schemaMajor, targetOf } = require('./lib/registry-model.js');
const {
  attestedHashes,
  extractTree,
  git,
  highestNumber,
  includeChain,
  loadRegistryAt,
  reasonToStay,
  renamedDescriptors,
} = require('./lib/revisions.js');
const { listRevisions, newestRevisions, parseDescriptorPath, parseIncludedPath } = require('../../.github/scripts/descriptor-files.js');
const { resolveDescriptor } = require('../../.github/scripts/resolve-erc7730-includes.js');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ALIAS = /(?:^|\/)erc7730-v(\d+)\.schema\.json$/;

const abs = (file) => path.join(REPO_ROOT, file);
const read = (file, root = REPO_ROOT) => fs.readFileSync(path.join(root, file), 'utf8');
const say = (message) => process.stdout.write(`${message}\n`);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function write(file, text) {
  fs.mkdirSync(path.dirname(abs(file)), { recursive: true });
  fs.writeFileSync(abs(file), text);
}

function move(from, to) {
  if (from === to) return;
  if (fs.existsSync(abs(to))) fail(`${to} is already there, so ${from} cannot get this name.`);
  fs.renameSync(abs(from), abs(to));
  say(`Renamed ${from} to ${path.posix.basename(to)}`);
}

/** Replaces the value of a top-level string key, and keeps the layout of the file. */
function setKey(text, key, value) {
  const escaped = key.replace(/\$/g, '\\$');
  const out = text.replace(new RegExp(`("${escaped}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`), (_, start) => start + JSON.stringify(value));
  if (JSON.parse(out)[key] !== value) throw new Error(`cannot set the "${key}" key.`);
  return out;
}

function relativeTo(file, target) {
  const ref = path.posix.relative(path.posix.dirname(file), target);
  return ref.startsWith('.') ? ref : `./${ref}`;
}

/** New content names an exact schema version and a version of the included file. */
function completeKeys(file, text) {
  const doc = JSON.parse(text);
  const alias = ALIAS.exec(doc.$schema ?? '');
  const schema = alias && `specs/erc7730-v${alias[1]}.0.0.schema.json`;
  if (schema && fs.existsSync(abs(schema))) text = setKey(text, '$schema', relativeTo(file, schema));
  if (typeof doc.includes === 'string') {
    const target = targetOf(file, doc.includes);
    const parsed = parseIncludedPath(target);
    if (parsed && !parsed.numbered && !fs.existsSync(abs(target))) {
      const newest = newestVersion(parsed.key);
      if (newest) text = setKey(text, 'includes', relativeTo(file, newest.path));
    }
  }
  return text;
}

function includedFiles() {
  return [...loadRegistry(REPO_ROOT).included.values()];
}

function newestVersion(key) {
  return includedFiles()
    .filter((file) => file.key === key && file.numbered)
    .sort((a, b) => b.number - a.number)[0];
}

function defaultBase() {
  for (const ref of ['upstream/master', 'origin/master']) {
    try {
      git(['rev-parse', '--verify', '--quiet', ref], REPO_ROOT);
    } catch {
      continue;
    }
    try {
      return git(['merge-base', 'HEAD', ref], REPO_ROOT).trim();
    } catch {
      return ref; // A shallow clone has no merge base.
    }
  }
  return fail('No base found. Pass one with --base <ref>.');
}

/** The descriptor ID of a path with or without the number and the hash. */
function idOf(file) {
  const rel = path.relative(REPO_ROOT, path.resolve(file)).split(path.sep).join('/');
  const parsed = parseDescriptorPath(rel) ?? parseDescriptorPath(`${rel}.json`);
  return parsed?.id ?? fail(`${file} is not the path of a descriptor: registry/<entity>/<descriptor name>.json`);
}

/**
 * Gives changed included files a new version. Returns a map from the newest
 * path in the base to the new path, also for a version of an earlier run.
 */
function updateIncludedFiles(base) {
  for (const file of includedFiles()) {
    if (!file.numbered) {
      const to = `${file.key}.${(newestVersion(file.key)?.number ?? 0) + 1}.json`;
      write(file.path, completeKeys(file.path, read(file.path)));
      move(file.path, to);
      continue;
    }
    const before = base.included.get(file.path);
    if (!before || canonicalize(before.content) === canonicalize(file.content)) continue;
    const to = `${file.key}.${newestVersion(file.key).number + 1}.json`;
    write(to, completeKeys(to, read(file.path)));
    write(file.path, read(file.path, base.root));
    say(`Wrote your change to ${to} and restored ${file.path}`);
  }
  const moved = new Map();
  for (const file of base.included.values()) {
    const newest = newestVersion(file.key);
    if (newest && newest.number > file.number && !base.included.has(newest.path)) moved.set(file.path, newest.path);
  }
  return moved;
}

/** Points the files that include an old version to the new version. */
function moveIncluders(base, moved) {
  const queue = [...moved];
  while (queue.length) {
    const [from, to] = queue.shift();
    const registry = loadRegistry(REPO_ROOT);
    for (const file of registry.included.values()) {
      if (typeof file.content.includes !== 'string' || targetOf(file.path, file.content.includes) !== from) continue;
      if (newestVersion(file.key).path !== file.path) continue;
      const text = setKey(read(file.path), 'includes', relativeTo(file.path, to));
      if (!base.included.has(file.path)) {
        write(file.path, text);
        continue;
      }
      const next = `${file.key}.${file.number + 1}.json`;
      write(next, text);
      say(`Wrote ${next}, which includes ${to}`);
      queue.push([file.path, next]);
    }
    for (const { newest } of registry.descriptors.values()) {
      if (typeof newest.includes !== 'string' || targetOf(newest.path, newest.includes) !== from) continue;
      write(newest.path, setKey(read(newest.path), 'includes', relativeTo(newest.path, to)));
    }
  }
}

function updateDescriptor(id, descriptor, before, attested) {
  const isNew = (revision) => !before?.revisions.some((other) => other.hash === revision.hash);
  const [{ major }] = descriptor.revisions;
  // The change of the author is the file without a number. If a different
  // pull request used the same number, it is the file that the base lacks.
  const newest = descriptor.revisions
    .filter((revision) => revision.major === major)
    .sort((a, b) => Number(a.numbered) - Number(b.numbered) || b.number - a.number || Number(isNew(b)) - Number(isNew(a)))[0];

  for (const revision of descriptor.revisions) {
    if (revision === newest || revision.hash === (revision.numbered ? revision.path.split('.').at(-2) : null)) continue;
    fail(
      `${revision.path} is an old revision, and its content does not agree with its name. The content of an old revision cannot change. ` +
        'Restore the file with git. For a correction of an old schema MAJOR, use --fix.',
    );
  }

  let text = read(newest.path);
  let { hash } = newest;
  if (isNew(newest)) {
    text = completeKeys(newest.path, text);
    write(newest.path, text);
    hash = descriptorHash(resolveDescriptor(abs(newest.path)));
  }

  // The files that stay, without the newest revision.
  const others = descriptor.revisions.filter((revision) => revision !== newest && revision.hash !== hash);
  const restore = [];
  for (const revision of before?.revisions ?? []) {
    if (revision.hash === hash) continue;
    const reason = reasonToStay(before, revision, attested, major);
    const present = others.find((other) => other.hash === revision.hash);
    if (reason && !present) {
      restore.push({ revision, reason });
      others.push(revision);
    } else if (!reason && present) {
      fs.rmSync(abs(present.path));
      others.splice(others.indexOf(present), 1);
      say(`Deleted ${present.path}, which has no attestation`);
    }
  }

  let number;
  const known = before?.revisions.find((revision) => revision.hash === hash);
  const highest = highestNumber(others);
  if (known && known === before.newest) {
    // A late attestation in this pull request can have moved the number up.
    number = descriptor.revisions.find((revision) => revision.path.endsWith(`.${hash}.json`))?.number ?? known.number;
  } else if (known) {
    number = highest > known.number ? highest + 1 : known.number;
  } else if (!before || others.some((revision) => revision.hash === before.newest.hash)) {
    number = highest + 1;
  } else {
    number = Math.max(before.newest.number, highestNumber(others.filter((revision) => revision.major === major)) + 1);
    while (others.some((revision) => revision.number === number)) number += 1;
  }

  const to = revisionPath(id, number, hash);
  if (newest.path !== to) {
    fs.rmSync(abs(newest.path));
    for (const copy of descriptor.revisions) if (copy !== newest && copy.hash === hash) fs.rmSync(abs(copy.path), { force: true });
    write(to, text);
    say(`Renamed ${newest.path} to ${path.posix.basename(to)}`);
  }
  for (const { revision, reason } of restore) {
    const file = revisionPath(id, revision.number, revision.hash);
    write(file, revision.text);
    say(`Restored ${file}, because ${reason}`);
  }
}

function updateAll(baseRef, withIncluders) {
  const base = loadRegistryAt(baseRef, REPO_ROOT);
  try {
    for (const revision of allRevisions(base)) {
      // A revision from before the numbers goes back fully resolved.
      revision.text = revision.numbered ? read(revision.path, base.root) : `${JSON.stringify(revision.resolved, null, 2)}\n`;
    }
    const moved = updateIncludedFiles(base);
    if (withIncluders) {
      moveIncluders(base, moved);
    } else if (moved.size) {
      const registry = loadRegistry(REPO_ROOT);
      const users = [...registry.descriptors.values()].filter(({ newest }) =>
        includeChain(registry, newest.path, newest.includes).some((file) => moved.has(file)),
      );
      if (users.length) {
        say(`${users.length} descriptor(s) still use the old version. Change their "includes" key, or run the script with --move-includers.`);
      }
    }

    // The keys of new files can name an included file that has a number now.
    for (const { path: file, numbered } of listRevisions(REPO_ROOT)) {
      if (!numbered) write(file, completeKeys(file, read(file)));
    }
    const head = loadRegistry(REPO_ROOT);
    for (const { file, message } of head.errors) {
      if (!parseDescriptorPath(file) || !/descriptor hash/.test(message)) fail(`${file}: ${message}`);
    }
    const attested = attestedHashes(base, head);
    const oldIds = new Map([...renamedDescriptors(base, head)].map(([from, to]) => [to, from]));
    for (const [id, descriptor] of head.descriptors) {
      updateDescriptor(id, descriptor, base.descriptors.get(oldIds.get(id) ?? id), attested);
    }
    say('All names are correct.');
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true });
  }
}

function currentDescriptor(file) {
  const id = idOf(file);
  const head = loadRegistry(REPO_ROOT);
  const descriptor = head.descriptors.get(id);
  if (!descriptor) fail(`The working tree has no descriptor ${id}.`);
  const problem = head.errors.find((error) => descriptor.revisions.some((revision) => revision.path === error.file));
  if (problem) fail(`${problem.file}: ${problem.message}`);
  return { id, head, descriptor };
}

function restoreRevision(ref, file, wanted) {
  const { id, head, descriptor } = currentDescriptor(file);
  const root = extractTree(ref, ['registry', 'ercs'], REPO_ROOT);
  try {
    const revision = newestRevisions(root).get(id);
    if (!revision) fail(`The commit ${ref} has no descriptor ${id}.`);
    const resolved = resolveDescriptor(path.join(root, revision.path));
    const hash = descriptorHash(resolved);
    const known = descriptor.revisions.find((other) => other.hash === hash);
    if (known) fail(`${known.path} already has this revision.`);

    const number = wanted ?? descriptor.newest.number;
    const highest = highestNumber(descriptor.revisions);
    if (!Number.isInteger(number) || number < 1 || number > highest) fail(`--number must be 1 to ${highest}.`);
    for (const other of [...descriptor.revisions].sort((a, b) => b.number - a.number)) {
      if (other.number >= number) move(other.path, revisionPath(id, other.number + 1, other.hash));
    }

    const to = revisionPath(id, number, hash);
    if (revision.numbered) {
      const old = loadRegistry(root, { legacy: true });
      for (const included of includeChain(old, revision.path, JSON.parse(read(revision.path, root)).includes)) {
        if (head.included.has(included)) continue;
        write(included, read(included, root));
        say(`Restored ${included}`);
      }
      write(to, read(revision.path, root));
    } else {
      write(to, `${JSON.stringify(resolved, null, 2)}\n`);
    }
    say(`Restored ${to}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function addFix(source, file) {
  const { id, descriptor } = currentDescriptor(file);
  const text = fs.readFileSync(source, 'utf8');
  const temporary = `registry/${id.split('/')[0]}/.fix-${process.pid}.json`;
  let resolved;
  try {
    write(temporary, completeKeys(temporary, text));
    resolved = resolveDescriptor(abs(temporary));
    const major = schemaMajor(resolved);
    if (Number(major) >= Number(descriptor.newest.major)) {
      throw new Error(`A correction has a lower schema MAJOR than the newest revision, but it has MAJOR ${major}. To change the newest revision, edit ${descriptor.newest.path}.`);
    }
    const to = revisionPath(id, highestNumber(descriptor.revisions) + 1, descriptorHash(resolved));
    fs.renameSync(abs(temporary), abs(to));
    say(`Wrote ${to}`);
  } catch (error) {
    fs.rmSync(abs(temporary), { force: true });
    fail(error.message);
  }
}

function main() {
  const args = process.argv.slice(2);
  const usage = () => fail('Usage: update-revisions.js [--base <ref>] [--move-includers] | --restore <commit> <descriptor> [--number <n>] | --fix <file> <descriptor>');
  const take = (name) => {
    const at = args.indexOf(name);
    if (at === -1) return undefined;
    const [, value] = args.splice(at, 2);
    return value ?? usage();
  };

  if (args[0] === '--restore') {
    const number = take('--number');
    if (args.length !== 3) usage();
    return restoreRevision(args[1], args[2], number === undefined ? undefined : Number(number));
  }
  if (args[0] === '--fix') {
    if (args.length !== 3) usage();
    return addFix(args[1], args[2]);
  }
  const base = take('--base');
  const withIncluders = args[0] === '--move-includers';
  if (args.length > (withIncluders ? 1 : 0)) usage();
  return updateAll(base ?? defaultBase(), withIncluders);
}

main();
