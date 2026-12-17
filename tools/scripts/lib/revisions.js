/**
 * Rules for the revisions of a descriptor and the versions of an included
 * file: which old files must stay, and which files a pull request can add.
 *
 * update-revisions.js uses this file to write and name the files, and
 * .github/scripts/check-revisions.js uses it to verify them. Both compare the
 * working tree with a base commit, so they come to the same result.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  allRevisions,
  buildIndex,
  canonicalize,
  descriptorHash,
  exactSchemaFile,
  loadRegistry,
  parseIncludedPath,
  targetOf,
} = require('./registry-model.js');
const { resolveDescriptor } = require('../../../.github/scripts/resolve-erc7730-includes.js');
const { newestRevisions } = require('../../../.github/scripts/descriptor-files.js');

const SCRIPT = '`node tools/scripts/update-revisions.js`';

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
  return loadRegistry(extractTree(ref, ['registry', 'ercs'], repo), { legacy: true });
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
  for (const [id, { newest }] of head.descriptors) {
    if (base.descriptors.has(id)) continue;
    for (const key of newest.contexts) byContext.set(key, id);
  }
  const renamed = new Map();
  for (const [id, { newest }] of base.descriptors) {
    if (head.descriptors.has(id)) continue;
    const target = newest.contexts.map((key) => byContext.get(key)).find(Boolean);
    if (target) renamed.set(id, target);
  }
  return renamed;
}

/**
 * Why the file of a base revision must stay when the newest revision has the
 * schema MAJOR `major`, or null if it can go.
 */
function reasonToStay(descriptor, revision, attested, major) {
  if (attested.has(revision.hash)) return 'it has an attestation';
  if (revision !== descriptor.newest) return 'it is an old revision';
  if (revision.major !== major) return `it is the last revision of schema MAJOR ${revision.major}`;
  return null;
}

const highestNumber = (revisions) => revisions.reduce((max, revision) => Math.max(max, revision.number), 0);

/** Paths that a file includes, directly and through other files. */
function includeChain(registry, file, includes) {
  const chain = [];
  while (typeof includes === 'string' && includes !== '') {
    const target = targetOf(file, includes);
    if (chain.includes(target)) break;
    chain.push(target);
    file = target;
    includes = registry.included.get(target)?.content.includes;
  }
  return chain;
}

/** Rules for the revisions of one descriptor. `before` can be undefined. */
function checkDescriptor(before, after, attested, error) {
  const fixes = [];
  const late = [];
  const { newest } = after;
  const inHead = new Map(after.revisions.map((revision) => [revision.hash, revision]));
  const baseRevisions = before?.revisions ?? [];
  const inBase = new Map(baseRevisions.map((revision) => [revision.hash, revision]));
  const highest = highestNumber(baseRevisions);

  for (const revision of baseRevisions) {
    if (inHead.has(revision.hash)) continue;
    const reason = reasonToStay(before, revision, attested, newest.major);
    if (!reason) continue;
    error(
      newest.path,
      `The revision ${revision.path} must stay in the registry because ${reason}. ` +
        `Run ${SCRIPT}, which restores the file and puts your change in a new file.`,
    );
  }

  const contexts = new Set(newest.contexts);
  for (const revision of after.revisions) {
    if (revision === newest || inBase.has(revision.hash)) continue;
    const sameMajor = after.revisions.filter((other) => other !== revision && other.major === revision.major);

    // A file for an old schema MAJOR gets these checks also when it has an
    // attestation, because each person can sign one.
    if (Number(revision.major) < Number(newest.major) && sameMajor.every((other) => other.number < revision.number)) {
      const outside = revision.contexts.filter((key) => !contexts.has(key));
      if (outside.length) {
        error(
          revision.path,
          `A correction for an old schema MAJOR can only have contexts of ${newest.path}. These are not there: ${outside.join(', ')}`,
        );
      }
      if (revision.number <= highest) {
        error(revision.path, `A correction for an old schema MAJOR gets the next number. It must be higher than ${highest}.`);
      }
      fixes.push(revision.path);
      continue;
    }
    if (attested.has(revision.hash) && revision.contexts.some((key) => contexts.has(key))) {
      late.push(revision.path);
      continue;
    }
    error(
      revision.path,
      'A pull request can add a file that is not the newest revision in two cases only: (1) it is a correction for an old ' +
        'schema MAJOR, and it has the highest number of that MAJOR; (2) it has an attestation, and it shares a context with ' +
        'the newest revision. This file fits neither of them.',
    );
  }

  // Files that the pull request puts below a revision can move it up.
  const moves = fixes.length + late.length;
  const checkNumber = (revision, expected, why) => {
    if (revision.number >= expected && revision.number <= expected + moves) return;
    error(revision.path, `The number of this file must be ${expected}${moves ? ` to ${expected + moves}` : ''}: ${why} Run ${SCRIPT}.`);
  };

  const oldNewestStays = before && inHead.has(before.newest.hash);
  const reverted = before && inBase.has(newest.hash) && newest.hash !== before.newest.hash;
  if (oldNewestStays && newest.hash !== before.newest.hash && !reasonToStay(before, before.newest, attested, newest.major)) {
    const { path: file } = inHead.get(before.newest.hash);
    error(file, `This revision has no attestation, and ${newest.path} replaces it. Delete this file. Run ${SCRIPT}.`);
  }
  if (!before) {
    checkNumber(newest, 1, 'the numbers of a new descriptor start at 1.');
  } else if (reverted) {
    const own = inBase.get(newest.hash).number;
    const above = highestNumber(baseRevisions.filter((revision) => revision.hash !== newest.hash && inHead.has(revision.hash)));
    if (above > own) checkNumber(newest, above + 1, 'this old revision is the newest one again, so it gets the next number.');
    else checkNumber(newest, own, 'this old revision is the newest one again, and no file has a higher number.');
  } else if (!inBase.has(newest.hash) && oldNewestStays) {
    checkNumber(newest, highest + 1, 'the old revision stays, so the newest revision gets the next number.');
  } else if (!inBase.has(newest.hash)) {
    checkNumber(newest, before.newest.number, 'the old revision does not stay, so the number does not change.');
  }

  let last = 0;
  for (const revision of [...baseRevisions].sort((a, b) => a.number - b.number)) {
    const now = inHead.get(revision.hash);
    if (!now || (reverted && now === newest)) continue;
    checkNumber(now, revision.number, 'only a revert or a late attestation changes the number of a revision.');
    if (now.number <= last) error(now.path, 'The order of the revisions that were there before cannot change.');
    last = now.number;
  }
  return { fixes, late };
}

/** Rules for the files that descriptors include. */
function checkIncludedFiles(base, head, lateFiles, error) {
  // A late attestation can bring back the files that its revision includes.
  const restored = new Set();
  for (const revision of allRevisions(head)) {
    if (!lateFiles.includes(revision.path)) continue;
    for (const file of includeChain(head, revision.path, revision.includes)) restored.add(file);
  }

  const byKey = (registry) => {
    const groups = new Map();
    for (const file of registry.included.values()) {
      if (!file.numbered) continue;
      if (!groups.has(file.key)) groups.set(file.key, []);
      groups.get(file.key).push(file);
    }
    return groups;
  };
  const baseGroups = byKey(base);

  for (const file of head.included.values()) {
    if (!file.numbered) {
      error(file.path, `The name of an included file must have a number: ${file.key}.1.json. Run ${SCRIPT}.`);
    }
    const before = file.numbered && base.included.get(file.path);
    if (before && canonicalize(before.content) !== canonicalize(file.content)) {
      error(
        file.path,
        'The content of an included file never changes, because old revisions can include it. ' +
          `Run ${SCRIPT}, which restores the file and puts your change in a new file with the next number.`,
      );
    }
  }
  for (const [key, files] of byKey(head)) {
    const highest = highestNumber(baseGroups.get(key) ?? []);
    const added = files.filter((file) => !base.included.has(file.path) && !restored.has(file.path));
    added.sort((a, b) => a.number - b.number);
    added.forEach((file, at) => {
      if (file.number !== highest + 1 + at) error(file.path, `A new version of an included file gets the next number, ${highest + 1 + at}.`);
    });
    if (highest && !files.some((file) => file.number >= highest)) {
      error(
        files[0].path,
        `This pull request deletes the newest version ${key}.${highest}.json, but older versions stay. Keep it, or its number would be used again.`,
      );
    }
  }

  const checkTarget = (file, includes) => {
    if (includes === undefined) return;
    const target = typeof includes === 'string' && !/^[a-z][a-z0-9+.-]*:|^\//i.test(includes) ? targetOf(file, includes) : null;
    if (target && parseIncludedPath(target)?.numbered && head.included.has(target)) return;
    error(
      file,
      `The "includes" key must name a common-* file of an entity folder or a file in ercs/, with its number, but it is ${JSON.stringify(includes)}.`,
    );
  };
  for (const revision of allRevisions(head)) checkTarget(revision.path, revision.includes);
  for (const file of head.included.values()) checkTarget(file.path, file.content.includes);
}

/**
 * The "$schema" key names an exact version. Old revisions are not checked,
 * because their content cannot change.
 */
function checkSchemaVersions(head, error) {
  const check = (file, schema) => {
    const target = exactSchemaFile(file, schema);
    if (target && fs.existsSync(path.join(head.root, target))) return;
    error(
      file,
      `The "$schema" key must name the schema file of an exact version by a relative path, for example "${path.posix.relative(path.posix.dirname(file), 'specs')}/erc7730-v2.0.0.schema.json", but it is ${JSON.stringify(schema)}.`,
    );
  };
  for (const { revisions } of head.descriptors.values()) {
    const majors = new Set();
    for (const revision of revisions) {
      if (majors.has(revision.major)) continue;
      majors.add(revision.major);
      check(revision.path, revision.resolved.$schema);
    }
  }
  for (const file of head.included.values()) check(file.path, file.content.$schema);
}

/**
 * Verifies the descriptors, the included files and the attestations of `head`
 * against `base`. Returns { errors, lateFiles }: lateFiles are the revisions
 * that come with a late attestation, which verifyLateFiles() compares with
 * the git history.
 */
function checkRevisions(base, head) {
  const errors = [];
  const lateFiles = [];
  const error = (file, message) => errors.push({ file, message });

  const attested = attestedHashes(base, head);
  const attestedNow = attestedHashes(head);
  const renamedIds = renamedDescriptors(base, head);
  const oldIds = new Map([...renamedIds].map(([from, to]) => [to, from]));

  for (const [id, after] of head.descriptors) {
    const before = base.descriptors.get(oldIds.get(id) ?? id);
    // Only an attestation that is still there permits a late revision.
    const { late } = checkDescriptor(before, after, attested, error);
    for (const file of late) {
      if (attestedNow.has(after.revisions.find((revision) => revision.path === file).hash)) lateFiles.push(file);
    }
  }

  // An attestation stays as long as its descriptor exists.
  const headAttestations = new Set(head.attestations.map((a) => `${a.hash}:${a.signer}`));
  for (const attestation of base.attestations) {
    if (headAttestations.has(`${attestation.hash}:${attestation.signer}`)) continue;
    const baseId = `${attestation.entity}/${attestation.name}`;
    const descriptor = head.descriptors.get(renamedIds.get(baseId) ?? baseId);
    if (!descriptor) continue;
    error(
      descriptor.newest.path,
      `This pull request deletes or changes the attestation ${attestation.path}. An attestation stays in the registry when its descriptor changes. Restore the file.`,
    );
  }

  checkIncludedFiles(base, head, lateFiles, error);
  checkSchemaVersions(head, error);
  return { errors: [...buildIndex(head).errors, ...errors], lateFiles };
}

function isShallow(repo) {
  return git(['rev-parse', '--is-shallow-repository'], repo).trim() === 'true';
}

/**
 * Finds, for each wanted hash, the newest commit of `ref` in which a
 * descriptor of the entity folder had that hash as its newest revision.
 * Returns a map from the hash to the position of the commit: 0 is the newest
 * commit.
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
      for (const revision of newestRevisions(root).values()) {
        if (revision.entity !== entity) continue;
        try {
          hashes.push(descriptorHash(resolveDescriptor(path.join(root, revision.path))));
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
 * Compares the revisions of a late attestation with the git history of `ref`:
 * the revision was the newest one at some time, and its number agrees with
 * its age. Needs the full history of `ref`.
 */
function verifyLateFiles(repo, ref, head, lateFiles) {
  const errors = [];
  const late = new Set(lateFiles);
  const entities = new Map();
  for (const descriptor of head.descriptors.values()) {
    if (!descriptor.revisions.some((revision) => late.has(revision.path))) continue;
    const { entity } = descriptor.newest;
    if (!entities.has(entity)) entities.set(entity, []);
    entities.get(entity).push(descriptor);
  }
  for (const [entity, descriptors] of entities) {
    // A revision that only this pull request has is in no commit of `ref`.
    const known = descriptors.flatMap((d) => d.revisions).filter((r) => late.has(r.path));
    const others = descriptors.flatMap((d) => d.revisions).filter((r) => !late.has(r.path) && r.numbered);
    const found = lastCurrentCommits(repo, ref, entity, new Set([...known, ...others].map((r) => r.hash)));
    for (const { revisions } of descriptors) {
      for (const revision of revisions) {
        if (!late.has(revision.path)) continue;
        const own = found.get(revision.hash);
        if (!own) {
          errors.push({
            file: revision.path,
            message: `No commit on the base branch has a descriptor with this hash in registry/${entity}/. The revision of a late attestation must be one that was in the registry.`,
          });
          continue;
        }
        // A higher position is an older commit.
        const wrong = revisions.find((other) => {
          const theirs = found.get(other.hash);
          if (!theirs || other === revision || theirs.position === own.position) return false;
          return other.number < revision.number ? theirs.position < own.position : theirs.position > own.position;
        });
        if (wrong) {
          const older = wrong.number < revision.number;
          errors.push({
            file: revision.path,
            message:
              `The numbers follow the age of the revisions. This revision was last the newest one at commit ${own.commit.slice(0, 8)}, ` +
              `which is ${older ? 'older' : 'newer'} than commit ${found.get(wrong.hash).commit.slice(0, 8)} of ${wrong.path}. ` +
              `Its number must be ${older ? 'lower' : 'higher'} than ${wrong.number}. Use the --number option of tools/scripts/update-revisions.js.`,
          });
        }
      }
    }
  }
  return errors;
}

module.exports = {
  attestedHashes,
  checkRevisions,
  extractTree,
  git,
  highestNumber,
  includeChain,
  isShallow,
  loadRegistryAt,
  reasonToStay,
  renamedDescriptors,
  verifyLateFiles,
};
