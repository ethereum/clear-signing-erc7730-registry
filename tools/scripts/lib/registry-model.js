/**
 * Shared model of the registry for the v2 index: the revisions of each
 * descriptor, the included files and the attestations. generate-index.js
 * builds index.v2.json from it, and the revision tools use it to compare two
 * states of the repository. .github/scripts/descriptor-files.js has the rules
 * for the file names.
 *
 * Every function takes the root folder of a repository tree, so the same code
 * reads the working tree and an extracted base commit.
 */

const fs = require('fs');
const path = require('path');
const { keccak_256 } = require('js-sha3');
const { toEventSelector } = require('viem');
const { resolveDescriptor } = require('../../../.github/scripts/resolve-erc7730-includes.js');
const {
  listIncludedFiles,
  listRevisions,
  newestFirst,
  parseIncludedPath,
  schemaMajor,
} = require('../../../.github/scripts/descriptor-files.js');

const INDEX_VERSION = 2;
const INDEX_FILE = 'index.v2.json';
const INDEX_FILES = ['index.calldata.json', 'index.eip712.json', INDEX_FILE];

/** EAS off-chain attestations with the ERC-8176 schema, on Ethereum mainnet. */
const EAS_SCHEMA_UID = '0xe023eef113c1670774801c34b377fdf612dd8a4d2fa92fe382e15bd91fafb5c2';
const EAS_DOMAIN_NAME = 'EAS Attestation';
const EAS_CHAIN_ID = 1;
const EAS_CONTRACT = '0xa1207f3bba224e2c9c3c6d5af63d0eb1582ce587';

const HASH_START_LENGTH = 8;
const SIG_NAME = /^(.+?)(?:\.(0x[0-9a-f]{8}))?\.eip155-(\d+)-(0x[0-9a-fA-F]{40})\.json$/;
const EXACT_SCHEMA = /^erc7730-v\d+\.\d+\.\d+\.schema\.json$/;

function keccak256Hex(str) {
  return `0x${keccak_256(str)}`;
}

/**
 * RFC 8785 (JCS) serialization. JSON.stringify already gives the required
 * form for strings and numbers, and the default sort order of JavaScript is
 * the UTF-16 code unit order that the RFC asks for.
 */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
    .join(',')}}`;
}

/** ERC-8176 descriptor hash of a descriptor whose includes are resolved. */
function descriptorHash(resolved) {
  return keccak256Hex(canonicalize(resolved));
}

/** Repo-relative path that a key of a file points to. */
function targetOf(file, ref) {
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), ref));
}

/**
 * The exact-version schema file that "$schema" names, or null. An alias, a
 * URL and the draft are not exact versions.
 */
function exactSchemaFile(file, schema) {
  if (typeof schema !== 'string' || /^[a-z][a-z0-9+.-]*:|^\//i.test(schema)) return null;
  const target = targetOf(file, schema);
  return path.posix.dirname(target) === 'specs' && EXACT_SCHEMA.test(path.posix.basename(target)) ? target : null;
}

/**
 * Exact schema version of a revision, from the "version" key of its schema
 * file. The attested revisions from before the migration name the alias of
 * their MAJOR. They are all valid against its first release.
 */
function schemaVersion(root, revision) {
  const file = exactSchemaFile(revision.path, revision.resolved.$schema);
  if (!file) return `${revision.major}.0.0`;
  const { version } = readJson(path.join(root, file));
  if (!version) throw new Error(`${file} has no "version" key.`);
  return version;
}

function caip(chainId, address) {
  return `eip155:${chainId}:${String(address).trim().toLowerCase()}`;
}

/** topic0 of a deploy event, from its signature with or without names. */
function deployEventTopic(deployEvent) {
  return toEventSelector(deployEvent.replace(/^\s*event\s+/, ''));
}

/**
 * Context keys that a resolved descriptor supplies, sorted.
 *
 * An EIP-712 descriptor with a domainSeparator gets only the domain separator
 * key: it is the hash of the full domain, so it is the more exact key.
 */
function contextKeys(descriptor) {
  const keys = new Set();
  const context = descriptor.context ?? {};

  if (context.contract) {
    for (const { chainId, address } of context.contract.deployments ?? []) {
      if (chainId === undefined || !address) continue;
      keys.add(`contract:${caip(chainId, address)}`);
    }
    const factory = context.contract.factory;
    if (factory?.deployEvent) {
      const topic = deployEventTopic(factory.deployEvent);
      for (const { chainId, address } of factory.deployments ?? []) {
        if (chainId === undefined || !address) continue;
        keys.add(`factory:${caip(chainId, address)}:${topic}`);
      }
    }
  }

  if (context.eip712) {
    const typeHashes = Object.keys(descriptor.display?.formats ?? {})
      .filter((encodeType) => encodeType.indexOf('(') > 0)
      .map(keccak256Hex);
    const separator = context.eip712.domainSeparator;
    for (const typeHash of typeHashes) {
      if (separator) {
        keys.add(`eip712.domainseparator:${separator.toLowerCase()}:${typeHash}`);
        continue;
      }
      for (const { chainId, address } of context.eip712.deployments ?? []) {
        if (chainId === undefined || !address) continue;
        keys.add(`eip712.deployment:${caip(chainId, address)}:${typeHash}`);
      }
    }
  }

  return [...keys].sort();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listDir(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
}

function revisionPath(id, number, hash) {
  return `registry/${id}.${number}.${hash}.json`;
}

/** Attestation files under registry/<entity>/sigs/, with the parts of their names. */
function findAttestationFiles(root) {
  const found = [];
  for (const entity of listDir(path.join(root, 'registry'))) {
    if (!entity.isDirectory()) continue;
    for (const entry of listDir(path.join(root, 'registry', entity.name, 'sigs'))) {
      if (!entry.name.endsWith('.json')) continue;
      const file = `registry/${entity.name}/sigs/${entry.name}`;
      const match = SIG_NAME.exec(entry.name);
      found.push(
        match
          ? {
              path: file,
              entity: entity.name,
              name: match[1],
              hashStart: match[2],
              chainId: match[3],
              attester: match[4].toLowerCase(),
            }
          : { path: file, entity: entity.name, invalidName: true },
      );
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

/** One GitHub error annotation. File content cannot add workflow commands. */
function annotation(file, message) {
  const data = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const property = (text) => data(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
  return `::error file=${property(file)},line=1::${data(message)}`;
}

function attestationFileName(name, hash, attester) {
  return `${name}.${hash.slice(0, 2 + HASH_START_LENGTH)}.eip155-${EAS_CHAIN_ID}-${attester}.json`;
}

/**
 * Reads the whole registry state below one root.
 *
 * A problem with one file goes into `errors` and the file is left out, so one
 * call reports every problem and the callers decide what is fatal.
 *
 * With `legacy`, a descriptor without a number is correct and counts as
 * number 1. Only an old commit can have that layout.
 *
 * `descriptors` maps each ID to { id, revisions, newest }, with the newest
 * revision first.
 */
function loadRegistry(root, { legacy = false } = {}) {
  const errors = [];
  const groups = new Map();

  for (const entry of listRevisions(root)) {
    try {
      const { includes } = readJson(path.join(root, entry.path));
      const resolved = resolveDescriptor(path.join(root, entry.path));
      const hash = descriptorHash(resolved);
      if (!legacy && entry.hash !== hash) {
        errors.push({
          file: entry.path,
          message:
            (entry.numbered
              ? `The content has the descriptor hash ${hash}, but the file name has ${entry.hash}.`
              : `The name of a descriptor file must be <descriptor name>.<number>.<descriptor hash>.json. The descriptor hash is ${hash}.`) +
            ' Run `node tools/scripts/update-revisions.js`, which gives each changed file its correct name.',
        });
        // The file is still loaded, so a wrong name gives one error only.
      }
      const revision = { ...entry, includes, hash, major: schemaMajor(resolved), contexts: contextKeys(resolved), resolved };
      if (!groups.has(entry.id)) groups.set(entry.id, []);
      groups.get(entry.id).push(revision);
    } catch (error) {
      errors.push({ file: entry.path, message: error.message });
    }
  }

  const descriptors = new Map();
  for (const [id, revisions] of groups) {
    revisions.sort(newestFirst);
    descriptors.set(id, { id, revisions, newest: revisions[0] });
  }

  const included = new Map();
  for (const entry of listIncludedFiles(root)) {
    try {
      included.set(entry.path, { ...entry, content: readJson(path.join(root, entry.path)) });
    } catch (error) {
      errors.push({ file: entry.path, message: error.message });
    }
  }

  const attestations = [];
  for (const entry of findAttestationFiles(root)) {
    if (entry.invalidName || !entry.hashStart) {
      errors.push({
        file: entry.path,
        message:
          'The name of an attestation file must be <descriptor name>.<hash start>.eip155-1-<attester>.json.',
      });
      // A name without the hash start is the old scheme. The file is still
      // loaded, so a comparison with an old commit sees its attestation.
      if (entry.invalidName) continue;
    }
    try {
      const content = readJson(path.join(root, entry.path));
      const message = content.sig?.message;
      if (!message?.data || !content.sig?.uid || !content.signer) {
        throw new Error('The file is not an EAS off-chain attestation: sig.message.data, sig.uid or signer is missing.');
      }
      attestations.push({
        ...entry,
        hash: message.data.toLowerCase(),
        uid: content.sig.uid.toLowerCase(),
        signer: content.signer.toLowerCase(),
        content,
      });
    } catch (error) {
      errors.push({ file: entry.path, message: error.message });
    }
  }

  return { root, descriptors, included, attestations, errors };
}

/** All revisions of all descriptors. */
function allRevisions(registry) {
  return [...registry.descriptors.values()].flatMap((descriptor) => descriptor.revisions);
}

/**
 * Builds index.v2.json from a loaded registry.
 *
 * The result depends only on the files below the root: the descriptor files,
 * the files that they include, the schema files and the attestation files.
 */
function buildIndex(registry) {
  const errors = [...registry.errors];
  const contexts = {};
  const groups = {};
  const revisionsByHash = new Map();

  for (const { id, newest, revisions } of registry.descriptors.values()) {
    // The contexts of a group come from the newest revision only.
    for (const key of newest.contexts) {
      const other = contexts[key];
      if (other && other.descriptor !== id) {
        errors.push({
          file: newest.path,
          message:
            `The context key ${key} is also supplied by the descriptor ${other.descriptor}. ` +
            'Each context key can have only one descriptor.',
        });
        continue;
      }
      contexts[key] = { descriptor: id };
    }

    const separator = newest.resolved.context?.eip712?.domainSeparator;
    const deployments = newest.resolved.context?.eip712?.deployments ?? [];
    if (separator && deployments.length > 1) {
      errors.push({
        file: newest.path,
        message:
          'A descriptor with a "domainSeparator" can have a maximum of one deployment. ' +
          'One separator is the hash of one domain, so a second deployment can never match.',
      });
    }
    if (!newest.contexts.length) {
      errors.push({
        file: newest.path,
        message:
          'The descriptor supplies no context key, so the index cannot point to it. A calldata descriptor needs a deployment or a factory. ' +
          'An EIP-712 descriptor needs a deployment or a domainSeparator, and format keys that are full encodeType strings.',
      });
    }

    const numbers = new Set();
    for (const revision of revisions) {
      if (numbers.has(revision.number)) {
        errors.push({
          file: revision.path,
          message: `Two files of this descriptor have the number ${revision.number}. If a different pull request added the other file, update this branch and run \`node tools/scripts/update-revisions.js\`.`,
        });
        continue;
      }
      numbers.add(revision.number);
      const known = revisionsByHash.get(revision.hash);
      if (known) {
        errors.push({ file: revision.path, message: `The descriptor hash ${revision.hash} is also the hash of ${known.entry.path}.` });
        continue;
      }
      let version;
      try {
        version = schemaVersion(registry.root, revision);
      } catch (error) {
        errors.push({ file: revision.path, message: `The schema version cannot be read: ${error.message}` });
        continue;
      }
      const entry = { hash: revision.hash, schemaVersion: version, path: revision.path, attestations: {} };
      ((groups[id] ??= { revisions: {} }).revisions[revision.major] ??= []).push(entry);
      revisionsByHash.set(revision.hash, { entry, id });
    }
  }

  for (const attestation of registry.attestations) {
    const known = revisionsByHash.get(attestation.hash);
    if (!known) {
      errors.push({
        file: attestation.path,
        message:
          `The attestation signs the descriptor hash ${attestation.hash}, but no revision in the registry has ` +
          'this hash. If the descriptor changed after the review, restore the reviewed revision with ' +
          '`node tools/scripts/update-revisions.js --restore <commit> <descriptor>`.',
      });
      continue;
    }
    if (known.entry.attestations[attestation.signer]) {
      errors.push({
        file: attestation.path,
        message:
          `The attester ${attestation.signer} already has the attestation ` +
          `${known.entry.attestations[attestation.signer].path} for this descriptor hash.`,
      });
      continue;
    }
    known.entry.attestations[attestation.signer] = { uid: attestation.uid, path: attestation.path };
    attestation.descriptorId = known.id;

    // The name is for people. The hash in the signed data makes the bond, so
    // a wrong name would mislead a reader of the sigs/ folder.
    const expectedName = known.id.split('/').slice(1).join('/');
    if (attestation.entity !== known.id.split('/')[0] || attestation.name !== expectedName) {
      errors.push({
        file: attestation.path,
        message: `The attestation is for the descriptor ${known.id}, so it must be in the sigs/ folder of that descriptor and its name must start with "${expectedName}.".`,
      });
    }
    if (attestation.hashStart && !attestation.hash.startsWith(attestation.hashStart)) {
      errors.push({
        file: attestation.path,
        message: `The file name has the hash start ${attestation.hashStart}, but the signed descriptor hash is ${attestation.hash}.`,
      });
    }
  }

  const sortKeys = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
  const descriptors = {};
  for (const id of Object.keys(groups).sort()) {
    const revisions = {};
    // A JSON object has no key order. A wallet reads the list of its MAJOR.
    for (const major of Object.keys(groups[id].revisions).sort((a, b) => Number(a) - Number(b))) {
      revisions[major] = groups[id].revisions[major].map((revision) => ({
        ...revision,
        attestations: sortKeys(revision.attestations),
      }));
    }
    descriptors[id] = { revisions };
  }

  return {
    index: { indexVersion: INDEX_VERSION, contexts: sortKeys(contexts), descriptors },
    errors,
  };
}

module.exports = {
  annotation,
  EAS_CHAIN_ID,
  EAS_CONTRACT,
  EAS_DOMAIN_NAME,
  EAS_SCHEMA_UID,
  INDEX_FILE,
  INDEX_FILES,
  allRevisions,
  attestationFileName,
  buildIndex,
  canonicalize,
  contextKeys,
  descriptorHash,
  exactSchemaFile,
  keccak256Hex,
  loadRegistry,
  parseIncludedPath,
  revisionPath,
  schemaMajor,
  targetOf,
};
