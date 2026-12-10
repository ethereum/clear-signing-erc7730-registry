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
const { buildIndex, descriptorHash, historyPath, lastHistoryNumber, loadRegistry } = require('./registry-model.js');
const { resolveDescriptor } = require('../../../.github/scripts/resolve-erc7730-includes.js');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Extracts the given folders of one commit into a new temporary folder and
 * returns its path. A folder that the commit does not have is left out.
 */
function extractTree(ref, folders, repo) {
  try {
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo);
  } catch {
    throw new Error(`"${ref}" is not a commit in this repository.`);
  }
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
  // Descriptors include files from ercs/, so the tree needs that folder.
  const root = extractTree(ref, ['registry', 'history', 'ercs'], repo);
  return loadRegistry(root);
}

function attestedHashes(...registries) {
  return new Set(registries.flatMap((registry) => registry.attestations.map((a) => a.hash)));
}

/**
 * Descriptors that `head` has under a new name: the old ID is gone, and a
 * descriptor that `base` did not have supplies one of its context keys.
 * Returns a map from the old ID to the new ID.
 */
function renamedDescriptors(base, head) {
  const byContext = new Map();
  for (const [id, descriptor] of head.descriptors) {
    if (base.descriptors.has(id)) continue;
    for (const key of descriptor.contexts) byContext.set(key, id);
  }
  const renamed = new Map();
  for (const [id, descriptor] of base.descriptors) {
    if (head.descriptors.has(id)) continue;
    const target = descriptor.contexts.map((key) => byContext.get(key)).find(Boolean);
    if (target) renamed.set(id, target);
  }
  return renamed;
}

/**
 * Old revisions that the change from `base` to `head` must save: a changed
 * descriptor whose old revision has an attestation, or is the last revision
 * of its schema MAJOR. A rename with a change is a change. A hash that
 * already has a history file needs no second one.
 */
function requiredHistory(base, head) {
  const attested = attestedHashes(base, head);
  const saved = new Set(head.history.map((h) => h.hash));
  const renamed = renamedDescriptors(base, head);
  const required = [];
  for (const [baseId, before] of base.descriptors) {
    const id = renamed.get(baseId) ?? baseId;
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

/**
 * Writes one fully resolved revision as a history file of a descriptor.
 * Without `number`, the file gets the next number. With `number`, the file
 * gets that position, and each history file from that number on moves up by
 * one. Returns the path of the new file.
 */
function writeHistoryFile(root, registry, id, hash, resolved, number) {
  const last = lastHistoryNumber(registry, id);
  const position = number ?? last + 1;
  if (!Number.isInteger(position) || position < 1 || position > last + 1) {
    throw new Error(`The number must be from 1 to ${last + 1}.`);
  }
  const moved = registry.history.filter((h) => h.id === id && h.number >= position).sort((a, b) => b.number - a.number);
  for (const entry of moved) {
    fs.renameSync(path.join(root, entry.path), path.join(root, historyPath(id, entry.number + 1, entry.hash)));
  }
  const file = historyPath(id, position, hash);
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), `${JSON.stringify(resolved, null, 2)}\n`);
  return file;
}

/**
 * Verifies the history/ folder of `head` against
 * `base`. Returns { errors, fixFiles, lateFiles }: fixFiles are the
 * corrections for an old schema MAJOR, which the caller validates against
 * their schema. lateFiles are the revisions that come with a late
 * attestation, which verifyLateFiles() compares with the git history.
 */
function checkHistory(base, head) {
  const errors = [];
  const fixFiles = [];
  const lateFiles = [];
  const error = (file, message) => errors.push({ file, message });

  for (const { id, hash, reason } of requiredHistory(base, head)) {
    error(
      `registry/${id}.json`,
      `This pull request changes the descriptor, and the old revision ${hash} must stay available because ${reason}. ` +
        'Run `node tools/scripts/save-history.js` and commit the new file under history/.',
    );
  }

  // An attestation stays as long as its descriptor exists.
  const renamedIds = renamedDescriptors(base, head);
  const headAttestations = new Set(head.attestations.map((a) => `${a.hash}:${a.signer}`));
  for (const attestation of base.attestations) {
    if (headAttestations.has(`${attestation.hash}:${attestation.signer}`)) continue;
    const baseId = `${attestation.entity}/${attestation.name}`;
    const id = renamedIds.get(baseId) ?? baseId;
    if (!head.descriptors.has(id)) continue;
    error(
      `registry/${id}.json`,
      `This pull request deletes or changes the attestation ${attestation.path}. An attestation stays in the registry when its descriptor changes. ` +
        'Restore the file. If the descriptor changed, run `node tools/scripts/save-history.js` to keep the attested revision.',
    );
  }

  const attested = attestedHashes(head);
  const numbersOf = (id) => head.history.filter((h) => h.id === id).map((h) => h.number);

  // A history file stays as long as its descriptor exists. Its content never
  // changes. Its number can go up when a pull request puts an older revision
  // below it, but the order of the files stays.
  const kept = new Map();
  const lastKept = new Map();
  for (const entry of [...base.history].sort((a, b) => a.id.localeCompare(b.id) || a.number - b.number)) {
    const id = renamedIds.get(entry.id) ?? entry.id;
    if (!head.descriptors.has(id)) continue;
    const now = head.history.find((h) => h.id === id && h.hash === entry.hash);
    if (!now) {
      // A file that is still at its old path is reported by loadRegistry or buildIndex.
      if (!fs.existsSync(path.join(head.root, entry.path))) {
        error(
          `registry/${id}.json`,
          `This pull request deletes the history file ${entry.path}. A history file stays as long as its descriptor exists. ` +
            'If the descriptor has a new name, give the history file the new name too.',
        );
      }
      continue;
    }
    kept.set(now.path, entry);
    const before = fs.readFileSync(path.join(base.root, entry.path));
    const after = fs.readFileSync(path.join(head.root, now.path));
    if (!before.equals(after)) error(now.path, 'The content of a history file never changes. This pull request changes it.');
    if (now.number < entry.number) {
      error(now.path, `The number of a history file can only go up. It was ${entry.number}.`);
    }
    if (lastKept.has(id) && now.number <= lastKept.get(id)) {
      error(now.path, 'The order of the history files that were there before cannot change.');
    }
    lastKept.set(id, now.number);
  }

  // The numbers of a descriptor are 1 to n.
  for (const id of new Set(head.history.map((h) => h.id))) {
    const numbers = numbersOf(id).sort((a, b) => a - b);
    const gap = numbers.findIndex((number, at) => number !== at + 1);
    if (gap !== -1 && new Set(numbers).size === numbers.length) {
      const file = head.history.find((h) => h.id === id && h.number === numbers[gap]).path;
      error(file, `The history numbers of a descriptor have no gap. The number ${gap + 1} is missing.`);
    }
  }

  const added = head.history.filter((entry) => !kept.has(entry.path));
  for (const entry of added) {
    const descriptor = head.descriptors.get(entry.id);
    if (!descriptor) continue; // buildIndex reports a history file without a descriptor.

    if (entry.hash === descriptor.hash) {
      error(entry.path, `This is the current content of ${descriptor.path}. Only an old revision goes into history/.`);
      continue;
    }

    const baseId = [...renamedIds].find(([, to]) => to === entry.id)?.[0] ?? entry.id;
    const before = base.descriptors.get(baseId);
    const isOldRevision =
      before && before.hash === entry.hash && (attested.has(entry.hash) || before.major !== descriptor.major);
    const contexts = new Set(descriptor.contexts);
    const isLateAttestation = attested.has(entry.hash) && entry.contexts.some((key) => contexts.has(key));
    const isFix = Number(entry.major) < Number(descriptor.major);

    if (isOldRevision) {
      // It was the current revision until this pull request, so it is the newest history file.
      const highest = Math.max(...numbersOf(entry.id));
      if (entry.number !== highest) {
        error(entry.path, `This is the revision that this pull request replaces, so it gets the highest number ${highest}.`);
      }
      continue;
    }
    // A file for an old schema MAJOR gets these checks also when it has an
    // attestation, because each person can sign one.
    if (isFix) {
      const outside = entry.contexts.filter((key) => !contexts.has(key));
      if (outside.length) {
        error(
          entry.path,
          `A correction for an old schema MAJOR can only have contexts of ${descriptor.path}. ` +
            `These are not there: ${outside.join(', ')}`,
        );
      }
      // It becomes the newest revision of its schema MAJOR.
      const newer = [...kept].some(([file, before]) => {
        const now = head.history.find((h) => h.path === file);
        return now.id === entry.id && before.major === entry.major && now.number > entry.number;
      });
      if (newer) {
        error(entry.path, `A correction is the newest revision of schema MAJOR ${entry.major}, so its number must be higher than the numbers of the other history files of that MAJOR.`);
      }
      fixFiles.push(entry.path);
      continue;
    }
    if (isLateAttestation) {
      lateFiles.push(entry.path);
      continue;
    }
    error(
      entry.path,
      'A pull request can add a history file in three cases only: (1) it is the old revision of a descriptor ' +
        'that this pull request changes, and that revision has an attestation or is the last of its schema MAJOR; ' +
        '(2) it is a correction for a schema MAJOR lower than the one of the descriptor; ' +
        '(3) it has an attestation, and it shares a context with the descriptor. ' +
        'This file fits none of them.',
    );
  }

  return { errors: [...buildIndex(head).errors, ...errors], fixFiles, lateFiles };
}

function isShallow(repo) {
  return git(['rev-parse', '--is-shallow-repository'], repo).trim() === 'true';
}

/**
 * Finds, for each wanted hash, the newest commit of `ref` in which a
 * descriptor of the entity folder had that hash. Returns a map from the hash
 * to the position of the commit: 0 is the newest commit.
 */
function lastCurrentCommits(repo, ref, entity, wanted) {
  const found = new Map();
  const commits = git(['log', '--first-parent', '--format=%H', ref, '--', `registry/${entity}`, 'ercs'], repo)
    .split('\n')
    .filter(Boolean);
  const hashesAt = (commit, folders) => {
    const root = extractTree(commit, folders, repo);
    try {
      const hashes = [];
      let complete = true;
      const folder = path.join(root, 'registry', entity);
      // The entity folder is not in each commit that changed ercs/.
      const files = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : [];
      for (const entry of files) {
        if (!entry.isFile() || !/^(calldata|eip712)-.*\.json$/.test(entry.name)) continue;
        try {
          hashes.push(descriptorHash(resolveDescriptor(path.join(root, 'registry', entity, entry.name))));
        } catch {
          complete = false;
        }
      }
      return { hashes, complete };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  for (const [position, commit] of commits.entries()) {
    if (found.size === wanted.size) break;
    let result = hashesAt(commit, [`registry/${entity}`, 'ercs']);
    // An include can point to a different entity folder.
    if (!result.complete) result = hashesAt(commit, ['registry', 'ercs']);
    for (const hash of result.hashes) {
      if (wanted.has(hash) && !found.has(hash)) found.set(hash, { position, commit });
    }
  }
  return found;
}

/**
 * Compares the late history files with the git history of `ref`: the
 * revision was the content of the descriptor at some time, and its number
 * agrees with its age. Needs the full history of `ref`.
 */
function verifyLateFiles(repo, ref, head, lateFiles) {
  const errors = [];
  const late = new Set(lateFiles);
  const ids = new Set(head.history.filter((h) => late.has(h.path)).map((h) => h.id));
  for (const id of ids) {
    const entries = head.history.filter((h) => h.id === id).sort((a, b) => a.number - b.number);
    const found = lastCurrentCommits(repo, ref, id.split('/')[0], new Set(entries.map((h) => h.hash)));
    for (const entry of entries) {
      if (!late.has(entry.path)) continue;
      const own = found.get(entry.hash);
      if (!own) {
        errors.push({
          file: entry.path,
          message: `No commit on the base branch has a descriptor with this hash in registry/${id.split('/')[0]}/. A history file for a late attestation must be a revision that was in the registry.`,
        });
        continue;
      }
      // A higher position is an older commit.
      const wrong = entries.find((other) => {
        const theirs = found.get(other.hash);
        if (!theirs || other === entry || theirs.position === own.position) return false;
        return other.number < entry.number ? theirs.position < own.position : theirs.position > own.position;
      });
      if (wrong) {
        const older = wrong.number < entry.number;
        errors.push({
          file: entry.path,
          message:
            `The history numbers follow the age of the revisions. This revision was last in the registry at commit ${own.commit.slice(0, 8)}, ` +
            `which is ${older ? 'older' : 'newer'} than commit ${found.get(wrong.hash).commit.slice(0, 8)} of ${wrong.path}. ` +
            `Its number must be ${older ? 'lower' : 'higher'} than ${wrong.number}. Use the --number option of tools/scripts/save-history.js.`,
        });
      }
    }
  }
  return errors;
}

module.exports = { isShallow, verifyLateFiles, checkHistory, extractTree, git, loadRegistryAt, requiredHistory, writeHistoryFile };
