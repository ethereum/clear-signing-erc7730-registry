/**
 * Rules for the history/ folder: which old revisions a change must save, and
 * which history files a pull request can add.
 *
 * save-history.js uses this file to write the history files, and
 * .github/scripts/check-history.js uses it to verify them. Both compare the
 * working tree with a base commit, so they come to the same result.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildIndex, historyPath, lastHistoryNumber, loadRegistry } = require('./registry-model.js');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Extracts the given folders of one commit into a new temporary folder and
 * returns its path. A folder that the commit does not have is left out.
 */
function extractTree(ref, folders, repo) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-base-'));
  const present = folders.filter((folder) => {
    try {
      return git(['ls-tree', '-d', '--name-only', ref, '--', folder], repo).trim() !== '';
    } catch {
      return false;
    }
  });
  if (present.length) {
    const tar = execFileSync('git', ['archive', '--format=tar', ref, '--', ...present], {
      cwd: repo,
      maxBuffer: 1 << 30,
    });
    execFileSync('tar', ['-x', '-C', root], { input: tar });
  }
  return root;
}

/** Loads the registry state of one commit. The caller removes `root` after use. */
function loadRegistryAt(ref, repo) {
  const root = extractTree(ref, ['registry', 'history'], repo);
  return loadRegistry(root);
}

function attestedHashes(...registries) {
  return new Set(registries.flatMap((registry) => registry.attestations.map((a) => a.hash)));
}

/**
 * Old revisions that the change from `base` to `head` must save: a changed
 * descriptor whose old revision has an attestation, or is the last revision
 * of its schema MAJOR. A hash that already has a history file needs no second
 * one.
 */
function requiredHistory(base, head) {
  const attested = attestedHashes(base, head);
  const saved = new Set(head.history.map((h) => h.hash));
  const required = [];
  for (const [id, before] of base.descriptors) {
    const after = head.descriptors.get(id);
    if (!after || after.hash === before.hash || saved.has(before.hash)) continue;
    const reason = attested.has(before.hash)
      ? 'it has an attestation'
      : before.major !== after.major
        ? `it is the last revision of schema MAJOR ${before.major}`
        : null;
    if (reason) required.push({ id, hash: before.hash, resolved: before.resolved, reason });
  }
  return required;
}

/** Writes one fully resolved revision as the next history file of a descriptor. */
function writeHistoryFile(root, registry, id, hash, resolved) {
  const file = historyPath(id, lastHistoryNumber(registry, id) + 1, hash);
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), `${JSON.stringify(resolved, null, 2)}\n`);
  return file;
}

/**
 * Verifies the history/ folder and the attestation names of `head` against
 * `base`. Returns { errors, fixFiles }: fixFiles are the corrections for an
 * old schema MAJOR, which the caller validates against their schema.
 */
function checkHistory(base, head) {
  const errors = [];
  const fixFiles = [];
  const error = (file, message) => errors.push({ file, message });

  for (const { id, hash, reason } of requiredHistory(base, head)) {
    error(
      `registry/${id}.json`,
      `This pull request changes the descriptor, and the old revision ${hash} must stay available because ${reason}. ` +
        'Run `node tools/scripts/save-history.js` and commit the new file under history/.',
    );
  }

  const baseHistory = new Map(base.history.map((h) => [h.path, h]));
  const baseHistoryByHash = new Map(base.history.map((h) => [h.hash, h]));
  const headHistory = new Map(head.history.map((h) => [h.path, h]));
  const attested = attestedHashes(head);

  for (const [file, entry] of baseHistory) {
    if (headHistory.has(file)) {
      const before = fs.readFileSync(path.join(base.root, file));
      const after = fs.readFileSync(path.join(head.root, file));
      if (!before.equals(after)) error(file, 'A history file is immutable. This pull request changes it.');
    } else if (fs.existsSync(path.join(head.root, file))) {
      // Still there, but no longer valid. loadRegistry reports the reason.
    } else if (head.descriptors.has(entry.id)) {
      error(file, `A history file is immutable. This pull request deletes it, but registry/${entry.id}.json still exists.`);
    }
  }

  const expectedNumber = new Map();
  const added = [...headHistory.values()]
    .filter((entry) => !baseHistory.has(entry.path))
    .sort((a, b) => a.id.localeCompare(b.id) || a.number - b.number);

  for (const entry of added) {
    const descriptor = head.descriptors.get(entry.id);
    if (!descriptor) continue; // buildIndex reports a history file without a descriptor.

    // A renamed descriptor keeps its history: same content, same number.
    const renamed = baseHistoryByHash.get(entry.hash);
    if (renamed && !head.descriptors.has(renamed.id)) {
      if (renamed.number !== entry.number) {
        error(entry.path, `A renamed history file keeps its number ${renamed.number}.`);
      }
      continue;
    }

    const next = expectedNumber.get(entry.id) ?? lastHistoryNumber(base, entry.id) + 1;
    if (entry.number !== next) {
      error(entry.path, `The next history number of this descriptor is ${next}, but the file has ${entry.number}.`);
    }
    expectedNumber.set(entry.id, Math.max(next, entry.number) + 1);

    if (entry.hash === descriptor.hash) {
      error(entry.path, `This is the current content of ${descriptor.path}. Only an old revision goes into history/.`);
      continue;
    }

    const before = base.descriptors.get(entry.id);
    const isOldRevision =
      before && before.hash === entry.hash && (attested.has(entry.hash) || before.major !== descriptor.major);
    const contexts = new Set(descriptor.contexts);
    const isLateAttestation = attested.has(entry.hash) && entry.contexts.some((key) => contexts.has(key));
    const isFix = Number(entry.major) < Number(descriptor.major);

    if (isOldRevision || isLateAttestation) continue;
    if (isFix) {
      const outside = entry.contexts.filter((key) => !contexts.has(key));
      if (outside.length) {
        error(
          entry.path,
          `A correction for an old schema MAJOR can only have contexts of ${descriptor.path}. ` +
            `These are not there: ${outside.join(', ')}`,
        );
      }
      fixFiles.push(entry.path);
      continue;
    }
    error(
      entry.path,
      'A pull request can add a history file in three cases only: (1) it is the old revision of a descriptor ' +
        'that this pull request changes, and that revision has an attestation or is the last of its schema MAJOR; ' +
        '(2) it is a correction for a schema MAJOR lower than the one of the descriptor; ' +
        '(3) this pull request or an earlier one has an attestation for its hash, and it shares a context with the descriptor. ' +
        'This file fits none of them.',
    );
  }

  const baseAttestations = new Set(base.attestations.map((a) => a.path));
  for (const attestation of head.attestations) {
    if (baseAttestations.has(attestation.path) || attestation.hashStart) continue;
    error(
      attestation.path,
      'The name of a new attestation file must be <descriptor name>.<hash start>.eip155-1-<attester>.json. ' +
        `The hash start of this attestation is ${attestation.hash.slice(0, 10)}.`,
    );
  }

  return { errors: [...buildIndex(head).errors, ...errors], fixFiles };
}

module.exports = { checkHistory, extractTree, git, loadRegistryAt, requiredHistory, writeHistoryFile };
