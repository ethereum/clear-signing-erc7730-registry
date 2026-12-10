#!/usr/bin/env node
/**
 * Writes history files: fully resolved copies of old descriptor revisions.
 *
 * A history file keeps an old revision available to wallets after the
 * descriptor changed. Its name is
 *   history/<entity>/<descriptor name>.<number>.<descriptor hash>.json
 * and it is never changed again.
 *
 * Usage:
 *   node tools/scripts/save-history.js [--base <ref>]
 *       Saves the old revision of each descriptor that the working tree
 *       changes against <ref>, if that revision has an attestation or is the
 *       last of its schema MAJOR. Run it before you commit such a change.
 *       <ref> defaults to the merge base with upstream/master or origin/master.
 *
 *   node tools/scripts/save-history.js --revision <ref> <descriptor> [--number <n>]
 *       Saves the content that <descriptor> had at the commit <ref>. An
 *       auditor uses it when the descriptor changed after the review: the
 *       pull request then has the attestation and this history file.
 *       The history numbers follow the age of the revisions. If the
 *       revision is older than a history file that is already there, pass
 *       the number of the oldest such file with --number. The new file gets
 *       that number, and the newer files move up by one.
 *
 *   node tools/scripts/save-history.js --file <file> <descriptor>
 *       Saves <file> as a history file of <descriptor>. Use it for a
 *       correction of an old schema MAJOR. <file> must be fully resolved.
 *
 * <descriptor> is the path of the editable file, for example
 * registry/1inch/calldata-AggregationRouterV6.json.
 */

const fs = require('fs');
const path = require('path');
const { descriptorHash, descriptorId, lastHistoryNumber, loadRegistry } = require('./lib/registry-model.js');
const { extractTree, git, loadRegistryAt, requiredHistory, writeHistoryFile } = require('./lib/history.js');
const { resolveDescriptor } = require('../../.github/scripts/resolve-erc7730-includes.js');

const REPO_ROOT = path.resolve(__dirname, '../..');

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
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

function editableDescriptor(head, descriptorPath) {
  const id = descriptorId(path.relative(REPO_ROOT, path.resolve(descriptorPath)).split(path.sep).join('/'));
  if (!head.descriptors.has(id)) fail(`registry/${id}.json is not a descriptor in the working tree.`);
  return id;
}

function saveOne(head, id, resolved, number) {
  if (resolved.includes !== undefined) fail('The revision is not fully resolved: it has an "includes" key.');
  const hash = descriptorHash(resolved);
  if (head.descriptors.get(id).hash === hash) {
    fail(`This is the current content of registry/${id}.json. Only an old revision goes into history/.`);
  }
  const existing = head.history.find((h) => h.hash === hash);
  if (existing) fail(`${existing.path} already has this revision.`);
  let file;
  try {
    file = writeHistoryFile(REPO_ROOT, head, id, hash, resolved, number);
  } catch (error) {
    fail(error.message);
  }
  process.stdout.write(`Wrote ${file}\n`);
  if (number !== undefined && number <= lastHistoryNumber(head, id)) {
    process.stdout.write(`The history files from number ${number} on moved up by one.\n`);
  }
}

function main() {
  const args = process.argv.slice(2);
  let number;
  const at = args.indexOf('--number');
  if (at !== -1) {
    number = Number(args[at + 1]);
    args.splice(at, 2);
  }
  const head = loadRegistry(REPO_ROOT);

  if (args[0] === '--revision' || args[0] === '--file') {
    if (args.length !== 3) fail(`Usage: save-history.js ${args[0]} <${args[0].slice(2) === 'file' ? 'file' : 'ref'}> <descriptor>`);
    const id = editableDescriptor(head, args[2]);
    if (args[0] === '--file') return saveOne(head, id, JSON.parse(fs.readFileSync(args[1], 'utf8')), number);

    // Includes can point to ercs/ and to other entity folders.
    const root = extractTree(args[1], ['registry', 'ercs'], REPO_ROOT);
    try {
      const file = path.join(root, `registry/${id}.json`);
      if (!fs.existsSync(file)) fail(`registry/${id}.json does not exist at ${args[1]}.`);
      return saveOne(head, id, resolveDescriptor(file), number);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  const baseRef = args[0] === '--base' ? args[1] : defaultBase();
  if (!baseRef || (args.length && args[0] !== '--base')) fail('Usage: save-history.js [--base <ref>]');
  const base = loadRegistryAt(baseRef, REPO_ROOT);
  try {
    const required = requiredHistory(base, head);
    for (const { id, hash, resolved, reason } of required) {
      const file = writeHistoryFile(REPO_ROOT, head, id, hash, resolved);
      head.history.push({ id, number: Number(/\.(\d+)\.0x[0-9a-f]{64}\.json$/.exec(file)[1]), hash });
      process.stdout.write(`Wrote ${file} (${reason})\n`);
    }
    if (!required.length) process.stdout.write('No old revision must be saved.\n');
  } finally {
    fs.rmSync(base.root, { recursive: true, force: true });
  }
}

main();
