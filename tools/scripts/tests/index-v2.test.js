/**
 * Tests for the v2 index, the revision rules and update-revisions.js, on
 * small registries that each test builds in a temporary folder.
 *
 * Run: node --test tools/scripts/tests/
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { afterEach, test } = require('node:test');
const { privateKeyToAccount } = require('viem/accounts');
const model = require('../lib/registry-model.js');
const { checkRevisions, verifyLateFiles } = require('../lib/revisions.js');
const { newestRevisions, parseDescriptorPath, parseIncludedPath, writeTestTree } = require('../../../.github/scripts/descriptor-files.js');
const { offchainUid, verifyAttestation } = require('../lib/attestation.js');

// A well-known test key. It protects nothing.
const AUDITOR = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const TOKEN = '0x1111111111111111111111111111111111111111';
const ID = 'acme/calldata-token';
const REPO_ROOT = path.resolve(__dirname, '../../..');
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function descriptor({ major = 2, intent = 'Send', deployments = [{ chainId: 1, address: TOKEN }] } = {}) {
  return {
    $schema: `../../specs/erc7730-v${major}.0.0.schema.json`,
    context: { contract: { deployments } },
    metadata: { owner: 'Test' },
    display: { formats: { 'transfer(address to,uint256 value)': { intent, fields: [] } } },
  };
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

/** Writes a revision with its correct name and returns the path. */
function put(root, number, content, id = ID) {
  const file = model.revisionPath(id, number, model.descriptorHash(content));
  write(root, file, content);
  return file;
}

function newFolder() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'index-v2-test-'));
  roots.push(root);
  return root;
}

/** A new registry. The contents are the revisions of one descriptor, the oldest first. */
function newRegistry(...contents) {
  const root = newFolder();
  for (const major of [1, 2, 3]) write(root, `specs/erc7730-v${major}.0.0.schema.json`, { version: `${major}.0.0` });
  (contents.length ? contents : [descriptor()]).forEach((content, at) => put(root, at + 1, content));
  return root;
}

function copy(root) {
  const target = newFolder();
  fs.cpSync(root, target, { recursive: true });
  return target;
}

function move(root, from, to) {
  fs.renameSync(path.join(root, from), path.join(root, to));
}

/** The problems that the CI check finds in `head`. */
function check(base, head) {
  const result = checkRevisions(model.loadRegistry(base, { legacy: true }), model.loadRegistry(head));
  return { ...result, text: messages(result.errors) };
}

function revisionPaths(root, id = ID) {
  return model.loadRegistry(root).descriptors.get(id).revisions.map((revision) => revision.path);
}

async function attest(root, content, { legacyName = false, name = 'calldata-token' } = {}) {
  const hash = model.descriptorHash(content);
  const message = {
    version: 2,
    schema: model.EAS_SCHEMA_UID,
    recipient: '0x0000000000000000000000000000000000000000',
    time: '1785288536',
    expirationTime: '0',
    revocable: true,
    refUID: `0x${'00'.repeat(32)}`,
    data: hash,
    salt: `0x${'07'.repeat(32)}`,
  };
  const domain = { name: 'EAS Attestation', version: '0.26', chainId: '1', verifyingContract: model.EAS_CONTRACT };
  const types = {
    Attest: [
      { name: 'version', type: 'uint16' },
      { name: 'schema', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'time', type: 'uint64' },
      { name: 'expirationTime', type: 'uint64' },
      { name: 'revocable', type: 'bool' },
      { name: 'refUID', type: 'bytes32' },
      { name: 'data', type: 'bytes' },
      { name: 'salt', type: 'bytes32' },
    ],
  };
  const signature = await AUDITOR.signTypedData({
    domain: { ...domain, chainId: 1 },
    types,
    primaryType: 'Attest',
    message: { ...message, time: 1785288536n, expirationTime: 0n },
  });
  const file = legacyName
    ? `registry/acme/sigs/${name}.eip155-1-${AUDITOR.address}.json`
    : `registry/acme/sigs/${model.attestationFileName(name, hash, AUDITOR.address)}`;
  write(root, file, {
    sig: {
      version: 2,
      uid: offchainUid(message),
      domain,
      primaryType: 'Attest',
      message,
      types,
      signature: { r: signature.slice(0, 66), s: `0x${signature.slice(66, 130)}`, v: parseInt(signature.slice(130), 16) },
    },
    signer: AUDITOR.address,
  });
  return { file, hash };
}

function messages(errors) {
  return errors.map((error) => `${error.file}: ${error.message}`).join('\n');
}

test('the descriptor hash follows RFC 8785: key order and formatting do not change it', () => {
  assert.equal(model.canonicalize({ b: [1, 'x', null], a: { d: true, c: 1.5 } }), '{"a":{"c":1.5,"d":true},"b":[1,"x",null]}');
  assert.equal(model.descriptorHash({ a: 1, b: 2 }), model.descriptorHash(JSON.parse('{ "b": 2,\n "a": 1 }')));
});

test('context keys: contract, factory, EIP-712 deployment and domain separator', () => {
  const typed = (eip712) => ({
    context: { eip712 },
    display: { formats: { 'Permit(address owner,uint256 value)': {} } },
  });
  const typeHash = model.keccak256Hex('Permit(address owner,uint256 value)');
  assert.deepEqual(model.contextKeys(descriptor()), [`contract:eip155:1:${TOKEN}`]);
  assert.deepEqual(
    model.contextKeys({
      context: {
        contract: {
          factory: {
            deployEvent: 'PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
            deployments: [{ chainId: 1, address: TOKEN }],
          },
        },
      },
    }),
    [`factory:eip155:1:${TOKEN}:0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118`],
  );
  assert.deepEqual(model.contextKeys(typed({ deployments: [{ chainId: 10, address: TOKEN.toUpperCase().replace('X', 'x') }] })), [
    `eip712.deployment:eip155:10:${TOKEN}:${typeHash}`,
  ]);
  assert.deepEqual(model.contextKeys(typed({ domainSeparator: '0xAB', deployments: [{ chainId: 1, address: TOKEN }] })), [
    `eip712.domainseparator:0xab:${typeHash}`,
  ]);
});

test('the index lists the highest number first, with the schema version and the attestations', async () => {
  const old = descriptor({ intent: 'Old' });
  const root = newRegistry(old, descriptor());
  const { file, hash } = await attest(root, old);

  const { index, errors } = model.buildIndex(model.loadRegistry(root));
  assert.equal(messages(errors), '');
  assert.deepEqual(index.contexts, { [`contract:eip155:1:${TOKEN}`]: { descriptor: ID } });
  const revisions = index.descriptors[ID].revisions['2'];
  assert.deepEqual(
    revisions.map((revision) => revision.path),
    [model.revisionPath(ID, 2, model.descriptorHash(descriptor())), model.revisionPath(ID, 1, hash)],
  );
  assert.deepEqual(revisions.map((revision) => revision.schemaVersion), ['2.0.0', '2.0.0']);
  assert.equal(revisions[1].attestations[AUDITOR.address.toLowerCase()].path, file);
  assert.deepEqual(revisions[0].attestations, {});
});

test('schemaVersion comes from the schema file, and an alias or a URL is MAJOR.0.0', () => {
  const named = (schema, intent) => ({ ...descriptor({ intent }), $schema: schema });
  const root = newRegistry(
    named('../../specs/erc7730-v2.schema.json', 'Alias'),
    named('https://example.com/erc7730-v2.schema.json', 'Url'),
    named('../../specs/erc7730-v2.1.0.schema.json', 'Exact'),
  );
  write(root, 'specs/erc7730-v2.1.0.schema.json', { version: '2.1.0' });
  const { index, errors } = model.buildIndex(model.loadRegistry(root));
  assert.equal(messages(errors), '');
  assert.deepEqual(index.descriptors[ID].revisions['2'].map((revision) => revision.schemaVersion), ['2.1.0', '2.0.0', '2.0.0']);
});

test('revisions for two schema MAJOR versions are in two lists, and the higher MAJOR is the newest', () => {
  const root = newRegistry(descriptor({ major: 1 }), descriptor(), descriptor({ major: 1, intent: 'Corrected' }));
  const registry = model.loadRegistry(root);
  const { index, errors } = model.buildIndex(registry);
  assert.equal(messages(errors), '');
  const { revisions } = index.descriptors[ID];
  assert.deepEqual(Object.keys(revisions).sort(), ['1', '2']);
  assert.deepEqual(revisions['1'].map((revision) => parseDescriptorPath(revision.path).number), [3, 1]);
  assert.equal(registry.descriptors.get(ID).newest.number, 2);
  assert.equal(newestRevisions(root).get(ID).number, 2);
});

test('two files of a descriptor cannot have one number or one hash', () => {
  const root = newRegistry(descriptor({ intent: 'Old' }), descriptor());
  put(root, 2, descriptor({ intent: 'Other' }));
  put(root, 3, descriptor({ intent: 'Old' }));
  const text = messages(model.buildIndex(model.loadRegistry(root)).errors);
  assert.match(text, /Two files of this descriptor have the number 2/);
  assert.match(text, /is also the hash of/);
});

test('two descriptors cannot supply one context key, but old revisions do not count', () => {
  const root = newRegistry();
  const elsewhere = descriptor({ deployments: [{ chainId: 5, address: TOKEN }] });
  put(root, 1, descriptor({ intent: 'Other' }), 'other/calldata-token');
  assert.match(messages(model.buildIndex(model.loadRegistry(root)).errors), /Each context key can have only one descriptor/);
  put(root, 2, elsewhere, 'other/calldata-token');
  assert.equal(messages(model.buildIndex(model.loadRegistry(root)).errors), '');
});

test('a descriptor with a domainSeparator can have one deployment only', () => {
  const root = newRegistry({
    $schema: '../../specs/erc7730-v2.0.0.schema.json',
    context: { eip712: { domainSeparator: '0xab', deployments: [{ chainId: 1, address: TOKEN }, { chainId: 10, address: TOKEN }] } },
    display: { formats: { 'Permit(address owner)': {} } },
  });
  assert.match(messages(model.buildIndex(model.loadRegistry(root)).errors), /maximum of one deployment/);
});

test('a descriptor without a context key is an error', () => {
  const root = newRegistry({ $schema: '../../specs/erc7730-v2.0.0.schema.json', context: { eip712: {} }, display: { formats: { 'Permit(address owner)': {} } } });
  assert.match(messages(model.buildIndex(model.loadRegistry(root)).errors), /supplies no context key/);
});

test('a descriptor file must have a number and the hash of its content in its name', () => {
  const root = newRegistry();
  write(root, `registry/acme/calldata-wrong.1.0x${'ab'.repeat(32)}.json`, descriptor());
  write(root, 'registry/acme/calldata-plain.json', descriptor());
  const text = messages(model.loadRegistry(root).errors);
  assert.match(text, /calldata-wrong.*but the file name has 0xabab/);
  assert.match(text, /calldata-plain.*must be <descriptor name>\.<number>\.<descriptor hash>\.json/);
  assert.equal(parseIncludedPath('registry/acme/calldata-token.json'), null);
  assert.deepEqual(parseIncludedPath('ercs/calldata-erc20-tokens.12.json'), {
    path: 'ercs/calldata-erc20-tokens.12.json', key: 'ercs/calldata-erc20-tokens', number: 12, numbered: true,
  });
});

test('an attestation must sign the hash of a revision, and a changed signature is found', async () => {
  const root = newRegistry();
  await attest(root, descriptor({ intent: 'Never in the registry' }));
  const registry = model.loadRegistry(root);
  assert.match(messages(model.buildIndex(registry).errors), /no revision in the registry has this hash/);

  assert.deepEqual(await verifyAttestation(registry.attestations[0]), []);
  registry.attestations[0].content.sig.message.time = '1';
  assert.match((await verifyAttestation(registry.attestations[0])).join('\n'), /The signature is from/);
});

test('a malformed attestation gives a message, and the types of the file are not used', async () => {
  const root = newRegistry();
  await attest(root, descriptor());
  const [attestation] = model.loadRegistry(root).attestations;

  attestation.content.sig.types = { Attest: [{ name: 'data', type: 'bytes' }] };
  assert.deepEqual(await verifyAttestation(attestation), []);

  attestation.content.sig.message.schema = 5;
  assert.match((await verifyAttestation(attestation)).join('\n'), /not a valid EAS off-chain attestation/);
});

test('an attestation file needs the hash start in its name, and the name must agree with the content', async () => {
  const base = newRegistry();
  const head = copy(base);
  await attest(head, descriptor(), { legacyName: true });
  assert.match(messages(model.buildIndex(model.loadRegistry(head)).errors), /The name of an attestation file must be/);

  const wrong = copy(base);
  await attest(wrong, descriptor(), { name: 'calldata-other' });
  assert.match(check(base, wrong).text, /its name must start with "calldata-token\."/);
});

test('an annotation cannot carry a workflow command from file content', () => {
  assert.equal(model.annotation('a,b.json', 'x\n::error::y 100%'), '::error file=a%2Cb.json,line=1::x%0A::error::y 100%25');
});

test('a change without an attestation keeps the number, and the old file goes', () => {
  const base = newRegistry();
  const head = newRegistry(descriptor({ intent: 'New' }));
  assert.equal(check(base, head).text, '');

  const kept = newRegistry(descriptor(), descriptor({ intent: 'New' }));
  assert.match(check(base, kept).text, /has no attestation, and .* replaces it\. Delete this file/);

  const skipped = copy(head);
  move(skipped, ...['1', '2'].map((n) => model.revisionPath(ID, n, model.descriptorHash(descriptor({ intent: 'New' })))));
  assert.match(check(base, skipped).text, /The number of this file must be 1/);
});

test('a change of an attested descriptor, or a new schema MAJOR, keeps the old file', async () => {
  const base = newRegistry();
  await attest(base, descriptor());
  const changed = copy(base);
  fs.rmSync(path.join(changed, revisionPaths(changed)[0]));
  put(changed, 1, descriptor({ intent: 'New' }));
  assert.match(check(base, changed).text, /must stay in the registry because it has an attestation/);

  const correct = copy(base);
  put(correct, 2, descriptor({ intent: 'New' }));
  assert.equal(check(base, correct).text, '');

  const plain = newRegistry();
  assert.match(check(plain, newRegistry(descriptor({ major: 3 }))).text, /it is the last revision of schema MAJOR 2/);
  assert.equal(check(plain, newRegistry(descriptor(), descriptor({ major: 3 }))).text, '');
});

test('an old revision cannot change and cannot be deleted', async () => {
  const old = descriptor({ intent: 'Old' });
  const base = newRegistry(old, descriptor());
  await attest(base, old);
  const deleted = copy(base);
  fs.rmSync(path.join(deleted, model.revisionPath(ID, 1, model.descriptorHash(old))));
  assert.match(check(base, deleted).text, /must stay in the registry/);
});

test('a pull request cannot add an old revision without a reason', () => {
  const base = newRegistry();
  const head = newRegistry(descriptor({ intent: 'Invented' }), descriptor());
  assert.match(check(base, head).text, /in two cases only/);
});

test('a late attestation can come with the file of its revision, and the newer files move up', async () => {
  const newer = descriptor({ intent: 'Newer' });
  const older = descriptor({ intent: 'Older' });
  const base = newRegistry(newer, descriptor());
  await attest(base, newer);
  const head = newRegistry(older, newer, descriptor());
  await attest(head, newer);
  await attest(head, older);
  const result = check(base, head);
  assert.equal(result.text, '');
  assert.deepEqual(result.lateFiles, [model.revisionPath(ID, 1, model.descriptorHash(older))]);
});

test('the order of the old revisions cannot change, and a number cannot go down', async () => {
  const [first, second] = [descriptor({ intent: 'First' }), descriptor({ intent: 'Second' })];
  const base = newRegistry(first, second, descriptor());
  await attest(base, first);
  await attest(base, second);
  const head = newRegistry(second, first, descriptor());
  await attest(head, first);
  await attest(head, second);
  const { text } = check(base, head);
  assert.match(text, /The number of this file must be 2/);
  assert.match(text, /The order of the revisions/);
});

test('a revert gives the old file the next number only if a file with a higher number stays', async () => {
  const old = descriptor({ intent: 'Old' });
  const base = newRegistry(old, descriptor());
  await attest(base, old);
  const simple = copy(base);
  fs.rmSync(path.join(simple, revisionPaths(simple)[0]));
  assert.equal(check(base, simple).text, '');

  await attest(base, descriptor());
  const head = copy(base);
  move(head, model.revisionPath(ID, 1, model.descriptorHash(old)), model.revisionPath(ID, 3, model.descriptorHash(old)));
  assert.equal(check(base, head).text, '');
});

test('a correction for an old schema MAJOR has the next number and no new context', async () => {
  const base = newRegistry(descriptor(), descriptor({ major: 3 }));
  const head = copy(base);
  put(head, 3, descriptor({ intent: 'Corrected' }));
  assert.equal(check(base, head).text, '');

  const low = newRegistry(descriptor(), descriptor({ intent: 'Corrected' }), descriptor({ major: 3 }));
  assert.match(check(base, low).text, /It must be higher than 2/);

  // An attestation does not skip these checks.
  const outside = copy(base);
  const content = descriptor({ deployments: [{ chainId: 1, address: TOKEN }, { chainId: 5, address: TOKEN }] });
  put(outside, 3, content);
  await attest(outside, content);
  assert.match(check(base, outside).text, /can only have contexts of/);
});

test('a deleted descriptor takes its files with it, and a rename keeps them', async () => {
  const old = descriptor({ intent: 'Old' });
  const base = newRegistry(old, descriptor());
  const attestation = await attest(base, old);

  const gone = copy(base);
  for (const file of revisionPaths(gone)) fs.rmSync(path.join(gone, file));
  assert.notEqual(check(base, gone).text, '');
  fs.rmSync(path.join(gone, attestation.file));
  assert.equal(check(base, gone).text, '');

  const renamed = copy(base);
  for (const file of revisionPaths(renamed)) move(renamed, file, file.replace('calldata-token', 'calldata-coin'));
  fs.rmSync(path.join(renamed, attestation.file));
  await attest(renamed, old, { name: 'calldata-coin' });
  assert.equal(check(base, renamed).text, '');

  const lost = copy(renamed);
  fs.rmSync(path.join(lost, model.revisionPath('acme/calldata-coin', 1, attestation.hash)));
  assert.match(check(base, lost).text, /must stay in the registry because it has an attestation/);
});

test('a pull request cannot delete the attestation of a descriptor that stays', async () => {
  const base = newRegistry();
  const { file } = await attest(base, descriptor());
  const head = copy(base);
  fs.rmSync(path.join(head, file));
  assert.match(check(base, head).text, /deletes or changes the attestation/);
});

/** A registry whose descriptor includes a shared file, and its resolved content. */
function withShared() {
  const root = newRegistry(descriptor({ deployments: [{ chainId: 9, address: TOKEN }] }));
  const { context, ...shared } = descriptor();
  write(root, 'registry/acme/common-token.1.json', shared);
  const content = { $schema: shared.$schema, includes: 'common-token.1.json', context };
  const { includes, ...own } = content;
  const file = model.revisionPath('acme/calldata-shared', 1, model.descriptorHash({ ...shared, ...own }));
  write(root, file, content);
  return { root, shared, content, file };
}

test('the content of an included file cannot change, and a new version gets the next number', () => {
  const { root: base, shared } = withShared();
  assert.equal(check(base, copy(base)).text, '');
  const head = copy(base);
  write(head, 'registry/acme/common-token.1.json', { ...shared, metadata: { owner: 'Changed' } });
  assert.match(check(base, head).text, /The content of an included file never changes/);

  const added = copy(base);
  write(added, 'registry/acme/common-token.2.json', { ...shared, metadata: { owner: 'Changed' } });
  assert.equal(check(base, added).text, '');
  move(added, 'registry/acme/common-token.2.json', 'registry/acme/common-token.3.json');
  assert.match(check(base, added).text, /gets the next number, 2/);
});

test('includes can name only a numbered common or ercs file', () => {
  const { root, content } = withShared();
  write(root, 'registry/acme/common-token.json', { $schema: content.$schema });
  assert.match(check(root, root).text, /The name of an included file must have a number/);
  const other = newRegistry();
  const target = revisionPaths(other)[0].split('/').at(-1);
  write(other, 'registry/acme/calldata-bad.json', { ...descriptor(), includes: target });
  assert.match(check(other, other).text, /"includes" key must name a common-\* file/);
});

test('the newest revision and the included files must name an exact schema version', () => {
  const alias = '../../specs/erc7730-v2.schema.json';
  const old = { ...descriptor({ intent: 'Old' }), $schema: alias };
  assert.equal(check(newRegistry(old, descriptor()), newRegistry(old, descriptor())).text, '');
  const root = newRegistry({ ...descriptor(), $schema: alias });
  assert.match(check(root, root).text, /must name the schema file of an exact version/);
  write(root, 'ercs/calldata-x.1.json', { $schema: '../specs/erc7730-v2.schema.json' });
  assert.match(check(root, root).text, /ercs\/calldata-x\.1\.json: The "\$schema" key/);
});

test('the test tree has only the newest revisions, with plain names', () => {
  const { root } = withShared();
  put(root, 2, descriptor({ intent: 'New' }));
  write(root, 'registry/acme/testsv2/calldata-token.tests.json', { descriptor: '../calldata-token.json', tests: [] });
  const out = newFolder();
  writeTestTree(root, out);
  assert.deepEqual(fs.readdirSync(path.join(out, 'registry/acme')).sort(), [
    'calldata-shared.json', 'calldata-token.json', 'common-token.1.json', 'testsv2',
  ]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'registry/acme/calldata-token.json'))).display.formats['transfer(address to,uint256 value)'].intent, 'New');
});

// --- update-revisions.js -----------------------------------------------------

/** Makes a git repository with the scripts and commits the registry in it. */
function repository(registry) {
  const root = copy(registry);
  for (const folder of ['tools/scripts/lib', '.github/scripts']) {
    fs.cpSync(path.join(REPO_ROOT, folder), path.join(root, folder), { recursive: true });
  }
  fs.copyFileSync(path.join(REPO_ROOT, 'tools/scripts/update-revisions.js'), path.join(root, 'tools/scripts/update-revisions.js'));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  run(root, 'git', 'init', '-q', '-b', 'master');
  commit(root);
  return root;
}

function run(root, command, ...args) {
  return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function commit(root) {
  run(root, 'git', 'add', 'registry', 'ercs', 'specs', ...['tools', '.github'].filter((folder) => fs.existsSync(path.join(root, folder))));
  run(root, 'git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'test');
  return run(root, 'git', 'rev-parse', 'HEAD').trim();
}

function update(root, ...args) {
  return run(root, 'node', 'tools/scripts/update-revisions.js', ...(args.length ? args : ['--base', 'HEAD']));
}

const numbers = (root, id = ID) => revisionPaths(root, id).map((file) => parseDescriptorPath(file).number);

/** A registry with an ercs/ folder, so that git has each folder to add. */
function base(...contents) {
  const root = newRegistry(...contents);
  write(root, 'ercs/calldata-x.1.json', { $schema: '../specs/erc7730-v2.0.0.schema.json' });
  return root;
}

test('the script renames a changed descriptor, and a second run changes nothing', () => {
  const start = base();
  const root = repository(start);
  write(root, revisionPaths(root)[0], descriptor({ intent: 'New' }));
  update(root);
  assert.deepEqual(numbers(root), [1]);
  assert.equal(check(start, root).text, '');
  assert.equal(update(root), 'All names are correct.\n');
});

test('the script keeps an attested file and puts the change in a new file', async () => {
  const start = base();
  await attest(start, descriptor());
  const root = repository(start);
  write(root, revisionPaths(root)[0], descriptor({ intent: 'New' }));
  update(root);
  assert.deepEqual(numbers(root), [2, 1]);
  assert.equal(check(start, root).text, '');

  // A second change before the merge stays in the same file number.
  write(root, revisionPaths(root)[0], descriptor({ intent: 'Newer' }));
  update(root);
  assert.deepEqual(numbers(root), [2, 1]);
  assert.equal(check(start, root).text, '');

  // Back to the attested content: the new file goes.
  write(root, revisionPaths(root)[0], descriptor());
  update(root);
  assert.deepEqual(numbers(root), [1]);
  assert.equal(check(start, root).text, '');
});

test('the script does a revert to an older attested revision', async () => {
  const old = descriptor({ intent: 'Old' });
  const start = base(old, descriptor());
  await attest(start, old);
  await attest(start, descriptor());
  const root = repository(start);
  write(root, revisionPaths(root)[0], old);
  update(root);
  assert.deepEqual(numbers(root), [3, 2]);
  assert.equal(model.loadRegistry(root).descriptors.get(ID).newest.hash, model.descriptorHash(old));
  assert.equal(check(start, root).text, '');
});

test('the script names a new file, and completes its schema and its includes', () => {
  const { root: start, shared } = withShared();
  write(start, 'ercs/calldata-x.1.json', { $schema: '../specs/erc7730-v2.0.0.schema.json' });
  const root = repository(start);
  write(root, 'registry/acme/common-extra.json', { ...shared, $schema: '../../specs/erc7730-v2.schema.json' });
  write(root, 'registry/acme/calldata-new.json', {
    $schema: '../../specs/erc7730-v2.schema.json',
    includes: 'common-extra.json',
    context: { contract: { deployments: [{ chainId: 77, address: TOKEN }] } },
  });
  update(root);
  assert.deepEqual(numbers(root, 'acme/calldata-new'), [1]);
  assert.equal(check(start, root).text, '');
});

test('two pull requests that use one number: the script gives the second the next number', async () => {
  const start = base(descriptor(), descriptor({ intent: 'First PR' }));
  await attest(start, descriptor());
  await attest(start, descriptor({ intent: 'First PR' }));
  const root = repository(start);
  put(root, 2, descriptor({ intent: 'Second PR' }));
  update(root);
  assert.deepEqual(numbers(root), [3, 2, 1]);
  assert.equal(check(start, root).text, '');
});

test('the script gives a changed included file a new version, and can move its users', () => {
  const { root: start, shared } = withShared();
  write(start, 'ercs/calldata-x.1.json', { $schema: '../specs/erc7730-v2.0.0.schema.json' });
  const root = repository(start);
  write(root, 'registry/acme/common-token.1.json', { ...shared, metadata: { owner: 'Changed' } });
  assert.match(update(root), /1 descriptor\(s\) still use the old version/);
  assert.equal(check(start, root).text, '');
  const owner = () => model.loadRegistry(root).descriptors.get('acme/calldata-shared').newest.resolved.metadata.owner;
  assert.equal(owner(), 'Test');

  update(root, '--base', 'HEAD', '--move-includers');
  assert.equal(owner(), 'Changed');
  assert.deepEqual(numbers(root, 'acme/calldata-shared'), [1]);
  assert.equal(check(start, root).text, '');
});

test('the script restores a revision for a late attestation, and the history agrees', async () => {
  const reviewed = descriptor({ intent: 'Reviewed' });
  const root = repository(base(reviewed));
  const first = run(root, 'git', 'rev-parse', 'HEAD').trim();
  for (const file of revisionPaths(root)) fs.rmSync(path.join(root, file));
  put(root, 1, descriptor());
  const second = commit(root);
  const start = copy(root);

  update(root, '--restore', first, 'registry/acme/calldata-token.json');
  assert.deepEqual(numbers(root), [2, 1]);
  await attest(root, reviewed);
  const result = check(start, root);
  assert.equal(result.text, '');
  assert.equal(result.lateFiles.length, 1);
  assert.deepEqual(verifyLateFiles(root, second, model.loadRegistry(root), result.lateFiles), []);

  const unknown = copy(root);
  const invented = descriptor({ intent: 'Invented' });
  fs.rmSync(path.join(unknown, result.lateFiles[0]));
  const file = put(unknown, 1, invented);
  assert.match(messages(verifyLateFiles(unknown, second, model.loadRegistry(unknown), [file])), /No commit on the base branch/);
});

test('the script adds a correction for an old schema MAJOR only', () => {
  const start = base(descriptor(), descriptor({ major: 3 }));
  const root = repository(start);
  write(root, 'fix.json', descriptor({ intent: 'Corrected' }));
  update(root, '--fix', 'fix.json', 'registry/acme/calldata-token');
  assert.deepEqual(numbers(root), [2, 3, 1]);
  assert.equal(check(start, root).text, '');
  write(root, 'fix.json', descriptor({ major: 3, intent: 'Not a correction' }));
  assert.throws(() => update(root, '--fix', 'fix.json', 'registry/acme/calldata-token'), /lower schema MAJOR/);
});
