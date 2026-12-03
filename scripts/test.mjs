// Tests for the Directory checks and the index writer (CC0-1.0). No network:
// the publisher repository (a copy of the Chinook shape, scripts/fixtures/chinookdb),
// the core meaning graph (scripts/fixtures/core) and the MeaningGraph registry's
// index are local stand-ins. Local git repositories stand in for https URLs
// through `urlFor`; each test builds its own world, breaks one thing and
// expects the check to name it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { addressOf, cacheRepoSound, defaultBranch, defaultCacheDir, git, gitEnv, historyPath, identity, install, onBranch, openCommit, openDependency, repositoryKey, setGitProtocols } from './lib/git.mjs';
import { runCheck, runIndex } from './lib/cli.mjs';
import { directoryPagePath, encodePathSegment, globalDatabaseIdProblem, hasOvdbMarker, publicHttpsProblem } from './lib/urls.mjs';
import { buildIndex, checkDirectory, addressClaims, claimProblems, indexText, readDirectory, recordProblems, urlProblem, manifestProblems } from './lib/directory.mjs';
import { indexMeaningRegistry, loadMeaningRegistry } from './lib/meaning.mjs';
import { indexModelRegistry, loadModelRegistry, modelRegistryDefaultUrl, parseModelRef, parseModelSpec } from './lib/modelspec.mjs';

// The local repositories that stand in for https URLs are file:// URLs; git is allowed to read them.
setGitProtocols('https:file');

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scratch = mkdtempSync(join(tmpdir(), 'directory-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const fresh = (name) => { const dir = join(scratch, `${name}-${count++}`); mkdirSync(dir, { recursive: true }); return dir; };

const chinookUrl = 'https://github.com/demo-db/chinook';
const coreUrl = 'https://github.com/meaninggraph/core';
const coreAddress = 'meaning://github.com/meaninggraph/core';
const chinookAddress = 'meaning://github.com/demo-db/chinook';
// The commit of core that scripts/fixtures/chinookdb pins; tests replace it with the local core commit.
const fixtureCorePin = 'cb97dbcd9e951b00e7d46cb2e0c4e120c24c8db7';

// ---- local repositories ----

// Every git command in this suite runs in a cleaned environment: no inherited GIT_* variable (a GIT_DIR from a
// hook, say, would point git at someone else's repository), no global or system configuration. `testGitEnv` is
// plain git; gitEnv() from lib/git.mjs (used by git()) is the same plus the module's own restrictions.
const testGitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
});
const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', env: testGitEnv() }).toString().trim();
const commitAll = (dir) => {
  gitIn(dir, 'add', '-A');
  gitIn(dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'files');
  return gitIn(dir, 'rev-parse', 'HEAD');
};
const writeFiles = (dir, files) => {
  for (const [path, text] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const readTree = (dir) => {
  const files = new Map();
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(dir, path), readFileSync(path, 'utf8'));
    }
  };
  walk(dir);
  return files;
};

// A local git repository holding `files` on main. With `side`, more files are
// committed on a branch that main does not contain: the stand-in for a commit
// that only a fork has, which GitHub still serves through the parent's URL.
function origin(files, { symlinks = {}, side, name = 'origin' } = {}) {
  const dir = fresh(name);
  gitIn(dir, 'init', '-q', '-b', 'main');
  writeFiles(dir, files);
  for (const [path, target] of Object.entries(symlinks)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(target, join(dir, path));
  }
  const commit = commitAll(dir);
  let sideCommit;
  if (side) {
    gitIn(dir, 'checkout', '-q', '-b', 'side');
    writeFiles(dir, side);
    sideCommit = commitAll(dir);
    gitIn(dir, 'checkout', '-q', 'main');
  }
  return { dir, url: `file://${dir}`, commit, sideCommit, more: (extra) => { writeFiles(dir, extra); return commitAll(dir); } };
}

const fixtureCore = readTree(join(root, 'scripts', 'fixtures', 'core'));
const fixtureChinook = readTree(join(root, 'scripts', 'fixtures', 'chinookdb'));
// A stable legacy YAML-only fixture for isolated validator tests. The live
// registry record moves independently and must not change these synthetic worlds.
const realRecord = parseYaml(`format: ovdb-directory/draft-1
title: Chinook music store
description: The Chinook sample database.
status: draft
url: https://chinookdb.com/ovdb/dbs/chinook
repository: https://github.com/demo-db/chinook
commit: f11b1192ed9f48cdd4f788d1d4ffde0e972ee04b
manifest: ovdb.yaml
meaning_graph: chinook
maintainers: [trakhimenok]
`);

const meaningIndex = ({ chinook, core, edit } = {}) => {
  const graphs = [
    { id: 'chinook', title: 'Chinook', kind: 'dataset', status: 'draft', address: chinookAddress, repository: chinookUrl, commit: chinook, meaning_files: ['model/chinook.meaning.yaml'], maintainers: ['trakhimenok'] },
    { id: 'core', title: 'Core', kind: 'universal', status: 'draft', address: coreAddress, repository: coreUrl, commit: core, meaning_files: ['*.meaning.yaml'], maintainers: ['trakhimenok'] },
  ];
  edit?.(graphs);
  const checksum = `sha256:${createHash('sha256').update(JSON.stringify(graphs)).digest('hex')}`;
  return indexMeaningRegistry({ format: 'meaning-registry/draft-1', checksum, graphs }, 'the test registry');
};

// A world: core and the publisher as local repositories, the MeaningGraph
// registry's index, and a copy of this repository's collections with the real
// record pointing at the publisher's commit. Each test changes what it breaks:
//   publisher(files): edits the publisher's files (a Map of path -> text) before the commit
//   core(files):      the same for core
//   record(data):     edits the record
//   registry(graphs): edits the MeaningGraph registry's graphs
//   directory(dir):   edits the Directory's own files
function world({ publisher, core: editCore, record: editRecord, registry, directory: editDirectory, coreSide, pin, publisherOptions, extraCoreCommit } = {}) {
  const coreFiles = new Map(fixtureCore);
  editCore?.(coreFiles);
  const coreOrigin = origin(coreFiles, { name: 'core', side: coreSide });
  const corePin = pin?.(coreOrigin) ?? coreOrigin.commit;
  const extraCore = extraCoreCommit?.(coreOrigin);
  const files = new Map(fixtureChinook);
  files.set('model/chinook.meaning.yaml', files.get('model/chinook.meaning.yaml').replaceAll(fixtureCorePin, corePin));
  publisher?.(files, { corePin, coreCommit: coreOrigin.commit });
  const publisherOrigin = origin(files, { name: 'chinookdb', ...publisherOptions });
  const dir = fresh('directory');
  for (const name of ['.ingitdb', 'databases', 'maintainers']) cpSync(join(root, name), join(dir, name), { recursive: true });
  // Each synthetic world owns only the record this test creates. Copying live
  // records makes every unit test depend on the current catalogue and its
  // registries, rather than the explicitly constructed local stand-ins.
  const recordsDir = join(dir, 'databases', '$records');
  for (const name of readdirSync(recordsDir)) if (name !== 'chinook.yaml') rmSync(join(recordsDir, name), { recursive: true, force: true });
  const record = { ...realRecord, commit: publisherOrigin.commit };
  editRecord?.(record);
  writeFileSync(join(dir, 'databases', '$records', 'chinook.yaml'), stringifyYaml(record));
  editDirectory?.(dir);
  const urls = new Map([[chinookUrl, publisherOrigin.url], [coreUrl, coreOrigin.url]]);
  const meaningRegistry = meaningIndex({ chinook: publisherOrigin.commit, core: coreOrigin.commit, edit: registry });
  return { dir, publisher: publisherOrigin, core: coreOrigin, corePin, extraCore, meaningRegistry, urls, urlFor: (url) => urls.get(url) ?? url, cacheDir: fresh('cache') };
}
// A manifest with its own model files that names its model's address reads the ModelSpec registry; unless a test says
// otherwise that registry has no models, so no address is registered and nothing is compared.
const emptyModelRegistry = async () => modelIndex({ commit: '0'.repeat(40), edit: (models) => models.splice(0) });
const options = (w, extra = {}) => ({ root: w.dir, urlFor: w.urlFor, cacheDir: w.cacheDir, meaningRegistry: w.meaningRegistry, loadModelRegistry: emptyModelRegistry, fetched: new Set(), branches: new Map(), ...extra });
const index = async (w, extra) => JSON.parse(await buildIndex(options(w, extra)));
// Writes the index the way `npm run index` does, then checks.
const checked = async (w, extra) => {
  writeFileSync(join(w.dir, 'index.json'), await buildIndex(options(w, extra)));
  return checkDirectory(options(w, extra));
};
const problemsOf = async (w, extra) => {
  const { problems } = await checkDirectory(options(w, extra));
  return problems.filter((problem) => !problem.startsWith('index.json'));
};
// A model file in the earlier ModelSpec spelling is reported with a warning; the tests that count warnings count the others.
const withoutSpellingNotices = (lines) => lines.filter((line) => !line.includes('is in the earlier ModelSpec spelling'));
const expectProblem = (problems, pattern) => assert.ok(problems.some((problem) => pattern.test(problem)), `expected a problem matching ${pattern}, got:\n${problems.join('\n') || '(none)'}`);
const edited = (path, change) => (files) => files.set(path, change(files.get(path)));
const manifestEdit = (change) => edited('ovdb.yaml', (text) => { const manifest = parseYaml(text); change(manifest); return stringifyYaml(manifest); });
const descriptorFor = ({ id, localId = 'chinook', serverId = 'https://demodb.dev/ovdb' }) => ({
  format: 'ovdb-database/draft-1', id, localId, serverId,
  serverDbBaseUrl: `${new URL(serverId).origin}/resources/${localId}/`,
  apiUrl: `${new URL(serverId).origin}/gateway/databases/${localId}`,
  deployment: { discovery: `${new URL(serverId).origin}/.well-known/openvaultdb` },
});
const globalProvider = ({ id, localId = 'chinook', serverId = 'https://demodb.dev/ovdb' }) => (files) => {
  const manifest = parseYaml(files.get('ovdb.yaml'));
  manifest.url = id;
  manifest.id = localId;
  manifest.deployment.discovery = `${new URL(serverId).origin}/.well-known/openvaultdb`;
  files.set('ovdb.yaml', stringifyYaml(manifest));
  files.set('OVDB.md', '---\novdb: 1\npublish: [./ovdb.yaml, ./ovdb-database.json]\n---\n');
  files.set('ovdb-database.json', `${JSON.stringify(descriptorFor({ id, localId, serverId }), null, 2)}\n`);
};
const meaningEdit = (change) => edited('model/chinook.meaning.yaml', (text) => { const doc = parseYaml(text); change(doc); return stringifyYaml(doc); });
const field = (database, recordset, name) => database.recordsets.find((entry) => entry.name === recordset).fields.find((entry) => entry.name === name);

// ---- the index ----

test('a well-formed database passes every check, so the failures below are about what each test broke', async () => {
  const w = world();
  const { problems, databases } = await checked(w);
  assert.deepEqual(problems, []);
  assert.equal(databases, 1);
});

test('index.json has the documented shape: recordsets and fields from the ModelSpec, meanings resolved at pinned commits', async () => {
  const w = world();
  const result = await index(w);
  assert.equal(result.format, 'ovdb-directory/draft-1');
  assert.equal(result.databases.length, 1);
  const [chinook] = result.databases;
  assert.equal(chinook.id, realRecord.url);
  assert.equal(chinook.recordId, 'chinook');
  assert.equal(chinook.localId, 'chinook', 'legacy providers retain their existing local id');
  assert.equal(chinook.directoryPath, '/ovdb/chinookdb.com/ovdb/dbs/chinook/');
  assert.equal(chinook.title, 'Chinook music store');
  assert.equal(chinook.status, 'draft');
  assert.equal(chinook.url, 'https://chinookdb.com/ovdb/dbs/chinook');
  assert.deepEqual(chinook.deployment, { url: 'https://cloud.openvaultdb.com/ovdb/dbs/chinook', engine: 'sqlite' });
  assert.equal(chinook.repository, chinookUrl);
  assert.equal(chinook.commit, w.publisher.commit);
  assert.equal(chinook.manifest, 'ovdb.yaml');
  assert.equal(chinook.licence, 'MIT');
  assert.deepEqual(chinook.meaning_graph, { id: 'chinook', address: chinookAddress });
  const entities = Object.keys(JSON.parse(fixtureChinook.get('model/chinook.modelspec.json')).entities).sort();
  assert.deepEqual(chinook.recordsets.map((recordset) => recordset.name), entities);

  const customer = chinook.recordsets.find((recordset) => recordset.name === 'Customer');
  assert.equal(customer.url, 'https://cloud.openvaultdb.com/ovdb/dbs/chinook/collections/Customer');
  assert.deepEqual(customer.meanings, [{
    graph: 'chinook',
    concept: 'customer',
    label: 'Customer',
    role: 'entity',
    address: `${chinookAddress}/customer?ref=${w.publisher.commit}`,
    extends: [{ graph: 'core', concept: 'customer', label: 'Customer', address: `${coreAddress}/customer?ref=${w.corePin}` }],
  }]);
  assert.deepEqual(field(chinook, 'Customer', 'Country'), {
    name: 'Country',
    type: 'string',
    meanings: [{
      graph: 'chinook',
      concept: 'customer-country',
      label: 'Customer country',
      role: 'value',
      address: `${chinookAddress}/customer-country?ref=${w.publisher.commit}`,
      extends: [],
      values_of: { graph: 'core', concept: 'country', label: 'Country', address: `${coreAddress}/country?ref=${w.corePin}`, extends: [] },
    }],
  });
  const billing = field(chinook, 'Invoice', 'BillingCountry').meanings[0];
  assert.equal(billing.concept, 'billing-country');
  assert.deepEqual(billing.values_of, { graph: 'core', concept: 'country', label: 'Country', address: `${coreAddress}/country?ref=${w.corePin}`, extends: [] });
  // Types come from the ModelSpec; an entity reference has the type "reference" and says what it references.
  assert.deepEqual(field(chinook, 'Customer', 'SupportRepId').type, 'reference');
  assert.equal(field(chinook, 'Customer', 'SupportRepId').references, 'Employee');
  assert.equal('references' in field(chinook, 'Customer', 'Country'), false, 'a scalar field has no references');
  assert.deepEqual(chinook.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl' });
  assert.equal(field(chinook, 'Track', 'UnitPrice').type, 'decimal');
  assert.equal(field(chinook, 'Invoice', 'InvoiceDate').type, 'datetime');
  // Fields keep the ModelSpec's order; a field nothing is bound to has no meanings.
  assert.deepEqual(customer.fields.slice(0, 3).map((entry) => entry.name), ['CustomerId', 'FirstName', 'LastName']);
  assert.deepEqual(field(chinook, 'Customer', 'FirstName').meanings, []);
});

test('the published JSON descriptor supplies global identity and server-local routes independently', async () => {
  const id = 'https://demodb.dev/northwind/';
  const w = world({
    publisher: globalProvider({ id, localId: 'northwind' }),
    record: (record) => { record.url = id; record.database_manifest = 'ovdb-database.json'; },
  });
  assert.deepEqual(await problemsOf(w), []);
  const [database] = (await index(w)).databases;
  assert.equal(database.id, id);
  assert.equal(database.recordId, 'chinook');
  assert.equal(database.localId, 'northwind');
  assert.equal(database.directoryPath, '/ovdb/demodb.dev/northwind/');
  assert.equal(database.serverId, 'https://demodb.dev/ovdb');
  assert.equal(database.serverDbBaseUrl, 'https://demodb.dev/resources/northwind/');
  assert.equal(database.apiUrl, 'https://demodb.dev/gateway/databases/northwind');
});

test('a JSON database descriptor must be explicitly published and its identity and endpoint origins must agree', async () => {
  const id = 'https://demodb.dev/northwind/';
  const record = (value) => { value.url = id; value.database_manifest = 'ovdb-database.json'; };
  const missingOptIn = world({ publisher: (files, context) => { globalProvider({ id, localId: 'northwind' })(files, context); files.set('OVDB.md', '---\novdb: 1\npublish: [./ovdb.yaml]\n---\n'); }, record });
  expectProblem(await problemsOf(missingOptIn), /OVDB\.md does not list \.\/ovdb-database\.json in publish/);
  const wrongIdentity = world({ publisher: (files, context) => {
    globalProvider({ id, localId: 'northwind' })(files, context);
    const descriptor = JSON.parse(files.get('ovdb-database.json'));
    descriptor.id = 'https://demodb.dev/other/';
    files.set('ovdb-database.json', JSON.stringify(descriptor));
  }, record });
  expectProblem(await problemsOf(wrongIdentity), /id is https:\/\/demodb\.dev\/other\/, but the Directory record's url is https:\/\/demodb\.dev\/northwind/);
  const foreignEndpoint = world({ publisher: (files, context) => {
    globalProvider({ id, localId: 'northwind' })(files, context);
    const descriptor = JSON.parse(files.get('ovdb-database.json'));
    descriptor.apiUrl = 'https://api.other.example.net/query';
    files.set('ovdb-database.json', JSON.stringify(descriptor));
  }, record });
  expectProblem(await problemsOf(foreignEndpoint), /apiUrl must share serverId origin https:\/\/demodb\.dev/);
});

test('publishers may reuse a localId on separate servers, and databases may share one discovery endpoint', async () => {
  const idA = 'https://one.example.com/chinook/';
  const idB = 'https://two.example.com/chinook/';
  const separateServers = sharedWorld({
    chinook: {
      ...chinookNamesModel,
      publisher: (files, context) => { chinookNamesModel.publisher(files, context); globalProvider({ id: idA, localId: 'chinook', serverId: 'https://api.one.example.com/ovdb' })(files, context); },
      record: (record) => { record.url = idA; record.database_manifest = 'ovdb-database.json'; },
    },
    hoster: globalProvider({ id: idB, localId: 'chinook', serverId: 'https://api.two.example.com/ovdb' }),
    record: (record) => { record.url = idB; record.database_manifest = 'ovdb-database.json'; },
  });
  const separateResult = await checkDirectory(sharedOptions(separateServers));
  assert.deepEqual(separateResult.problems.filter((problem) => !problem.startsWith('index.json')), []);
  const entries = (await sharedIndex(separateServers)).databases;
  assert.deepEqual(entries.map((database) => database.localId), ['chinook', 'chinook']);
  assert.equal(new Set(entries.map((database) => database.id)).size, 2);
  assert.equal(new Set(entries.map((database) => database.directoryPath)).size, 2);
  assert.equal(new Set(entries.map((database) => database.serverDbBaseUrl)).size, 2);

  const sharedServer = sharedWorld({
    chinook: {
      ...chinookNamesModel,
      publisher: (files, context) => { chinookNamesModel.publisher(files, context); globalProvider({ id: idA, localId: 'chinook', serverId: 'https://api.shared.example.com/ovdb' })(files, context); },
      record: (record) => { record.url = idA; record.database_manifest = 'ovdb-database.json'; },
    },
    hoster: globalProvider({ id: idB, localId: 'chinook-acme', serverId: 'https://api.shared.example.com/ovdb' }),
    record: (record) => { record.url = idB; record.database_manifest = 'ovdb-database.json'; },
  });
  assert.deepEqual(await sharedProblems(sharedServer), [], 'the descriptor serverId and discovery origin match for both records');

  const duplicateServerResource = sharedWorld({
    chinook: {
      publisher: (files, context) => { chinookNamesModel.publisher(files, context); globalProvider({ id: idA, localId: 'chinook', serverId: 'https://api.shared.example.com/ovdb' })(files, context); },
      record: (record) => { record.url = idA; record.database_manifest = 'ovdb-database.json'; },
    },
    hoster: globalProvider({ id: idB, localId: 'chinook', serverId: 'https://api.shared.example.com/ovdb' }),
    record: (record) => { record.url = idB; record.database_manifest = 'ovdb-database.json'; },
  });
  const duplicateProblems = (await checkDirectory(sharedOptions(duplicateServerResource))).problems;
  expectProblem(duplicateProblems, /is claimed by 2 databases .*serverDbBaseUrl/);
});

test('native spaced recordset names map to publishable ModelSpec entities and encode in recordset URLs', async () => {
  const w = world({ publisher: (files) => {
    modelEdit((doc) => {
      doc.entities.OrderDetails = { key: ['OrderID', 'ProductID'], properties: {
        OrderID: { type: 'int' }, ProductID: { type: 'int' }, UnitPrice: { type: 'decimal' },
      } };
      doc.entities.SchemaQualifiedEmployee = { key: ['BusinessEntityID'], properties: {
        BusinessEntityID: { type: 'int' },
      } };
    })(files);
    manifestEdit((manifest) => {
      manifest.recordsets.push('Order Details', 'HumanResources.Employee');
      manifest.recordset_entities = {
        'Order Details': 'OrderDetails',
        'HumanResources.Employee': 'SchemaQualifiedEmployee',
      };
      manifest.deployment.recordset_page = 'https://cloud.openvaultdb.com/ovdb/dbs/chinook/collections/{name}';
    })(files);
    meaningEdit((doc) => doc.concepts.push(
      { id: 'order-detail', kind: 'entity', labels: { en: 'order detail' }, bindings: [{ model: 'modelspec:///chinook.OrderDetails', role: 'entity' }] },
      { id: 'order-detail-price', kind: 'attribute', labels: { en: 'order detail price' }, bindings: [{ model: 'modelspec:///chinook.OrderDetails', property: 'UnitPrice', role: 'value' }] },
    ))(files);
  } });

  const result = await index(w);
  const orderDetails = result.databases[0].recordsets.find((recordset) => recordset.name === 'Order Details');
  assert.ok(orderDetails);
  assert.equal(orderDetails.modelRecordType, 'OrderDetails');
  assert.ok(!Object.hasOwn(orderDetails, 'modelEntity'), 'the index no longer writes the earlier key');
  assert.equal(orderDetails.url, 'https://cloud.openvaultdb.com/ovdb/dbs/chinook/collections/Order%20Details');
  assert.deepEqual(orderDetails.meanings.map((entry) => [entry.concept, entry.role]), [['order-detail', 'entity']]);
  assert.deepEqual(orderDetails.fields.map((entry) => entry.name), ['OrderID', 'ProductID', 'UnitPrice']);
  assert.deepEqual(orderDetails.fields[2].meanings.map((entry) => [entry.concept, entry.role]), [['order-detail-price', 'value']]);
  const employee = result.databases[0].recordsets.find((recordset) => recordset.name === 'HumanResources.Employee');
  assert.ok(employee);
  assert.equal(employee.modelRecordType, 'SchemaQualifiedEmployee');
  assert.equal(employee.url, 'https://cloud.openvaultdb.com/ovdb/dbs/chinook/collections/HumanResources.Employee');
  assert.deepEqual(employee.fields.map((entry) => entry.name), ['BusinessEntityID']);
});

test('recordset_entities is explicit, one-to-one, and resolves only real recordsets and ModelSpec entities', async () => {
  const mapping = (change) => manifestEdit((manifest) => {
    manifest.recordsets.push('Order Details');
    manifest.recordset_entities = { 'Order Details': 'OrderDetails' };
    change?.(manifest);
  });
  const model = modelEdit((doc) => { doc.entities.OrderDetails = { properties: { Id: { type: 'int' } } }; });
  assert.deepEqual(await problemsOf(world({ publisher: (files) => { model(files); mapping() (files); } })), []);
  expectProblem(await problemsOf(world({ publisher: (files) => { model(files); mapping((manifest) => { manifest.recordset_entities.Ghost = 'Missing'; })(files); } })), /recordset_entities names "Ghost", which is not in recordsets/);
  expectProblem(await problemsOf(world({ publisher: (files) => { model(files); mapping((manifest) => { manifest.recordset_entities['Order Details'] = 'Missing'; })(files); } })), /recordsets names things that do not map to ModelSpec entities: Order Details/);
  expectProblem(await problemsOf(world({ publisher: (files) => { model(files); mapping((manifest) => { manifest.recordsets.push('More Details'); manifest.recordset_entities['More Details'] = 'OrderDetails'; })(files); } })), /mappings must be one-to-one/);
  expectProblem(await problemsOf(world({ publisher: (files) => { model(files); mapping((manifest) => { manifest.recordset_entities['Order Details'] = '../unsafe'; })(files); } })), /must be a ModelSpec entity name/);
});

// ---- the manifest's two forms: recordset_entities (ovdb-manifest/draft-1) and record_type / columns (ovdb-manifest/draft-2) ----

const draft2 = (recordsets, change) => manifestEdit((manifest) => {
  manifest.format = 'ovdb-manifest/draft-2';
  manifest.recordsets = recordsets;
  change?.(manifest);
});
const orderDetailsModel = (files) => modelEdit((doc) => { doc.entities.OrderDetails = { properties: { OrderID: { type: 'int' }, UnitPrice: { type: 'decimal' } } }; })(files);
const orderDetailsMeaning = (files) => meaningEdit((doc) => doc.concepts.push(
  { id: 'order-detail', kind: 'entity', labels: { en: 'order detail' }, bindings: [{ model: 'modelspec:///chinook.OrderDetails', role: 'entity' }] },
  { id: 'order-detail-price', kind: 'attribute', labels: { en: 'order detail price' }, bindings: [{ model: 'modelspec:///chinook.OrderDetails', property: 'UnitPrice', role: 'value' }] },
))(files);
const chinookNames = () => Object.keys(JSON.parse(fixtureChinook.get('model/chinook.modelspec.json')).entities).sort();

test('manifestProblems: the identifier decides the form, and an input accepted or refused before gives the same message', () => {
  const base = () => parseYaml(fixtureChinook.get('ovdb.yaml'));
  assert.deepEqual(manifestProblems(base()), []);
  const bad = (change) => { const manifest = base(); change(manifest); return manifestProblems(manifest); };
  // the earlier form keeps every message it had
  assert.deepEqual(bad((m) => { m.recordsets = []; }), ['recordsets must be a non-empty list of names']);
  assert.deepEqual(bad((m) => { m.recordsets = ['a/b']; }), ['recordsets name "a/b" must be at most 256 characters and contain no slash, backslash or control character, and cannot be a dot path segment']);
  assert.deepEqual(bad((m) => { m.recordset_entities = null; }), ['recordset_entities must map native recordset names to ModelSpec entity names']);
  assert.deepEqual(bad((m) => { m.recordset_entities = { Ghost: 'Album' }; }), ['recordset_entities names "Ghost", which is not in recordsets']);
  assert.deepEqual(bad((m) => { m.recordset_entities = { Album: 'Album', Artist: 'Album' }; }), ['recordset_entities maps both "Album" and "Artist" to ModelSpec entity Album; mappings must be one-to-one']);
  assert.deepEqual(bad((m) => { m.recordset_entities = { Album: '../x' }; }), ['recordset_entities value for "Album" must be a ModelSpec entity name (nonblank, no dot or reserved kind word)']);
  // another identifier is refused, saying which two are read
  assert.deepEqual(bad((m) => { m.format = 'ovdb-manifest/draft-3'; }), ['format must be ovdb-manifest/draft-1 or ovdb-manifest/draft-2, got "ovdb-manifest/draft-3"']);
  assert.deepEqual(bad((m) => { delete m.format; }), ['format must be ovdb-manifest/draft-1 or ovdb-manifest/draft-2, got undefined']);
  // a map item under the earlier identifier says what the new form is; nothing else is said about the key
  const problems = bad((m) => { m.recordsets = ['Album', { name: 'Artist', record_type: 'Artist' }]; m.recordset_entities = { Artist: 'Artist' }; });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /recordsets item 2 is a map, but ovdb-manifest\/draft-1 lists recordsets by name only; record_type: and columns: are read under format: ovdb-manifest\/draft-2/);
  // the new form: a bare name, a map; the key recordset_entities is not read
  assert.deepEqual(bad((m) => { m.format = 'ovdb-manifest/draft-2'; m.recordsets = ['Album', { name: 'Order Details', record_type: 'OrderDetails', columns: { 'Unit Price': { field: 'UnitPrice' } } }]; }), []);
  assert.match(bad((m) => { m.format = 'ovdb-manifest/draft-2'; m.recordset_entities = {}; })[0], /recordset_entities is not read under format: ovdb-manifest\/draft-2/);
  assert.match(bad((m) => { m.format = 'ovdb-manifest/draft-2'; m.recordsets = [{ name: 'Album' }]; m.recordset_entities = { Album: 'Album' }; })[0], /recordset_entities and record_type both state the mapping/);
  assert.match(bad((m) => { m.format = 'ovdb-manifest/draft-2'; m.recordsets = [{ name: 'a/b' }]; })[0], /^recordsets name "a\/b" must be at most 256/);
  assert.match(bad((m) => { m.format = 'ovdb-manifest/draft-2'; m.recordsets = []; })[0], /recordsets must be a non-empty list/);
});

test('a manifest in the new form is read through the same mapping: the index, the bindings and the checks do not see the form', async () => {
  const earlier = world({ publisher: (files) => { orderDetailsModel(files); orderDetailsMeaning(files); manifestEdit((manifest) => { manifest.recordsets.push('Order Details'); manifest.recordset_entities = { 'Order Details': 'OrderDetails' }; })(files); } });
  const current = world({ publisher: (files) => { orderDetailsModel(files); orderDetailsMeaning(files); draft2([...chinookNames(), { name: 'Order Details', record_type: 'OrderDetails' }])(files); } });
  assert.deepEqual(await problemsOf(earlier), []);
  assert.deepEqual(await problemsOf(current), []);
  const [before] = (await index(earlier)).databases;
  const [after] = (await index(current)).databases;
  // the two worlds are two repositories, so the commit in a meaning's address differs; everything the mapping decides is the same
  const shape = (database) => database.recordsets.map((recordset) => ({ ...recordset, meanings: recordset.meanings.map((entry) => [entry.concept, entry.role]), fields: recordset.fields.map((entry) => ({ ...entry, meanings: entry.meanings.map((meaning) => [meaning.concept, meaning.role]) })) }));
  assert.deepEqual(shape(after), shape(before));
  const details = after.recordsets.find((recordset) => recordset.name === 'Order Details');
  assert.equal(details.modelRecordType, 'OrderDetails');
  assert.deepEqual(details.meanings.map((entry) => [entry.concept, entry.role]), [['order-detail', 'entity']]);
  assert.deepEqual(field(after, 'Order Details', 'UnitPrice').meanings.map((entry) => entry.concept), ['order-detail-price']);
  // a reference to a record type that a recordset renames points at that recordset's own name
  const renamed = world({ publisher: draft2(chinookNames().map((name) => (name === 'Employee' ? { name: 'staff', record_type: 'Employee' } : name))) });
  assert.deepEqual(await problemsOf(renamed), []);
  assert.equal(field((await index(renamed)).databases[0], 'Customer', 'SupportRepId').references, 'staff');
});

test('the new form: a record type the model lacks, a record type that no recordset has, and the same record type twice are each refused', async () => {
  const names = chinookNames();
  expectProblem(await problemsOf(world({ publisher: draft2(names.map((name) => (name === 'Employee' ? { name: 'staff', record_type: 'Worker' } : name))) })), /recordsets names record types that are not in the model file: staff \(record type Worker\)/);
  expectProblem(await problemsOf(world({ publisher: draft2(names.map((name) => (name === 'Employee' ? { name: 'staff', record_type: 'Worker' } : name))) })), /recordsets lacks the record types of the model: Employee/);
  expectProblem(await problemsOf(world({ publisher: draft2(names.filter((name) => name !== 'Genre')) })), /recordsets lacks the record types of the model: Genre/);
  expectProblem(await problemsOf(world({ publisher: draft2([...names, { name: 'clients', record_type: 'Customer' }]) })), /recordsets "Customer" and "clients" both have the record type Customer/);
});

test('a column that is listed holds a field of its record type, and the index does not yet carry its name', async () => {
  const columns = (listed) => draft2(chinookNames().map((name) => (name === 'Customer' ? { name: 'customers', record_type: 'Customer', columns: listed } : name)));
  const w = world({ publisher: columns({ first_name: { field: 'FirstName' } }) });
  assert.deepEqual(await problemsOf(w), []);
  const customers = (await index(w)).databases[0].recordsets.find((recordset) => recordset.name === 'customers');
  assert.equal(customers.modelRecordType, 'Customer');
  assert.ok(customers.fields.some((entry) => entry.name === 'FirstName'), 'a later step gives the item the column\'s name and a modelField');
  expectProblem(await problemsOf(world({ publisher: columns({ first_name: { field: 'GivenName' } }) })), /recordsets "customers": column "first_name" holds "GivenName", but Customer has no field "GivenName"/);
  expectProblem(await problemsOf(world({ publisher: columns({ LastName: { field: 'FirstName' } }) })), /column "LastName" is also the name of the field LastName of Customer/);
  assert.deepEqual(await problemsOf(world({ publisher: columns({ LastName: { field: 'FirstName' }, FirstName: { field: 'LastName' } }) })), [], 'two fields may swap their column names');
  expectProblem(await problemsOf(world({ publisher: columns({ first_name: { field: 'FirstName.Initial' } }) })), /no reader of the model reads a component yet, so "Initial" cannot be read in FirstName/);
  expectProblem(await problemsOf(world({ publisher: columns({ first_name: 'FirstName' }) })), /column "first_name" must be a map with field/);
});

test('the notice about recordset_entities is a warning: it names the key, changes no verdict, and is not given when the key is not written', async () => {
  const capture = () => { const lines = { out: [], err: [] }; return { lines, io: { out: (line) => lines.out.push(line), err: (line) => lines.err.push(line) } }; };
  const withKey = world({ publisher: (files) => { orderDetailsModel(files); manifestEdit((manifest) => { manifest.recordsets.push('Order Details'); manifest.recordset_entities = { 'Order Details': 'OrderDetails' }; })(files); } });
  const run = capture();
  writeFileSync(join(withKey.dir, 'index.json'), await buildIndex(options(withKey)));
  assert.equal(await runCheck(options(withKey), run.io), 0);
  const notices = withoutSpellingNotices(run.lines.err);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^warning: databases\/\$records\/chinook\.yaml: ovdb\.yaml: recordset_entities is the earlier form of the mapping and is still read; under format: ovdb-manifest\/draft-2 the same is one record_type: line under each recordset/);
  // an empty key draws it too; no key, and the new form, do not
  const empty = world({ publisher: manifestEdit((manifest) => { manifest.recordset_entities = {}; }) });
  assert.equal(withoutSpellingNotices((await checkDirectory(options(empty))).warnings).length, 1);
  assert.deepEqual(withoutSpellingNotices((await checkDirectory(options(world()))).warnings), []);
  assert.deepEqual(withoutSpellingNotices((await checkDirectory(options(world({ publisher: draft2(chinookNames()) })))).warnings), []);
});

test('source names retain punctuation while legacy binding references retain their grammar', () => {
  const parsed = parseModelSpec(JSON.stringify({ modelspec: '1.0-draft', module: { name: 'northwind' }, entities: {
    OrderDetails: { properties: { UnitPrice: { type: 'decimal' } } },
  } }));
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.entities.get('OrderDetails').properties[0].name, 'UnitPrice');
  assert.equal(parseModelRef('modelspec:///northwind.OrderDetails')?.name, 'OrderDetails');
  for (const ref of [
    'modelspec:///northwind.Order%2FDetails',
    'modelspec:///northwind.Order%2EDetails',
    'modelspec:///northwind.Order%2fDetails',
    'modelspec:///northwind.Order%2520Details%20',
  ]) assert.equal(parseModelRef(ref), null, ref);
  for (const name of ['', 'Order.Details', '\u0085']) {
    const invalid = parseModelSpec(JSON.stringify({ modelspec: '1.0-draft', module: { name: 'northwind' }, entities: {
      [name]: { properties: { Id: { type: 'int' } } },
    } }));
    assert.notDeepEqual(invalid.problems, [], JSON.stringify(name));
  }
});

test('the licence is the data licence, and a recordset has a url only when the manifest gives a recordset_page template', async () => {
  const [other] = (await index(world({ publisher: manifestEdit((manifest) => { manifest.licences.data = 'CC-BY-4.0'; }) }))).databases;
  assert.equal(other.licence, 'CC-BY-4.0', 'licences.data, not licences.model (MIT)');
  const [plain] = (await index(world({ publisher: manifestEdit((manifest) => { delete manifest.deployment.recordset_page; }) }))).databases;
  for (const recordset of plain.recordsets) assert.ok(!('url' in recordset), `${recordset.name} has no url: the url is never built by appending to deployment.url`);
  const [templated] = (await index(world({ publisher: manifestEdit((manifest) => { manifest.deployment.recordset_page = 'https://cloud.openvaultdb.com/x/{name}/rows'; }) }))).databases;
  assert.equal(templated.recordsets.find((recordset) => recordset.name === 'Album').url, 'https://cloud.openvaultdb.com/x/Album/rows');
  for (const [recordsetPage, problem] of [['https://cloud.openvaultdb.com/x', /must contain \{name\} exactly once/], ['https://cloud.openvaultdb.com/{name}/{name}', /must contain \{name\} exactly once/], ['http://cloud.openvaultdb.com/{name}', /must be https, not http/]]) {
    expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.deployment.recordset_page = recordsetPage; }) })), new RegExp(`ovdb\\.yaml: deployment\\.recordset_page ${problem.source}`));
  }
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { delete manifest.licences.data; }) })), /ovdb\.yaml: licences\.data is required/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.deployment.discovery = 'https://cloud.openvaultdb.com/.well-known/openvaultdb'; }) })), /deployment\.discovery must be on the same origin as url \(https:\/\/chinookdb\.com\)/);
});

test('the extends chain runs nearest first through bare ids and addresses, and values_of may name a concept of the database itself', async () => {
  const w = world();
  const [chinook] = (await index(w)).databases;
  const employee = chinook.recordsets.find((recordset) => recordset.name === 'Employee').meanings[0];
  assert.deepEqual(employee.extends.map((entry) => `${entry.graph}:${entry.concept}`), ['core:employee', 'core:person']);
  assert.deepEqual(employee.extends.map((entry) => entry.address), [`${coreAddress}/employee?ref=${w.corePin}`, `${coreAddress}/person?ref=${w.corePin}`]);
  const manager = field(chinook, 'Employee', 'ReportsTo').meanings.find((meaning) => meaning.concept === 'manager');
  assert.equal(manager.extends[0].concept, 'manager');
  // The values_of entry carries its own chain, so a page for a broader concept still finds the field.
  assert.deepEqual(manager.values_of, {
    graph: 'chinook', concept: 'employee', label: 'Employee', address: `${chinookAddress}/employee?ref=${w.publisher.commit}`,
    extends: [
      { graph: 'core', concept: 'employee', label: 'Employee', address: `${coreAddress}/employee?ref=${w.corePin}` },
      { graph: 'core', concept: 'person', label: 'Person', address: `${coreAddress}/person?ref=${w.corePin}` },
    ],
  });
});

// What a concept page's "In OVDB databases" section lists: every meaning whose concept, extends chain or values_of
// (or that entry's own extends chain) names the concept.
const carriers = (database, graph, concept) => {
  const names = (entry) => entry && entry.graph === graph && entry.concept === concept;
  const found = [];
  for (const recordset of database.recordsets) {
    for (const [fieldName, meanings] of [[undefined, recordset.meanings], ...recordset.fields.map((entry) => [entry.name, entry.meanings])]) {
      if (meanings.some((m) => names(m) || m.extends.some(names) || names(m.values_of) || m.values_of?.extends.some(names))) found.push(fieldName ? `${recordset.name}.${fieldName}` : recordset.name);
    }
  }
  return found;
};

test('a page for a broader concept finds a field through values_of and its extends chain alone (core Person finds Employee.ReportsTo)', async () => {
  const [chinook] = (await index(world())).databases;
  const person = carriers(chinook, 'core', 'person');
  assert.ok(person.includes('Employee.ReportsTo'), person.join(', '));
  assert.ok(person.includes('Customer.SupportRepId'), person.join(', '));
  assert.ok(carriers(chinook, 'core', 'employee').includes('Employee.ReportsTo'));
  assert.ok(carriers(chinook, 'chinook', 'employee').includes('Customer.SupportRepId'));
  assert.ok(!carriers(chinook, 'core', 'person').includes('Customer.Country'));
  assert.ok(carriers(chinook, 'core', 'country').includes('Invoice.BillingCountry'));
});

test('values_of is the concept\'s own values-of only, not inherited through extends', async () => {
  const w = world({
    publisher: meaningEdit((doc) => {
      doc.concepts.push({
        id: 'home-country', kind: 'attribute', of: 'customer', extends: 'customer-country', labels: { en: 'Home country' }, description: 'A narrower customer country.',
        bindings: [{ model: 'modelspec:///chinook.Customer', property: 'State', role: 'value' }],
      });
    }),
  });
  const [chinook] = (await index(w)).databases;
  const [home] = field(chinook, 'Customer', 'State').meanings;
  assert.deepEqual(home.extends.map((entry) => entry.concept), ['customer-country']);
  assert.ok(!('values_of' in home), 'the parent customer-country takes its values from core country; home-country does not say so itself');
});

test('model comes from the meaning file\'s models entry: its name is the ModelSpec module, its path a regular file at the commit', async () => {
  const [named] = (await index(world({ publisher: manifestEdit((manifest) => { manifest.model.name = 'chinook'; }) }))).databases;
  assert.deepEqual(named.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl' });
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.name = 'other'; }) })), /ovdb\.yaml: model\.name is other, but the ModelSpec at model\/chinook\.modelspec\.json is module chinook/);
  // Without model.hcl in the manifest the path still comes from the meaning file, never from the JSON.
  const [json] = (await index(world({ publisher: manifestEdit((manifest) => { delete manifest.model.hcl; }) }))).databases;
  assert.deepEqual(json.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl' });
});

test('model.path is refused unless it is a .modelspec.hcl regular file at the pinned commit that stays inside the repository', async () => {
  const models = (declared) => meaningEdit((doc) => { doc.models.chinook = declared; });
  const shape = /models must name the ModelSpec module chinook with a relative path that stays inside the repository/;
  // Refused before anything is read: escaping the repository, absolute, glob, pathspec magic, empty segments, not a string.
  for (const declared of ['../../outside.hcl', '../../../x.modelspec.hcl', '/etc/passwd', 'chinook.*.hcl', ':(icase)chinook.modelspec.hcl', 'model//chinook.modelspec.hcl', 'a b.modelspec.hcl', 42, null]) {
    expectProblem(await problemsOf(world({ publisher: models(declared) })), shape);
  }
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { delete doc.models; }) })), shape);
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { doc.models = ['chinook.modelspec.hcl']; }) })), shape);
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { doc.models = 'chinook.modelspec.hcl'; }) })), shape);
  // Only a model source: the JSON, the meaning file itself or any other file is not one.
  for (const declared of ['chinook.modelspec.json', 'chinook.meaning.yaml', 'chinook.modelspec.hcl.txt', 'checksums.json']) {
    expectProblem(await problemsOf(world({ publisher: models(declared) })), /must be a \.modelspec\.hcl file/);
  }
  expectProblem(await problemsOf(world({ publisher: (files) => files.delete('model/chinook.modelspec.hcl') })), /the chinook model model\/chinook\.modelspec\.hcl does not exist at commit/);
  expectProblem(await problemsOf(world({ publisher: models('other.modelspec.hcl') })), /the chinook model model\/other\.modelspec\.hcl does not exist at commit/);
  // A symbolic link is not a file of the repository.
  const link = world({ publisher: (files) => files.delete('model/chinook.modelspec.hcl'), publisherOptions: { symlinks: { 'model/chinook.modelspec.hcl': 'chinook.modelspec.json' } } });
  expectProblem(await problemsOf(link), /the chinook model model\/chinook\.modelspec\.hcl is not a regular file at commit/);
  // The manifest's model.hcl, when given, is the same file; it gets the same path rules.
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.hcl = 'model/other.modelspec.hcl'; }) })), /the chinook model is model\/chinook\.modelspec\.hcl, but ovdb\.yaml says model\.hcl is model\/other\.modelspec\.hcl/);
  for (const hcl of ['../outside.modelspec.hcl', '/abs.modelspec.hcl', 'model//x.modelspec.hcl', 'model/./x.modelspec.hcl', 'model/*.hcl', 'model/chinook.modelspec.json']) {
    expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.hcl = hcl; }) })), /ovdb\.yaml: model\.hcl must be a relative path inside the repository/);
  }
});

test('a models entry is joined to the meaning file\'s directory: ../x.hcl from model/sub/ is fine, leaving the repository is not', async () => {
  const nested = (files, declared) => {
    files.set('model/sub/chinook.meaning.yaml', stringifyYaml({ ...parseYaml(files.get('model/chinook.meaning.yaml')), models: { chinook: declared } }));
    files.delete('model/chinook.meaning.yaml');
    manifestEdit((manifest) => { manifest.meaning.file = 'model/sub/chinook.meaning.yaml'; })(files);
  };
  const registry = (graphs) => { graphs[0].meaning_files = ['model/sub/chinook.meaning.yaml']; };
  const inside = world({ publisher: (files) => nested(files, '../chinook.modelspec.hcl'), registry });
  const [chinook] = (await index(inside)).databases;
  assert.deepEqual(chinook.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl' });
  const escaping = world({ publisher: (files) => nested(files, '../../../chinook.modelspec.hcl'), registry });
  expectProblem(await problemsOf(escaping), /models must name the ModelSpec module chinook with a relative path that stays inside the repository/);
});

// ---- the model's address ----

test('model.address, when the manifest has one, is validated and emitted; databases that share it are of the same model', async () => {
  const own = 'modelspec://github.com/demo-db/chinook/chinook';
  const [withAddress] = (await index(world({ publisher: manifestEdit((manifest) => { manifest.model.address = own; }) }))).databases;
  assert.deepEqual(withAddress.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl', address: own });
  const [without] = (await index(world())).databases;
  assert.ok(!('address' in without.model), 'absent when the manifest has none');
  const refused = [
    ['modelspec://github.com/demo-db/chinook', /model\.address must be modelspec:\/\/\{host\}\/\{org\}\/\{repo\}\/\{module\}/],
    ['modelspec://github.com/demo-db/chinook/chinook/extra', /model\.address must be modelspec/],
    ['modelspec:///chinook', /model\.address must be modelspec/],
    ['https://github.com/demo-db/chinook/chinook', /model\.address must be modelspec/],
    ['modelspec://github.com/demo-db/chinook/chinook?ref=abc', /model\.address must be modelspec/],
    ['modelspec://github.com/demo-db/chinook/chinook#x', /model\.address must be modelspec/],
    ['modelspec://evil.example/demo-db/chinook/chinook', /must name a repository on github\.com/],
    ['modelspec://github.com/Demo-DB/Chinook/chinook', /must be written in lower case/],
    ['modelspec://github.com/someone/else/chinook', /names github\.com\/someone\/else, but the model's files are in github\.com\/demo-db\/chinook/],
    ['modelspec://github.com/demo-db/chinook/other', /names module other, but the ModelSpec at model\/chinook\.modelspec\.json is module chinook/],
    [`${own}?ref=${'a'.repeat(40)}`, /must not carry \?ref= when the model's files are in the same repository/],
  ];
  for (const [address, pattern] of refused) {
    expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.address = address; }) })), pattern);
  }
});

test('an address resolves at the commit its ?ref= pins, not at core\'s current commit', async () => {
  const w = world({
    extraCoreCommit: (core) => core.more(new Map([['geo.meaning.yaml', fixtureCore.get('geo.meaning.yaml').replace('en: Country\n', 'en: Nation\n')]])),
  });
  assert.notEqual(w.extraCore, w.corePin);
  const [chinook] = (await index(w)).databases;
  assert.equal(field(chinook, 'Customer', 'Country').meanings[0].values_of.label, 'Country');
  // Pinning the newer commit shows the newer label.
  const newer = world({
    pin: (core) => core.more(new Map([['geo.meaning.yaml', fixtureCore.get('geo.meaning.yaml').replace('en: Country\n', 'en: Nation\n')]])),
  });
  const [chinookNewer] = (await index(newer)).databases;
  assert.equal(field(chinookNewer, 'Customer', 'Country').meanings[0].values_of.label, 'Nation');
  assert.equal(field(chinookNewer, 'Customer', 'Country').meanings[0].values_of.address, `${coreAddress}/country?ref=${newer.corePin}`);
});

test('the index is deterministic and its checksum is the sha256 of the databases array', async () => {
  const w = world();
  const first = await buildIndex(options(w));
  const second = await buildIndex(options(w, { cacheDir: fresh('cache') }));
  assert.equal(first, second);
  const parsed = JSON.parse(first);
  assert.equal(parsed.checksum, `sha256:${createHash('sha256').update(JSON.stringify(parsed.databases)).digest('hex')}`);
  assert.ok(first.endsWith('}\n'));
  // Entries are written sorted by id whatever order they come in.
  const text = JSON.parse(indexText([{ id: 'b' }, { id: 'a' }]));
  assert.deepEqual(text.databases.map((entry) => entry.id), ['a', 'b']);
});

test('index.json that is missing or differs from what npm run index writes fails', async () => {
  const w = world();
  expectProblem((await checkDirectory(options(w))).problems, /^index\.json is missing/);
  await checked(w);
  writeFileSync(join(w.dir, 'index.json'), readFileSync(join(w.dir, 'index.json'), 'utf8').replace('Chinook music store', 'Chinook'));
  expectProblem((await checkDirectory(options(w))).problems, /^index\.json differs from what npm run index writes/);
});

test('buildIndex names every problem and writes nothing when one database fails', async () => {
  const w = world({ publisher: manifestEdit((manifest) => { manifest.url = 'https://chinookdb.com/ovdb/dbs/other'; }) });
  await assert.rejects(() => buildIndex(options(w)), /cannot build index\.json:\n  databases\/\$records\/chinook\.yaml: ovdb\.yaml: url is https:\/\/chinookdb\.com\/ovdb\/dbs\/other/);
});

// ---- the publisher repository ----

test('an unknown commit fails', async () => {
  const w = world({ record: (record) => { record.commit = '0c34c1a3e0616fa53810916503b3bf3c8a925800'; } });
  expectProblem(await problemsOf(w), /^databases\/\$records\/chinook\.yaml: commit 0c34c1a3e0616fa53810916503b3bf3c8a925800 is not in the history of main/);
});

test('a commit that is not on the default branch fails, even though the host would serve it', async () => {
  const w = world({ publisherOptions: { side: new Map([['extra.txt', 'only on a side branch\n']]) } });
  // The side commit really is fetchable from the repository; it is just not main's.
  assert.doesNotThrow(() => openCommit(w.publisher.url, w.publisher.sideCommit, w.cacheDir));
  writeFileSync(join(w.dir, 'databases', '$records', 'chinook.yaml'), stringifyYaml({ ...realRecord, commit: w.publisher.sideCommit }));
  expectProblem(await problemsOf(w), /^databases\/\$records\/chinook\.yaml: commit [0-9a-f]{40} is not in the history of main, the default branch of https:\/\/github\.com\/demo-db\/chinook \(a commit only a fork or another branch has\)/);
});

test('OVDB.md must exist, parse, opt in and list the manifest by explicit path', async () => {
  expectProblem(await problemsOf(world({ publisher: (files) => files.delete('OVDB.md') })), /OVDB\.md: OVDB\.md .*does not exist at commit/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('OVDB.md', '# no frontmatter\n') })), /OVDB\.md has no YAML frontmatter/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('OVDB.md', '---\novdb: 2\npublish: [./ovdb.yaml]\n---\n') })), /OVDB\.md: ovdb must be 1/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('OVDB.md', '---\novdb: 1\npublish: [./other.yaml]\n---\n') })), /OVDB\.md does not list \.\/ovdb\.yaml in publish \(it lists \.\/other\.yaml\)/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('OVDB.md', '---\novdb: 1\npublish: ["./*.yaml", "./ovdb.yaml"]\n---\n') })), /OVDB\.md: publish entry "\.\/\*\.yaml" must be an explicit path/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('OVDB.md', '---\novdb: 1\npublish: ["../ovdb.yaml"]\n---\n') })), /publish entry "\.\.\/ovdb\.yaml" must be an explicit path starting with \.\//);
});

test('a listed file that is a symbolic link is refused, never read through', async () => {
  const w = world({ publisher: (files) => files.delete('OVDB.md'), publisherOptions: { symlinks: { 'OVDB.md': '/etc/hosts' } } });
  expectProblem(await problemsOf(w), /OVDB\.md: OVDB\.md .*is not a regular file at commit .*symbolic link/);
});

test('the manifest needs its required fields, and its url, id and graph must agree with the record', async () => {
  const missing = await problemsOf(world({ publisher: manifestEdit((manifest) => { delete manifest.deployment.engine; delete manifest.licences; manifest.format = 'ovdb-manifest/draft-0'; }) }));
  expectProblem(missing, /ovdb\.yaml: format must be ovdb-manifest\/draft-1/);
  expectProblem(missing, /ovdb\.yaml: deployment\.engine is required/);
  expectProblem(missing, /ovdb\.yaml: licences\.model is required/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.url = 'https://chinookdb.com/ovdb/dbs/other'; }) })), /ovdb\.yaml: url is https:\/\/chinookdb\.com\/ovdb\/dbs\/other, but the record's url is https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.id = 'other'; }) })), /ovdb\.yaml: id is other, but the record id is chinook/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.meaning.graph.id = 'core'; }) })), /ovdb\.yaml: meaning\.graph\.id is core, but the record's meaning_graph is chinook/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.publisher.repository = 'https://github.com/someone/else'; }) })), /publisher\.repository is https:\/\/github\.com\/someone\/else, but the record's repository/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.modelspec = '../outside.json'; }) })), /ovdb\.yaml: model\.modelspec is required/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.modelspec = 'model/missing.json'; }) })), /model\.modelspec model\/missing\.json does not exist at commit/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('ovdb.yaml', ': : not yaml [') })), /ovdb\.yaml is not valid YAML/);
});

test('recordsets map one-to-one to ModelSpec entities', async () => {
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.recordsets = manifest.recordsets.filter((name) => name !== 'Genre'); }) })), /ovdb\.yaml: recordsets lacks ModelSpec entities: Genre/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.recordsets.push('Ghost'); }) })), /ovdb\.yaml: recordsets names things that do not map to ModelSpec entities: Ghost/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.recordsets.push('Genre'); }) })), /ovdb\.yaml: recordsets lists a name twice/);
});

test('the meaning licence the manifest states is the one the meaning file declares', async () => {
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.licences.meaning = 'MIT'; }) })), /licences\.meaning is MIT, but model\/chinook\.meaning\.yaml declares CC0-1\.0/);
});

test('invalid JSON fails source parsing; an empty model fails dataset coverage', async () => {
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('model/chinook.modelspec.json', '{') })), /model\/chinook\.modelspec\.json: is not JSON/);
  expectProblem(await problemsOf(world({ publisher: (files) => files.set('model/chinook.modelspec.json', '{"modelspec":"1","module":{"name":"chinook"},"entities":{}}') })), /cannot publish dataset field lists: the model has no records/);
  const broken = parseModelSpec(JSON.stringify({ modelspec: '1', module: { name: 'm' }, entities: { A: { key: ['x'], properties: { x: { entity: 'Missing' } } } } }));
  assert.match(broken.problems.join('\n'), /A\.x references entity Missing/);
});

// ---- both spellings of ModelSpec ----

// A model in the current spelling (format 1.0-draft-2: records, fields, record), word for word and in the same order
// what `modelspec rewrite --write` makes of the JSON of one in the earlier spelling (format 1.0-draft: entities,
// properties, entity).
const renamedKeys = (object, names) => Object.fromEntries(Object.entries(object).map(([key, value]) => [names[key] ?? key, value]));
const mapValues = (object, change) => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, change(value)]));
const currentSpellingOf = (doc) => ({
  ...renamedKeys(doc, { entities: 'records' }),
  modelspec: '1.0-draft-2',
  records: mapValues(doc.entities, (record) => ({ ...renamedKeys(record, { properties: 'fields' }), fields: mapValues(record.properties, (member) => renamedKeys(member, { entity: 'record' })) })),
});
const inCurrentSpelling = edited('model/chinook.modelspec.json', (text) => JSON.stringify(currentSpellingOf(JSON.parse(text))));
const spellingNotices = (lines) => lines.filter((line) => line.includes('is in the earlier ModelSpec spelling'));
// An index entry without the commits of the local repositories the world made, which differ from one world to the next.
const withoutCommits = (result) => JSON.stringify(result).replace(/[0-9a-f]{40}/g, '<commit>');

test('parseModelSpec reads the current spelling as the earlier one, and says which it read', () => {
  const earlier = { modelspec: '1.0-draft', module: { name: 'shop' }, entities: {
    Customer: { key: ['id'], properties: { id: { type: 'int' }, country: { type: 'string' }, referrer: { entity: 'Customer' } } },
    Invoice: { properties: { total: { type: 'decimal' }, customer: { entity: 'Customer' } } },
  } };
  const readEarlier = parseModelSpec(JSON.stringify(earlier));
  const readCurrent = parseModelSpec(JSON.stringify(currentSpellingOf(earlier)));
  assert.deepEqual(readEarlier.problems, []);
  assert.deepEqual(readCurrent.problems, []);
  assert.equal(JSON.parse(JSON.stringify(currentSpellingOf(earlier))).modelspec, '1.0-draft-2');
  assert.equal(readEarlier.earlierSpelling, true);
  assert.equal(readCurrent.earlierSpelling, false);
  const view = (model) => ({ module: model.module, records: [...model.entities].map(([name, record]) => [name, record.properties]) });
  assert.deepEqual(view(readCurrent), view(readEarlier), 'the same module and field view, with source vocabulary retained separately');
  assert.notEqual(readCurrent.source.text, readEarlier.source.text);
  assert.deepEqual([...readCurrent.entities.keys()], ['Customer', 'Invoice']);
  assert.deepEqual(readCurrent.entities.get('Customer').properties, [{ name: 'id', type: 'int' }, { name: 'country', type: 'string' }, { name: 'referrer', type: 'reference', references: 'Customer' }]);
  // a version this reader does not know is read as it always was, in the earlier words, and is not reported
  const other = parseModelSpec(JSON.stringify({ ...earlier, modelspec: '1' }));
  assert.deepEqual(view(other), view(readEarlier));
  assert.equal(other.earlierSpelling, false);
});

test('parseModelSpec refuses what the format refuses, in either spelling, and names it', () => {
  const earlier = (extra = {}) => ({ modelspec: '1.0-draft', module: { name: 'shop' }, entities: { A: { properties: { id: { type: 'int' }, self: { entity: 'A' } } } }, ...extra });
  const current = (extra = {}) => ({ ...currentSpellingOf(earlier()), ...extra });
  const problems = (doc) => parseModelSpec(JSON.stringify(doc)).problems.join('\n');
  assert.equal(problems(earlier()), '');
  assert.equal(problems(current()), '');
  // the identifier decides the vocabulary: a key of the other one is an error, wherever it is
  assert.match(problems(current({ entities: {} })), /"entities" is a key of format 1\.0-draft; this document says "1\.0-draft-2", where it is "records"/);
  assert.match(problems(earlier({ records: {} })), /"records" is a key of format 1\.0-draft-2; this document says "1\.0-draft", where it is "entities"/);
  assert.match(problems({ ...current(), records: { A: { properties: { id: { type: 'int' } } } } }), /record A: "properties" is a key of format 1\.0-draft/);
  assert.match(problems({ ...earlier(), entities: { A: { fields: { id: { type: 'int' } } } } }), /entity A: "fields" is a key of format 1\.0-draft-2/);
  assert.match(problems({ ...current(), records: { A: { fields: { self: { entity: 'A' } } } } }), /A\.self: "entity" is a key of format 1\.0-draft;/);
  assert.match(problems({ ...earlier(), entities: { A: { properties: { self: { record: 'A' } } } } }), /A\.self: "record" is a key of format 1\.0-draft-2;/);
  assert.match(problems({ ...current(), records: { A: { fields: { self: { record: 'A', entity: 'A' } } } } }), /A\.self: "entity" is a key of format 1\.0-draft;/, 'a member with both reference words');
  // a document with only the other vocabulary's key has no record types in its own
  assert.match(problems({ modelspec: '1.0-draft-2', module: { name: 'shop' }, entities: earlier().entities }), /is a key of format 1\.0-draft;/);
  assert.match(problems({ modelspec: '1.0-draft', module: { name: 'shop' }, records: current().records }), /is a key of format 1\.0-draft-2;/);
  // removed and reserved constructs, by the word that names them
  for (const [word, pattern] of [['collections', /collections field was removed/], ['recordsets', /recordsets field was removed/], ['projections', /projections field is reserved/], ['migrations', /migrations field is reserved/]]) {
    assert.match(problems(earlier({ [word]: {} })), pattern, word);
    assert.match(problems(current({ [word]: {} })), pattern, word);
  }
  // `records` joined the words that no concept may be called
  for (const name of ['records', 'entities', 'components', 'enums', 'collections', 'recordsets']) {
    assert.match(problems(earlier({ entities: { [name]: { properties: { id: { type: 'int' } } } } })), new RegExp(`entity name "${name}" is a reserved word`), name);
    assert.match(problems(current({ records: { [name]: { fields: { id: { type: 'int' } } } } })), new RegExp(`record name "${name}" is a reserved word`), name);
  }
  // the other checks speak in the words of the document
  assert.match(problems(current({ records: { A: { fields: { self: { record: 'Missing' } } } } })), /A\.self references record Missing, which the ModelSpec does not have/);
  assert.match(problems(current({ records: { A: { fields: { self: {} } } } })), /A\.self has neither a type nor a record/);
  assert.equal(problems(current({ records: { A: {} } })), '');
  assert.equal(problems(current({ records: { 'a b': { fields: { id: { type: 'int' } } } } })), '');
  assert.equal(problems(current({ records: { A: { fields: { 'x y': { type: 'int' } } } } })), '');
  assert.match(problems(earlier({ entities: { A: { properties: { self: {} } } } })), /A\.self has neither a type nor an entity/);
  // a document that is not an object is still a problem, never an exception
  for (const text of ['null', '[]', '"x"', '5']) assert.notDeepEqual(parseModelSpec(text).problems, [], text);
});

test('a database whose model is in the current spelling is checked and indexed exactly like the same model in the earlier one', async () => {
  const earlier = world();
  const current = world({ publisher: inCurrentSpelling });
  assert.equal(JSON.parse(readFileSync(join(current.publisher.dir, 'model/chinook.modelspec.json'), 'utf8')).modelspec, '1.0-draft-2');
  assert.deepEqual(await problemsOf(current), []);
  const [fromEarlier] = (await index(earlier)).databases;
  const [fromCurrent] = (await index(current)).databases;
  assert.equal(withoutCommits(fromCurrent), withoutCommits(fromEarlier), 'the entry is the same, byte for byte, with the same keys (recordsets with modelRecordType, fields)');
  assert.ok(fromCurrent.recordsets.length > 0 && fromCurrent.recordsets.every((recordset) => typeof recordset.modelRecordType === 'string' && !Object.hasOwn(recordset, 'modelEntity')));
  assert.ok(!JSON.stringify(fromCurrent).includes('modelEntity'), 'the index writes modelRecordType and no longer the earlier modelEntity');
  // the whole index text, not just the entry
  const textOf = async (w) => (await buildIndex(options(w))).replace(/"checksum": "sha256:[0-9a-f]{64}"/, '"checksum": "<sha256>"').replace(/[0-9a-f]{40}/g, '<commit>');
  assert.equal(await textOf(current), await textOf(earlier));
});

test('an earlier spelling is reported with a warning that names the command, once per model file; the current spelling is not; the exit status is the same', async () => {
  const capture = () => { const lines = { out: [], err: [] }; return { lines, io: { out: (line) => lines.out.push(line), err: (line) => lines.err.push(line) } }; };
  const earlier = world();
  const run = capture();
  writeFileSync(join(earlier.dir, 'index.json'), await buildIndex(options(earlier)));
  assert.equal(await runCheck(options(earlier), run.io), 0);
  assert.deepEqual(run.lines.out, ['ok: 1 database checked']);
  assert.equal(run.lines.err.length, 1);
  assert.match(run.lines.err[0], /^warning: databases\/\$records\/chinook\.yaml: model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook is in the earlier ModelSpec spelling \(format 1\.0-draft: entities, properties\); it is still read\. Run modelspec rewrite --write <folder> on the folder that holds it to move it to 1\.0-draft-2$/);
  // the index command prints the same notice and writes the same file
  const writing = capture();
  assert.equal(await runIndex(options(earlier), writing.io), 0);
  assert.deepEqual(writing.lines.err, run.lines.err);
  assert.deepEqual(writing.lines.out, ['wrote index.json']);

  const current = world({ publisher: inCurrentSpelling });
  const quiet = capture();
  writeFileSync(join(current.dir, 'index.json'), await buildIndex(options(current)));
  assert.equal(await runCheck(options(current), quiet.io), 0);
  assert.deepEqual(quiet.lines.err, []);
  assert.deepEqual(quiet.lines.out, ['ok: 1 database checked']);

  // a notice never turns a failing run into a passing one, or the other way round
  const broken = world({ publisher: (files) => files.set('model/chinook.modelspec.json', files.get('model/chinook.modelspec.json').replace('"entities"', '"records"')) });
  const failing = capture();
  assert.equal(await runCheck(options(broken), failing.io), 1);
  assert.deepEqual(spellingNotices(failing.lines.err), [], 'a model that is refused is not reported as read');
  assert.ok(failing.lines.err.some((line) => /^error: databases\/\$records\/chinook\.yaml: model\/chinook\.modelspec\.json: .*"records" is a key of format 1\.0-draft-2/.test(line)), failing.lines.err.join('\n'));
});

test('a model shared by two databases is reported once, and a shared model in the current spelling is read like one in the earlier', async () => {
  const w = sharedWorld({ chinook: chinookNamesModel });
  const { problems, warnings } = await checkDirectory(sharedOptions(w));
  assert.deepEqual(problems.filter((problem) => !problem.startsWith('index.json')), []);
  const notices = spellingNotices(warnings);
  assert.equal(notices.length, 1, notices.join('\n'));
  // chinook-acme sorts before chinook: the first record to read the file reports it
  assert.match(notices[0], /^databases\/\$records\/chinook-acme\.yaml: model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook is in the earlier ModelSpec spelling/);
  // the same two databases with the model in the current spelling: nothing to report, and the same entries
  const current = sharedWorld({ chinook: { ...chinookNamesModel, publisher: (files) => { chinookNamesModel.publisher(files); inCurrentSpelling(files); } } });
  const result = await checkDirectory(sharedOptions(current));
  assert.deepEqual(result.problems.filter((problem) => !problem.startsWith('index.json')), []);
  assert.deepEqual(spellingNotices(result.warnings), []);
  const [chinook, acme] = (await sharedIndex(current)).databases;
  const [earlierChinook, earlierAcme] = (await sharedIndex(sharedWorld({ chinook: chinookNamesModel }))).databases;
  assert.equal(withoutCommits(chinook), withoutCommits(earlierChinook));
  assert.equal(withoutCommits(acme), withoutCommits(earlierAcme));
});

test('the Directory reports a source schema of a representation contract that is in the earlier spelling', async () => {
  const w = representationWorld();
  const { problems, warnings } = await checkDirectory(options(w, { representationDependencies: w.dependencies }));
  assert.deepEqual(problems.filter((problem) => !problem.startsWith('index.json')), []);
  const notices = spellingNotices(warnings);
  assert.equal(notices.length, 2, notices.join('\n'));
  assert.ok(notices.some((notice) => /: input\.modelspec\.json of github\.com\/example\/input is in the earlier ModelSpec spelling/.test(notice)), notices.join('\n'));
  assert.ok(notices.some((notice) => /: model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook is in the earlier ModelSpec spelling/.test(notice)), notices.join('\n'));
});

// ---- the MeaningGraph registry ----

test('the meaning graph must be registered in the MeaningGraph registry, for this repository', async () => {
  expectProblem(await problemsOf(world({ registry: (graphs) => graphs.splice(0, 1) })), /meaning_graph chinook is not registered in the MeaningGraph registry \(the test registry\)/);
  expectProblem(await problemsOf(world({ registry: (graphs) => { graphs[0].repository = 'https://github.com/someone/else'; graphs[0].address = 'meaning://github.com/someone/else'; } })), /meaning_graph chinook is registered for https:\/\/github\.com\/someone\/else, not for https:\/\/github\.com\/demo-db\/chinook/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.meaning.graph.address = 'meaning://github.com/datatug/other'; }) })), /meaning\.graph\.address is meaning:\/\/github\.com\/datatug\/other, but the MeaningGraph registry registers chinook as meaning:\/\/github\.com\/demo-db\/chinook/);
  expectProblem(await problemsOf(world({ registry: (graphs) => { graphs[0].meaning_files = ['other.meaning.yaml']; } })), /meaning\.file model\/chinook\.meaning\.yaml is not one of the meaning files the MeaningGraph registry lists for chinook/);
});

test('the MeaningGraph registry index must be readable and match its checksum, or the build fails loudly', async () => {
  const ok = (body, status = 200) => async () => ({ ok: status === 200, status, text: async () => body });
  await assert.rejects(() => loadMeaningRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl: ok('', 404) }), /cannot read the MeaningGraph registry \(https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json\): HTTP 404/);
  await assert.rejects(() => loadMeaningRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl: async () => { throw new Error('offline'); }, retryDelayMs: 0 }), /cannot read the MeaningGraph registry \(https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json\): offline/);
  await assert.rejects(() => loadMeaningRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl: ok('not json') }), /the MeaningGraph registry \(https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json\) is not JSON/);
  await assert.rejects(() => loadMeaningRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl: ok(JSON.stringify({ format: 'meaning-registry/draft-1', checksum: 'sha256:00', graphs: [] })) }), /does not match its own checksum/);
  await assert.rejects(() => loadMeaningRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl: ok(JSON.stringify({ format: 'other/1', graphs: [] })) }), /expected meaning-registry\/draft-1/);
  const graphs = [];
  const good = JSON.stringify({ format: 'meaning-registry/draft-1', checksum: `sha256:${createHash('sha256').update(JSON.stringify(graphs)).digest('hex')}`, graphs });
  assert.equal((await loadMeaningRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl: ok(good) })).byId.size, 0);
});

test('checkDirectory reports an unreadable MeaningGraph registry as a problem and never falls back', async () => {
  const w = world();
  const { problems } = await checkDirectory({ ...options(w), meaningRegistry: undefined, loadRegistry: async () => { throw new Error('cannot read https://raw.githubusercontent.com/example/meaning/main/index.json: HTTP 503'); } });
  expectProblem(problems, /^MeaningGraph registry: cannot read https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json: HTTP 503/);
  await assert.rejects(() => buildIndex({ ...options(w), meaningRegistry: undefined, loadRegistry: async () => { throw new Error('offline'); } }), /cannot build index\.json:\n  MeaningGraph registry: offline/);
});

// ---- bindings and address resolution ----

test('every binding must name a real ModelSpec entity and property', async () => {
  const binding = (model, property, role = 'value') => meaningEdit((doc) => {
    doc.concepts.push({ id: 'extra', kind: 'attribute', labels: { en: 'Extra' }, description: 'x', bindings: [{ model, ...(property ? { property } : {}), role }] });
  });
  expectProblem(await problemsOf(world({ publisher: binding('modelspec:///chinook.Ghost', undefined, 'entity') })), /concept extra: binding modelspec:\/\/\/chinook\.Ghost names an entity that is not in the ModelSpec/);
  expectProblem(await problemsOf(world({ publisher: binding('modelspec:///chinook.Customer', 'Nope') })), /concept extra: binding modelspec:\/\/\/chinook\.Customer names property "Nope", which Customer does not have in the ModelSpec/);
  expectProblem(await problemsOf(world({ publisher: binding('modelspec:///other.Customer', 'Country') })), /names module other, but the ModelSpec at model\/chinook\.modelspec\.json is module chinook/);
  expectProblem(await problemsOf(world({ publisher: binding('modelspec://github.com/x/y/chinook.Customer', 'Country') })), /names a model outside this database/);
  expectProblem(await problemsOf(world({ publisher: binding('not a ref', 'Country') })), /is not a modelspec:\/\/\/\{module\}\.\{Entity\} reference/);
  expectProblem(await problemsOf(world({ publisher: binding('modelspec:///chinook.Customer', undefined, 'value') })), /with role value must name a property/);
});

// ---- meaning/draft-2: the builder reads field:, instances, reference, property and value-set, and writes what it always wrote ----

// A meaning file the way meaning/draft-2 spells it: the format line, the kind property for attribute, the binding
// key field for property, the roles instances and reference for entity and foreign-key, and (for the ids named)
// the kind value-set. Nothing else in the file changes.
const inDraft2 = (text, { valueSets = [] } = {}) => {
  const doc = parseYaml(text);
  doc.format = 'meaning/draft-2';
  for (const concept of doc.concepts) {
    if (concept.kind === 'attribute') concept.kind = 'property';
    if (valueSets.includes(concept.id)) concept.kind = 'value-set';
    for (const binding of concept.bindings ?? []) {
      if ('property' in binding) { binding.field = binding.property; delete binding.property; }
      binding.role = { entity: 'instances', 'foreign-key': 'reference' }[binding.role] ?? binding.role;
    }
  }
  return stringifyYaml(doc);
};
const draft2Publisher = edited('model/chinook.meaning.yaml', inDraft2);
const draft2Core = (files) => {
  for (const [path, text] of files) files.set(path, inDraft2(text, { valueSets: ['country', 'currency'] }));
};
// index.json of a world with the two commits that differ between worlds (the publisher's and core's) replaced, and
// the checksum line (a hash of the databases with those commits in them) left out.
const indexBytes = async (w) => (await buildIndex(options(w))).replaceAll(w.publisher.commit, '<publisher commit>').replaceAll(w.corePin, '<core commit>').replace(/^ {2}"checksum": ".*",\n/m, '');

test('a graph in meaning/draft-2 (field:, instances, reference, property, value-set) gives the index.json of the same graph in meaning/draft-1, byte for byte', async () => {
  const earlier = world();
  const current = world({ publisher: draft2Publisher, core: draft2Core });
  // the stand-ins really are in the new spelling
  const chinookText = readTree(current.publisher.dir).get('model/chinook.meaning.yaml');
  assert.match(chinookText, /^format: meaning\/draft-2$/m);
  assert.match(chinookText, /^\s+(- )?field: Country$/m);
  assert.match(chinookText, /role: instances/);
  assert.match(chinookText, /role: reference/);
  assert.match(chinookText, /kind: property/);
  assert.doesNotMatch(chinookText, /property: |role: entity|role: foreign-key|kind: attribute/);
  assert.match(readTree(current.core.dir).get('geo.meaning.yaml'), /id: country\n\s+kind: value-set/);
  assert.deepEqual(await problemsOf(current), []);
  const before = await indexBytes(earlier);
  const after = await indexBytes(current);
  assert.ok(before.includes('"concept": "customer-country"') && before.length > 10000);
  assert.equal(after, before);
  // the new role names are not written: index.json says entity and foreign-key as it always has
  assert.doesNotMatch(after, /"role": "(instances|reference)"/);
  assert.match(after, /"role": "entity"/);
  assert.match(after, /"role": "foreign-key"/);
  // a value set is reached through values-of and extends like an entity: customer-country takes its values from core's country
  const [database] = JSON.parse(after).databases;
  assert.equal(field(database, 'Customer', 'Country').meanings[0].values_of.concept, 'country');
  // and the check, which also compares the committed index.json, is satisfied by an index written from the new spelling
  const written = await checked(current);
  assert.deepEqual(written.problems, []);
});

test('the earlier and the current spelling can stand in one file; one concept bound twice by the two names of a role is one meaning', async () => {
  const mixed = meaningEdit((doc) => {
    doc.concepts.push(
      { id: 'extra', kind: 'property', labels: { en: 'Extra' }, description: 'x', bindings: [
        { model: 'modelspec:///chinook.Customer', field: 'Country', role: 'value' },
        { model: 'modelspec:///chinook.Customer', property: 'City', role: 'value' },
        { model: 'modelspec:///chinook.Customer', field: 'SupportRepId', role: 'reference' },
        { model: 'modelspec:///chinook.Customer', property: 'SupportRepId', role: 'foreign-key' },
      ] },
      { id: 'extra-set', kind: 'value-set', labels: { en: 'Extra set' }, description: 'x', bindings: [
        { model: 'modelspec:///chinook.Genre', role: 'instances' },
        { model: 'modelspec:///chinook.Genre', role: 'entity' },
      ] },
    );
  });
  const w = world({ publisher: mixed });
  assert.deepEqual(await problemsOf(w), []);
  const [database] = (await index(w)).databases;
  assert.deepEqual(field(database, 'Customer', 'Country').meanings.filter((entry) => entry.concept === 'extra').map((entry) => entry.role), ['value']);
  assert.deepEqual(field(database, 'Customer', 'City').meanings.filter((entry) => entry.concept === 'extra').map((entry) => entry.role), ['value']);
  assert.deepEqual(field(database, 'Customer', 'SupportRepId').meanings.filter((entry) => entry.concept === 'extra').map((entry) => entry.role), ['foreign-key']);
  assert.deepEqual(database.recordsets.find((recordset) => recordset.name === 'Genre').meanings.filter((entry) => entry.concept === 'extra-set').map((entry) => entry.role), ['entity']);
});

test('the checks on a binding hold in the new spelling: a field the record type lacks, a role that needs a field, both keys, an unknown role', async () => {
  const bound = (binding) => meaningEdit((doc) => { doc.concepts.push({ id: 'extra', kind: 'property', labels: { en: 'Extra' }, description: 'x', bindings: [{ model: 'modelspec:///chinook.Customer', ...binding }] }); });
  expectProblem(await problemsOf(world({ publisher: bound({ field: 'Nope', role: 'value' }) })), /concept extra: binding modelspec:\/\/\/chinook\.Customer names field "Nope", which Customer does not have in the ModelSpec/);
  expectProblem(await problemsOf(world({ publisher: bound({ field: ['Country'], role: 'value' }) })), /names field \["Country"\]/);
  expectProblem(await problemsOf(world({ publisher: bound({ role: 'reference' }) })), /with role reference must name a field/);
  expectProblem(await problemsOf(world({ publisher: bound({ role: 'value' }) })), /with role value must name a property/);
  expectProblem(await problemsOf(world({ publisher: bound({ role: 'instances', field: 'Nope' }) })), /names field "Nope"/);
  expectProblem(await problemsOf(world({ publisher: bound({ field: 'Country', property: 'Country', role: 'value' }) })), /concept extra: binding "modelspec:\/\/\/chinook\.Customer" names its field with both field and property; write one of them/);
  expectProblem(await problemsOf(world({ publisher: bound({ field: 'Country', role: 'record' }) })), /binding role "record" must be one of entity, instances, identifier, display-name, foreign-key, reference, value/);
});

test('an address that does not resolve fails: unregistered graph, no ?ref=, unknown or off-branch commit, unknown concept, a cycle', async () => {
  const country = `${coreAddress}/country`;
  // Sets customer-country's values-of to `to`, a string or a function of core's pinned commit.
  const valuesOf = (to) => (files, context) => meaningEdit((doc) => {
    doc.concepts.find((entry) => entry.id === 'customer-country')['values-of'] = typeof to === 'function' ? to(context.corePin) : to;
  })(files);
  expectProblem(await problemsOf(world({ publisher: valuesOf((pin) => `meaning://github.com/nobody/graph/country?ref=${pin}`) })), /concept customer-country: values-of: meaning:\/\/github\.com\/nobody\/graph is not registered in the MeaningGraph registry/);
  expectProblem(await problemsOf(world({ publisher: valuesOf(country) })), /concept customer-country: values-of: meaning:\/\/github\.com\/meaninggraph\/core needs a \?ref= pin/);
  expectProblem(await problemsOf(world({ publisher: valuesOf(`${country}?ref=main`) })), /a pin is a full 40-character commit id/);
  expectProblem(await problemsOf(world({ publisher: valuesOf(`${country}?ref=0c34c1a3e0616fa53810916503b3bf3c8a925800`) })), /meaning:\/\/github\.com\/meaninggraph\/core\?ref=0c34c1a3e0616fa53810916503b3bf3c8a925800: commit 0c34c1a3e0616fa53810916503b3bf3c8a925800 is not in the history of main/);
  expectProblem(await problemsOf(world({ publisher: valuesOf((pin) => `${coreAddress}/atlantis?ref=${pin}`) })), /atlantis\?ref=[0-9a-f]{40} names concept atlantis, which core does not have at/);
  // A commit that only a side branch of core has.
  const side = world({ coreSide: new Map([['extra.meaning.yaml', 'format: meaning/draft-1\nid: extra\nname: Extra\ndescription: x\nlicense: CC0-1.0\nconcepts: []\n']]), pin: (core) => core.sideCommit });
  expectProblem(await problemsOf(side), /is not in the history of main, the default branch of https:\/\/github\.com\/meaninggraph\/core \(a commit only a fork or another branch has\)/);
  // extends that loops back.
  const loop = world({
    publisher: meaningEdit((doc) => {
      doc.concepts.find((entry) => entry.id === 'artist').extends = 'album';
      doc.concepts.find((entry) => entry.id === 'album').extends = 'artist';
    }),
  });
  expectProblem(await problemsOf(loop), /concept artist: extends returns to artist/);
});

// ---- the records ----

const directoryOf = (records) => ({ databases: records, maintainers: [{ key: 'trakhimenok', data: { name: 'x' } }] });
const recordWith = (change, key = 'chinook') => ({ key, file: `databases/$records/${key}.yaml`, data: { ...realRecord, ...change } });

test('the record as committed is well formed', () => {
  assert.deepEqual(recordProblems(readDirectory(root)), []);
});

test('records that are not well formed are refused before any git command runs', async () => {
  const refused = [
    'http://github.com/demo-db/chinook',
    'git@github.com:demo-db/chinook.git',
    'ssh://git@github.com/demo-db/chinook',
    'https://github.com/demo-db/chinook.git',
    'https://github.com/demo-db/chinook.GIT',
    'https://github.com/demo-db/chinook/',
    'https://github.com/datatug',
    'https://github.com/demo-db/chinook/tree/main',
    'https://github.com/datatug/..',
    'https://github.com/./chinookdb',
    'https://www.github.com/demo-db/chinook',
    'https://user@github.com/demo-db/chinook',
    'https://github.com:443/demo-db/chinook',
    'https://127.0.0.1/demo-db/chinook',
    'https://evil.example/demo-db/chinook',
    'https://github.com/demo-db/chinook?x=1',
    'https://github.com/datatug/chinook db',
    'https://github.com/datatug/chinook;touch-pwned',
    'https://github.com/datatug/$(touch-pwned)',
    '--upload-pack=touch pwned',
    '-ohttps://github.com/demo-db/chinook',
    'file:///tmp/x',
    '',
    42,
  ];
  for (const repository of refused) {
    const problems = recordProblems(directoryOf([recordWith({ repository })]));
    expectProblem(problems, /repository must be an https URL of a repository on github\.com/);
    assert.equal(repositoryKey(repository), null, `${repository} is not a repository`);
    assert.equal(addressOf(repository), null);
  }
  assert.equal(repositoryKey('https://github.com/demo-db/chinook'), 'github.com/demo-db/chinook');
  assert.equal(addressOf('https://github.com/demo-db/chinook'), chinookAddress);
});

test('a record with a shell-shaped or option-shaped value never reaches git', async () => {
  const marker = join(scratch, 'pwned');
  const w = world({ record: (record) => { record.manifest = '--upload-pack=touch pwned'; record.commit = '--upload-pack=touch pwned'; } });
  const { problems } = await checkDirectory(options(w));
  expectProblem(problems, /commit must be a full 40-character lower-case commit id/);
  expectProblem(problems, /manifest must be a relative path inside the repository/);
  assert.ok(!problems.some((problem) => /cannot fetch|cannot read the history/.test(problem)), 'git was not asked about these values');
  assert.ok(!existsSync(marker) && !existsSync('pwned'));
  for (const manifest of ['../ovdb.yaml', '/etc/passwd', 'a/../../b', './ovdb.yaml', 'model/*.yaml', 'ovdb.yaml/', 'a b.yaml', 'a;b.yaml']) {
    expectProblem(recordProblems(directoryOf([recordWith({ manifest })])), /manifest must be a relative path inside the repository/);
  }
  expectProblem(recordProblems(directoryOf([recordWith({ commit: 'ABCDEF0c34c1a3e0616fa53810916503b3bf3c8a' })])), /commit must be a full 40-character lower-case commit id/);
  expectProblem(recordProblems(directoryOf([recordWith({ commit: 'abc123' })])), /commit must be a full 40-character lower-case commit id/);
});

test('ids, formats, statuses, urls and maintainers follow the record rules; a url is registered once', () => {
  expectProblem(recordProblems(directoryOf([recordWith({}, 'Chinook_DB')])), /id "Chinook_DB" must be lower-case letters, digits and single hyphens/);
  expectProblem(recordProblems(directoryOf([recordWith({ format: 'ovdb-directory/draft-2' })])), /format must be ovdb-directory\/draft-1/);
  expectProblem(recordProblems(directoryOf([recordWith({ status: 'live' })])), /status must be one of draft, published, deprecated/);
  expectProblem(recordProblems(directoryOf([recordWith({ maintainers: ['nobody'] })])), /maintainer nobody has no record in maintainers\//);
  expectProblem(recordProblems(directoryOf([recordWith({ meaning_graph: 'Not An Id' })])), /meaning_graph must be a MeaningGraph registry id/);
  for (const url of ['http://chinookdb.com/ovdb/dbs/chinook', 'https://chinookdb.com/ovdb/dbs/chinook?x=1', 'https://CHINOOKDB.com/ovdb/dbs/chinook', 'https://user@chinookdb.com/ovdb/x', 'chinookdb.com/ovdb/x', 'https://chinookdb.com/ovdb/x#y']) {
    expectProblem(recordProblems(directoryOf([recordWith({ url })])), /url (must|is not|contains)/);
  }
  expectProblem(recordProblems(directoryOf([recordWith({}), recordWith({ url: 'https://CHINOOKDB.com/ovdb/dbs/chinook'.replace('CHINOOKDB', 'chinookdb') }, 'chinook-again')])), /url https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook is registered under 2 ids \(chinook, chinook-again/);
});

test('distinct canonical URLs may not collapse to the same computed Directory path', () => {
  const first = recordWith({ url: 'https://example.org/db/northwind' }, 'northwind');
  const second = recordWith({ url: 'https://example.org/db/northwind/' }, 'northwind-alt');
  expectProblem(recordProblems(directoryOf([first, second])), /Directory path is shared by 2 database identities \(northwind, northwind-alt\)/);
});

test('a file in $records that is not <key>.yaml is a problem', async () => {
  const w = world({ directory: (dir) => writeFileSync(join(dir, 'databases', '$records', 'notes.txt'), 'x') });
  expectProblem(await problemsOf(w), /^databases\/\$records\/notes\.txt: a record is a <key>\.yaml file/);
});

// ---- git hardening ----

test('git only talks https unless the tests allow file', () => {
  const o = origin(new Map([['a.txt', 'a']]), { name: 'proto' });
  setGitProtocols('https');
  try {
    assert.throws(() => defaultBranch(o.url), /protocol|not allowed|transport/i);
  } finally { setGitProtocols('https:file'); }
  assert.equal(defaultBranch(o.url), 'main');
});

test('the global and system git configuration is ignored, and inherited GIT_ variables are dropped', () => {
  const o = origin(new Map([['a.txt', 'a']]), { name: 'config' });
  const config = join(fresh('home'), 'gitconfig');
  // An insteadOf rewrite would turn this unreachable URL into the real repository.
  writeFileSync(config, `[url "${o.url}"]\n\tinsteadOf = file:///nonexistent-origin\n`);
  const saved = { ...process.env };
  try {
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_DIR = join(scratch, 'not-a-repository');
    process.env.GIT_WORK_TREE = join(scratch, 'not-a-work-tree');
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'protocol.allow';
    process.env.GIT_CONFIG_VALUE_0 = 'never';
    const env = gitEnv();
    assert.equal(env.GIT_CONFIG_GLOBAL, devNull);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_WORK_TREE, undefined);
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_ALLOW_PROTOCOL, 'https:file');
    assert.throws(() => defaultBranch('file:///nonexistent-origin'), /does not appear to be a git repository|could not read|unable to|not a git repository/i);
    assert.equal(defaultBranch(o.url), 'main', 'a real URL still works with the inherited variables set');
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

test('a URL or commit that looks like an option is never read as one (--end-of-options), and nothing goes through a shell', () => {
  const marker = join(scratch, 'option-ran');
  assert.throws(() => defaultBranch(`--upload-pack=touch ${marker}`));
  assert.throws(() => openCommit(`--upload-pack=touch ${marker}`, 'a'.repeat(40), fresh('cache')));
  assert.throws(() => openCommit('file:///nonexistent', '--upload-pack=touch x', fresh('cache')), /is not a full commit id/);
  assert.ok(!existsSync(marker));
  // A path with shell metacharacters is just a path: execFileSync passes it as one argument.
  const hostile = join(scratch, 'dir with $(touch shell-ran) and ; touch shell-ran2 and `touch shell-ran3`');
  mkdirSync(hostile, { recursive: true });
  const o = origin(new Map([['a.txt', 'a']]), { name: 'shell' });
  cpSync(o.dir, hostile, { recursive: true });
  assert.equal(defaultBranch(`file://${hostile}`), 'main');
  const files = openCommit(`file://${hostile}`, o.commit, fresh('cache'));
  assert.equal(files.read('a.txt'), 'a');
  for (const name of ['shell-ran', 'shell-ran2', 'shell-ran3']) assert.ok(!existsSync(join(process.cwd(), name)) && !existsSync(join(hostile, name)));
});

test('openCommit reads regular files only, and expands * within one path segment', () => {
  const o = origin(new Map([['a.meaning.yaml', 'a'], ['sub/b.meaning.yaml', 'b'], ['plain.txt', 'p']]), { name: 'tree', symlinks: { 'link.meaning.yaml': 'plain.txt' } });
  const files = openCommit(o.url, o.commit, fresh('cache'));
  assert.deepEqual(files.match('*.meaning.yaml'), ['a.meaning.yaml', 'link.meaning.yaml']);
  assert.deepEqual(files.match('sub/*.meaning.yaml'), ['sub/b.meaning.yaml']);
  assert.deepEqual(files.match('plain.txt'), ['plain.txt']);
  assert.deepEqual(files.match('missing.txt'), []);
  assert.equal(files.status('plain.txt'), 'file');
  assert.equal(files.status('link.meaning.yaml'), 'link');
  assert.equal(files.status('nope'), 'missing');
  assert.throws(() => files.read('link.meaning.yaml'), /is not a regular file/);
  assert.equal(files.read('sub/b.meaning.yaml'), 'b');
});

test('the committed index.json has the documented shape and its own checksum', () => {
  const path = join(root, 'index.json');
  if (!existsSync(path)) return; // the first commit of a database adds it
  const committed = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(committed.format, 'ovdb-directory/draft-1');
  assert.equal(committed.checksum, `sha256:${createHash('sha256').update(JSON.stringify(committed.databases)).digest('hex')}`);
  const records = readDirectory(root).databases.map((record) => record.key).sort();
  // The index is sorted by `id` (the canonical url), not by record key: the two orders agree only while
  // every database is on one origin, so the record keys are compared as a set.
  assert.deepEqual(committed.databases.map((database) => database.recordId).sort(), records);
  assert.deepEqual(committed.databases.map((database) => database.id), readDirectory(root).databases.map((record) => record.data.url).sort());
  const pubsRecord = readDirectory(root).databases.find((record) => record.key === 'pubs');
  assert.ok(pubsRecord, 'the Pubs provider has a committed Directory record');
  assert.deepEqual(
    [pubsRecord.data.url, pubsRecord.data.repository, pubsRecord.data.commit, pubsRecord.data.manifest, pubsRecord.data.database_manifest, pubsRecord.data.meaning_graph],
    ['https://demodb.dev/pubs/', 'https://github.com/demo-db/pubs', 'e99ca33330a043e23b2c5a665356fb8ad8d0b508', 'ovdb.yaml', 'ovdb-database.json', 'pubs'],
  );
  const pubs = committed.databases.find((database) => database.recordId === 'pubs');
  assert.ok(pubs, 'the Pubs database appears in the generated index');
  assert.deepEqual([pubs.id, pubs.localId, pubs.directoryPath, pubs.serverDbBaseUrl, pubs.apiUrl], [
    'https://demodb.dev/pubs/',
    'pubs',
    '/ovdb/demodb.dev/pubs/',
    'https://demodb.dev/ovdb/db/pubs/',
    'https://demodb.dev/ovdb/v1/databases/pubs',
  ]);
  assert.deepEqual(pubs.recordsets.map((recordset) => recordset.name).sort(), [
    'authors', 'discounts', 'employee', 'jobs', 'pub_info', 'publishers',
    'roysched', 'sales', 'stores', 'titleauthor', 'titles',
  ]);
  for (const name of ['discounts', 'roysched']) {
    assert.ok(pubs.recordsets.some((recordset) => recordset.name === name), `${name} is present despite having no primary key`);
  }
  const sakilaRecord = readDirectory(root).databases.find((record) => record.key === 'sakila');
  assert.ok(sakilaRecord, 'the Sakila provider has a committed Directory record');
  assert.deepEqual(
    [sakilaRecord.data.url, sakilaRecord.data.repository, sakilaRecord.data.commit, sakilaRecord.data.manifest, sakilaRecord.data.database_manifest, sakilaRecord.data.meaning_graph],
    ['https://demodb.dev/sakila/', 'https://github.com/demo-db/sakila', '113e54ad83c3e003a4fd195c893f2b19a921435c', 'ovdb.yaml', 'ovdb-database.json', 'sakila'],
  );
  const sakila = committed.databases.find((database) => database.recordId === 'sakila');
  assert.ok(sakila, 'the Sakila database appears in the generated index');
  assert.deepEqual([sakila.id, sakila.localId, sakila.directoryPath, sakila.serverDbBaseUrl, sakila.apiUrl], [
    'https://demodb.dev/sakila/',
    'sakila',
    '/ovdb/demodb.dev/sakila/',
    'https://demodb.dev/ovdb/db/sakila/',
    'https://demodb.dev/ovdb/v1/databases/sakila',
  ]);
  assert.deepEqual(sakila.recordsets.map((recordset) => recordset.name), ['actor', 'address', 'category', 'city', 'country', 'customer', 'film', 'film_actor', 'film_category', 'film_text', 'inventory', 'language', 'payment', 'rental', 'staff', 'store']);
  assert.equal(readFileSync(path, 'utf8'), `${JSON.stringify(committed, null, 2)}\n`);
});

test('AdventureWorks and Employees Directory records pin their exact public providers', () => {
  const expected = [
    {
      recordId: 'adventureworks',
      url: 'https://demodb.dev/adventureworks/',
      repository: 'https://github.com/demo-db/adventureworks',
      commit: 'c91e06e9c12380e7709f66ab1e69cf7f858f67c1',
      meaningGraph: 'adventureworks',
      title: 'AdventureWorks OLTP',
    },
    {
      recordId: 'employees',
      url: 'https://demodb.dev/employees/',
      repository: 'https://github.com/demo-db/employees',
      commit: 'add7744ddc5cefc535a7cbb09b3dffee41811ade',
      meaningGraph: 'employees',
      title: 'Employees (browser edition)',
    },
  ];

  for (const source of expected) {
    const path = join(root, 'databases', '$records', `${source.recordId}.yaml`);
    const record = parseYaml(readFileSync(path, 'utf8'));
    assert.deepEqual({
      recordId: source.recordId,
      url: record.url,
      repository: record.repository,
      commit: record.commit,
      meaningGraph: record.meaning_graph,
      title: record.title,
    }, source);
    assert.equal(record.format, 'ovdb-directory/draft-1');
    assert.equal(record.status, 'draft', 'query access is not yet verified for these samples');
    assert.equal(record.manifest, 'ovdb.yaml');
    assert.equal(record.database_manifest, 'ovdb-database.json');
    assert.deepEqual(record.maintainers, ['trakhimenok']);
  }
});

// ---- chains, ids, spelling ----

const chainFile = (length) => stringifyYaml({
  format: 'meaning/draft-1', id: 'chain', name: 'Chain', description: 'A long chain.', license: 'CC0-1.0',
  concepts: Array.from({ length }, (_, n) => ({
    id: `l${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + (n % 26))}`,
    kind: 'entity',
    labels: { en: `Link ${n}` },
    description: 'x',
    ...(n < length - 1 ? { extends: `l${String.fromCharCode(97 + Math.floor((n + 1) / 26))}${String.fromCharCode(97 + ((n + 1) % 26))}` } : {}),
  })),
});
const deep = (concept) => (files, { corePin }) => meaningEdit((doc) => {
  doc.concepts.push({ id: 'deep', kind: 'entity', extends: `${coreAddress}/${concept}?ref=${corePin}`, labels: { en: 'Deep' }, description: 'x' });
})(files);

test('an extends chain over the limit is a problem, never silently cut', async () => {
  const long = world({ core: (files) => files.set('chain.meaning.yaml', chainFile(60)), publisher: deep('laa') });
  expectProblem(await problemsOf(long), /concept deep: extends chain is longer than 50 concepts/);
  const fine = world({ core: (files) => files.set('chain.meaning.yaml', chainFile(40)), publisher: deep('laa') });
  assert.deepEqual(await problemsOf(fine), []);
  const [chinook] = (await index(fine)).databases;
  assert.equal(chinook.recordsets.length, 11);
});

test('concept ids are validated and a concept without one is reported, in this database and in the graphs it reaches', async () => {
  const bindings = [{ model: 'modelspec:///chinook.Genre', role: 'entity' }];
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { doc.concepts.push({ id: 'Genre Thing?ref=evil', kind: 'entity', labels: { en: 'x' }, description: 'x', bindings }); }) })), /concept id "Genre Thing\?ref=evil" must be lower-case words joined by single hyphens/);
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { doc.concepts.push({ kind: 'entity', labels: { en: 'x' }, description: 'x', bindings }); }) })), /model\/chinook\.meaning\.yaml: concept #\d+ has no id/);
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { doc.concepts.push({ id: 7, kind: 'entity', bindings }); }) })), /concept #\d+ has no id/);
  expectProblem(await problemsOf(world({ publisher: meaningEdit((doc) => { doc.concepts.push(null); }) })), /concept #\d+ has no id/);
  // A foreign graph with a bad concept list is a problem, not an exception that ends the whole run.
  const mapping = world({ core: (files) => files.set('geo.meaning.yaml', 'format: meaning/draft-1\nid: geo\nname: Geo\ndescription: x\nlicense: CC0-1.0\nconcepts:\n  country: {kind: entity}\n') });
  expectProblem(await problemsOf(mapping), /geo\.meaning\.yaml: concepts must be a list/);
  const noId = world({ core: (files) => files.set('geo.meaning.yaml', 'format: meaning/draft-1\nid: geo\nname: Geo\ndescription: x\nlicense: CC0-1.0\nconcepts:\n  - kind: entity\n') });
  expectProblem(await problemsOf(noId), /geo\.meaning\.yaml: concept #1 has no id/);
  const badId = world({ core: (files) => files.set('geo.meaning.yaml', 'format: meaning/draft-1\nid: geo\nname: Geo\ndescription: x\nlicense: CC0-1.0\nconcepts:\n  - id: Country\n    kind: entity\n') });
  expectProblem(await problemsOf(badId), /concept id "Country" must be lower-case words joined by single hyphens/);
});

test('addresses use the canonical spelling the MeaningGraph registry registers, whatever case the record writes the repository in', async () => {
  const variant = 'https://github.com/Demo-DB/Chinook';
  const w = world({ record: (record) => { record.repository = variant; }, publisher: manifestEdit((manifest) => { delete manifest.publisher.repository; }) });
  w.urls.set(variant, w.publisher.url);
  const [chinook] = (await index(w)).databases;
  assert.equal(chinook.repository, variant, 'the record\'s own value is kept');
  assert.equal(chinook.meaning_graph.address, chinookAddress);
  const all = JSON.stringify(chinook.recordsets);
  assert.ok(!all.includes('DataTug') && !all.includes('ChinookDB'), 'no address uses the record\'s spelling');
  assert.equal(field(chinook, 'Customer', 'Country').meanings[0].address, `${chinookAddress}/customer-country?ref=${w.publisher.commit}`);
  // publisher.repository may differ only in case too.
  const same = world({ record: (record) => { record.repository = variant; } });
  same.urls.set(variant, same.publisher.url);
  assert.deepEqual(await problemsOf(same), []);
});

// ---- URL rules ----

test('public URLs are https only, without credentials, query or fragment, and never name an IP address, a local, internal or reserved host', () => {
  const refused = [
    ['http://example.com/ovdb/x', /must be https/], ['ftp://example.com/x', /must be https/], ['file:///etc/passwd', /must be https/],
    ['https://user:pw@example.com/x', /credentials/], ['https://user@example.com/x', /credentials/],
    ['https://example.com/x?a=1', /query/], ['https://example.com/x?', /query/], ['https://example.com/x#a', /fragment/], ['https://example.com/x#', /fragment/],
    ['https://127.0.0.1/x', /IP address/], ['https://127.1/x', /IP address/], ['https://0x7f.0.0.1/x', /IP address/], ['https://2130706433/x', /IP address/],
    ['https://017700000001/x', /IP address/], ['https://0/x', /IP address/], ['https://10.0.0.1/x', /IP address/], ['https://192.168.1.1/x', /IP address/],
    ['https://172.16.0.1/x', /IP address/], ['https://169.254.169.254/latest/meta-data', /IP address/], ['https://100.64.0.1/x', /IP address/],
    ['https://[::1]/x', /IP address/], ['https://[::ffff:7f00:1]/x', /IP address/], ['https://[fe80::1]/x', /IP address/], ['https://[fd00::1]/x', /IP address/],
    ['https://8.8.8.8/x', /IP address/],
    ['https://localhost/x', /ends with a dot|single-label|local, internal or reserved/], ['https://localhost./x', /ends with a dot|single-label|local, internal or reserved/], ['https://LOCALHOST/x', /ends with a dot|single-label|local, internal or reserved/],
    ['https://foo.localhost/x', /local, internal or reserved/], ['https://printer.local/x', /local, internal or reserved/], ['https://metadata.google.internal/x', /local, internal or reserved/],
    ['https://db.corp/x', /local, internal or reserved/], ['https://host.lan/x', /local, internal or reserved/], ['https://box.home.arpa/x', /local, internal or reserved/], ['https://nas/x', /single-label/],
    ['https://%6c%6f%63%61%6c%68%6f%73%74/x', /ends with a dot|single-label|local, internal or reserved/],
    ['https://example.com/%2e%2e/x', /percent escape|canonically/], ['https://EXAMPLE.com/x', /canonically/], ['https://example.com/a b', /whitespace|canonically/], ['https://example.com\\x', /backslash/],
    ['https://chinookdb.com./ovdb/x', /ends with a dot/], ['https://acme..com/ovdb/x', /empty label/], ['https://.acme.com/ovdb/x', /empty label|not a URL/],
    ['https://acme.com/ovdb//x', /empty path segment/], ['https://acme.com/ovdb/%63hinook', /percent escape in the path/], ['https://acme.com/a/%7Ex', /percent escape in the path/],
    ['https://kubernetes.default.svc/ovdb/x', /local, internal or reserved/], ['https://foo.home/ovdb/x', /local, internal or reserved/], ['https://foo.test/ovdb/x', /local, internal or reserved/],
    ['https://foo.example/ovdb/x', /local, internal or reserved/], ['https://foo.invalid/ovdb/x', /local, internal or reserved/], ['https://foo.onion/ovdb/x', /local, internal or reserved/],
    ['https://1.0.0.127.in-addr.arpa/x', /local, internal or reserved/],
    ['https://cloud.openvaultdb.com:8443/ovdb/dbs/chinook', /must not name a port/], ['https://cloud.openvaultdb.com:443/ovdb/dbs/chinook', /must not name a port \(not even :443\)/],
    ['https://cloud.openvaultdb.com:0/x', /must not name a port/], ['https://cloud.openvaultdb.com:/x', /must not name a port/], ['https://cloud.openvaultdb.com:2053', /must not name a port/],
    ['https://cloud.openvaultdb.com/ovdb%2Fdbs/chinook', /percent escape in the path/], ['https://cloud.openvaultdb.com/ovdb%2fdbs/chinook', /percent escape in the path/], ['https://cloud.openvaultdb.com/ovdb/a%20b', /percent escape in the path|whitespace/],
    ['', /not a URL/], ['not a url', /whitespace|not a URL/], [42, /not a URL/], [null, /not a URL/],
  ];
  for (const [value, pattern] of refused) {
    const problem = publicHttpsProblem(value);
    assert.ok(problem && pattern.test(problem), `${JSON.stringify(value)}: expected ${pattern}, got ${problem}`);
  }
  for (const accepted of ['https://example.com/x', 'https://cloud.openvaultdb.com/ovdb/dbs/chinook', 'https://ovdb.acme.com/sales', 'https://xn--bcher-kva.de/ovdb']) {
    assert.equal(publicHttpsProblem(accepted), null, accepted);
  }
  assert.match(publicHttpsProblem('https://example.com/x', { template: true }), /\{name\} exactly once/);
  const encodedName = encodePathSegment('Order Details');
  assert.equal(encodedName, 'Order%20Details');
  assert.equal(publicHttpsProblem(`https://cloud.openvaultdb.com/ovdb/${encodedName}`, { encodedPathSegment: encodedName }), null);
  assert.match(publicHttpsProblem('https://cloud.openvaultdb.com/ovdb/%2f', { encodedPathSegment: '%2f' }) ?? '', /canonically|non-canonical/);
  assert.match(publicHttpsProblem('https://cloud.openvaultdb.com/ovdb/%2F', { encodedPathSegment: '%2F' }) ?? '', /unsafe encoded path segment/);
  assert.match(publicHttpsProblem('https://cloud.openvaultdb.com/ovdb/%2E%2E', { encodedPathSegment: '%2E%2E' }) ?? '', /unsafe encoded path segment/);
  for (const template of ['https://169.254.169.{name}/latest', 'https://metadata.google.{name}/x', 'https://{name}.example.com/x', 'https://{name}@example.com/x', 'https://example.com:{name}/x', 'https://{name}']) {
    assert.match(publicHttpsProblem(template, { template: true }) ?? '', /\{name\} in the path only|exactly once|not a URL/, template);
  }
  assert.equal(publicHttpsProblem('https://example.com/{name}', { template: true }), null);
});

test('global canonical identity URLs do not depend on an OVDB marker in their path or host', () => {
  for (const url of ['https://example.com/sales', 'https://acme.com/ovdbx/sales', 'https://acme.com/xovdb/sales', 'https://ovdb.com/sales', 'https://ovdb.co.uk/sales', 'https://ovdb.com.au/sales', 'https://acme.ovdb/sales', 'https://notovdb.acme.com/sales', 'https://chinookdb.com/ovdb/dbs/chinook']) {
    assert.equal(urlProblem(url), null, url);
  }
  assert.equal(hasOvdbMarker('https://acme.com/ovdb'), true);
  assert.equal(hasOvdbMarker('https://example.com/sales'), false);
  for (const url of ['https://127.0.0.1/ovdb/x', 'https://localhost/ovdb/x', 'https://169.254.169.254/ovdb/x', 'https://[::1]/ovdb/x', 'https://intranet.local/ovdb/x']) {
    expectProblem(recordProblems(directoryOf([recordWith({ url })])), /url .*(IP address|local, internal or reserved|single-label)/);
  }
});

test('global database identities derive a safe Directory path without decoding encoded segments twice', () => {
  assert.equal(globalDatabaseIdProblem('https://demodb.dev/northwind/'), null);
  assert.equal(directoryPagePath('https://demodb.dev/northwind/'), '/ovdb/demodb.dev/northwind/');
  assert.equal(globalDatabaseIdProblem('https://example.org/db/northwind/'), null);
  assert.equal(directoryPagePath('https://example.org/db/northwind/'), '/ovdb/example.org/db/northwind/');
  assert.equal(globalDatabaseIdProblem('https://northwind.example.com/'), null);
  assert.equal(directoryPagePath('https://northwind.example.com/'), '/ovdb/northwind.example.com/');
  assert.equal(globalDatabaseIdProblem('https://northwind.example/'), null, 'a root global identity may use its dedicated publisher host');
  assert.equal(directoryPagePath('https://northwind.example/'), '/ovdb/northwind.example/');
  assert.equal(globalDatabaseIdProblem('https://acme.example.com/dbs/a.b'), null);
  assert.equal(directoryPagePath('https://acme.example.com/dbs/a.b'), '/ovdb/acme.example.com/dbs/a.b/');
  assert.equal(globalDatabaseIdProblem('https://chinookdb.com/ovdb/dbs/chinook'), null);
  assert.equal(directoryPagePath('https://chinookdb.com/ovdb/dbs/chinook'), '/ovdb/chinookdb.com/ovdb/dbs/chinook/');
  assert.equal(globalDatabaseIdProblem('https://data.example.org/Order%20Details/'), null);
  assert.equal(directoryPagePath('https://data.example.org/Order%20Details/'), '/ovdb/data.example.org/Order%20Details/');
  assert.equal(globalDatabaseIdProblem('https://data.example.org/a%20b/'), null);
  assert.equal(directoryPagePath('https://data.example.org/a%20b/'), '/ovdb/data.example.org/a%20b/');
  for (const url of [
    'http://demodb.dev/northwind/',
    'https://user@demodb.dev/northwind/',
    'https://demodb.dev/northwind/?token=x',
    'https://demodb.dev/northwind/#fragment',
    'https://localhost/northwind/',
    'https://demodb.dev/a/../northwind/',
    'https://demodb.dev/a/./northwind/',
    'https://demodb.dev/%2e%2e/',
    'https://demodb.dev/%252e%252e/',
    'https://demodb.dev/%25252e%25252e/',
    'https://demodb.dev/a%2Fb/',
    'https://demodb.dev/a%252Fb/',
    'https://demodb.dev/a%5Cb/',
    'https://demodb.dev/a%00b/',
    'https://demodb.dev/a//northwind/',
  ]) {
    assert.notEqual(globalDatabaseIdProblem(url), null, url);
    assert.throws(() => directoryPagePath(url), /invalid global database id/);
  }
});

test('every URL a manifest publishes is held to the same rules', async () => {
  const set = (change) => ({ publisher: manifestEdit(change) });
  const cases = [
    ['url', (manifest) => { manifest.url = 'https://127.0.0.1/ovdb/dbs/chinook'; }, /ovdb\.yaml: url https:\/\/127\.0\.0\.1 is an IP address|ovdb\.yaml: url 127\.0\.0\.1 is an IP address/],
    ['deployment.url ip', (manifest) => { manifest.deployment.url = 'https://169.254.169.254/latest'; }, /ovdb\.yaml: deployment\.url 169\.254\.169\.254 is an IP address/],
    ['deployment.url localhost', (manifest) => { manifest.deployment.url = 'https://localhost/ovdb/dbs/chinook'; }, /ovdb\.yaml: deployment\.url localhost is a single-label name/],
    ['deployment.url http', (manifest) => { manifest.deployment.url = 'http://cloud.openvaultdb.com/ovdb/dbs/chinook'; }, /ovdb\.yaml: deployment\.url must be https, not http/],
    ['deployment.url userinfo', (manifest) => { manifest.deployment.url = 'https://user:pw@cloud.openvaultdb.com/ovdb/dbs/chinook'; }, /ovdb\.yaml: deployment\.url must not contain credentials/],
    ['deployment.url query', (manifest) => { manifest.deployment.url = 'https://cloud.openvaultdb.com/ovdb/dbs/chinook?token=1'; }, /ovdb\.yaml: deployment\.url must not contain a query/],
    ['deployment.url fragment', (manifest) => { manifest.deployment.url = 'https://cloud.openvaultdb.com/ovdb/dbs/chinook#x'; }, /ovdb\.yaml: deployment\.url must not contain a fragment/],
    ['deployment.url internal', (manifest) => { manifest.deployment.url = 'https://metadata.google.internal/ovdb/x'; }, /ovdb\.yaml: deployment\.url metadata\.google\.internal is a local, internal or reserved name/],
    ['discovery', (manifest) => { manifest.deployment.discovery = 'https://10.0.0.5/.well-known/openvaultdb'; }, /ovdb\.yaml: deployment\.discovery 10\.0\.0\.5 is an IP address/],
    ['recordset_page ip', (manifest) => { manifest.deployment.recordset_page = 'https://127.0.0.1/{name}'; }, /ovdb\.yaml: deployment\.recordset_page 127\.0\.0\.1 is an IP address/],
    ['recordset_page ipv6', (manifest) => { manifest.deployment.recordset_page = 'https://[::1]/{name}'; }, /ovdb\.yaml: deployment\.recordset_page \[::1\] is an IP address/],
    ['recordset_page query', (manifest) => { manifest.deployment.recordset_page = 'https://cloud.openvaultdb.com/c?name={name}'; }, /ovdb\.yaml: deployment\.recordset_page must not contain a query/],
    ['publisher.url', (manifest) => { manifest.publisher.url = 'http://github.com/datatug'; }, /ovdb\.yaml: publisher\.url must be https, not http/],
  ];
  for (const [name, change, pattern] of cases) {
    const problems = await problemsOf(world(set(change)));
    assert.ok(problems.some((problem) => pattern.test(problem)), `${name}: expected ${pattern}, got:\n${problems.join('\n') || '(none)'}`);
  }
});

// ---- the git cache ----

const planted = (dir, marker) => {
  mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q', '--bare');
  writeFileSync(join(dir, 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  chmodSync(join(dir, 'hooks', 'reference-transaction'), 0o755);
};
const fires = (dir, marker) => {
  // Positive control: with plain git a ref update in that repository runs the hook.
  const tree = gitIn(dir, 'mktree');
  const commit = gitIn(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', tree, '-m', 'x');
  gitIn(dir, 'update-ref', 'refs/heads/control', commit);
  const ran = existsSync(marker);
  rmSync(marker, { force: true });
  return ran;
};

test('a hook in a repository found in the cache never runs', async () => {
  const w = world();
  const marker = join(scratch, `hook-ran-${count++}`);
  const branch = 'main';
  const url = w.urlFor(chinookUrl);
  const history = join(w.cacheDir, 'history');
  const target = historyPath(history, url, branch);
  planted(target, marker);
  assert.equal(fires(target, marker), true, 'the planted hook does run with plain git, so the test means something');
  const { problems } = await checkDirectory({ ...options(w), cacheDir: w.cacheDir });
  assert.deepEqual(problems.filter((problem) => !problem.startsWith('index.json')), []);
  assert.equal(existsSync(marker), false, 'the planted hook did not run during the check');
});

test('a cached repository whose configuration is not one this module writes, or whose objects are damaged, is thrown away and fetched again', async () => {
  const w = world();
  const cache = fresh('cache');
  // openCommit fills the cache; damage a stored object and read again.
  const first = openCommit(w.publisher.url, w.publisher.commit, cache);
  assert.match(first.read('OVDB.md'), /ovdb: 1/);
  const repo = readdirSync(cache).map((name) => join(cache, name)).find((path) => existsSync(join(path, 'HEAD')));
  assert.ok(repo && cacheRepoSound(repo, { commit: w.publisher.commit }));
  const objects = [];
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((entry) => { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else if (!path.includes(`${join(repo, 'objects')}/info`)) objects.push(path); });
  walk(join(repo, 'objects'));
  for (const path of objects) { chmodSync(path, 0o644); writeFileSync(path, 'damaged'); }
  assert.equal(cacheRepoSound(repo, { commit: w.publisher.commit }), false, 'fsck sees the damage');
  assert.match(openCommit(w.publisher.url, w.publisher.commit, cache).read('OVDB.md'), /ovdb: 1/, 'fetched again');
  assert.ok(cacheRepoSound(repo, { commit: w.publisher.commit }));
  // A configuration this module never writes is refused outright.
  for (const line of ['[core]\n\thooksPath = /tmp/evil', '[core]\n\tfsmonitor = /tmp/evil', '[url "file:///tmp/evil"]\n\tinsteadOf = https://github.com/', '[include]\n\tpath = /tmp/evil', '[alias]\n\tx = !touch pwned', '[protocol]\n\tallow = always']) {
    const sound = fresh('repo');
    gitIn(sound, 'init', '-q', '--bare');
    assert.equal(cacheRepoSound(sound), true);
    writeFileSync(join(sound, 'config'), `${readFileSync(join(sound, 'config'), 'utf8')}${line}\n`);
    assert.equal(cacheRepoSound(sound), false, line);
  }
  const alternates = fresh('repo');
  gitIn(alternates, 'init', '-q', '--bare');
  writeFileSync(join(alternates, 'objects', 'info', 'alternates'), `${scratch}\n`);
  assert.equal(cacheRepoSound(alternates), false, 'alternates');
  // Replace refs, grafts, links below the directory, and a shallow file that is not the pinned commit's.
  const odd = (name, change) => {
    const dir = fresh('repo');
    gitIn(dir, 'init', '-q', '--bare');
    assert.equal(cacheRepoSound(dir), true, name);
    change(dir);
    assert.equal(cacheRepoSound(dir), false, name);
  };
  odd('a replace ref', (dir) => { mkdirSync(join(dir, 'refs', 'replace'), { recursive: true }); writeFileSync(join(dir, 'refs', 'replace', 'a'.repeat(40)), `${'b'.repeat(40)}\n`); });
  odd('a packed replace ref', (dir) => writeFileSync(join(dir, 'packed-refs'), `${'b'.repeat(40)} refs/replace/${'a'.repeat(40)}\n`));
  odd('grafts', (dir) => { mkdirSync(join(dir, 'info'), { recursive: true }); writeFileSync(join(dir, 'info', 'grafts'), `${'a'.repeat(40)} ${'b'.repeat(40)}\n`); });
  odd('a symbolic link below the directory', (dir) => symlinkSync(scratch, join(dir, 'refs', 'heads', 'link')));
  odd('a symbolic link as a subdirectory', (dir) => { rmSync(join(dir, 'hooks'), { recursive: true, force: true }); symlinkSync(scratch, join(dir, 'hooks')); });
  odd('a shallow file in a whole history clone', (dir) => writeFileSync(join(dir, 'shallow'), `${'a'.repeat(40)}\n`));
  const shallow = fresh('repo');
  gitIn(shallow, 'init', '-q', '--bare');
  writeFileSync(join(shallow, 'shallow'), `${'a'.repeat(40)}\n`);
  assert.equal(cacheRepoSound(shallow, { commit: 'a'.repeat(40) }), true, 'the shallow file a one-commit fetch writes');
  assert.equal(cacheRepoSound(shallow, { commit: 'b'.repeat(40) }), false, 'a shallow file naming another commit');
});

test('a replace ref in a cached repository cannot make one commit read as another', async () => {
  const w = world();
  const cache = fresh('cache');
  openCommit(w.publisher.url, w.publisher.commit, cache);
  const repo = readdirSync(cache).map((name) => join(cache, name)).find((path) => existsSync(join(path, 'HEAD')));
  // Plant a replace ref for the pinned commit pointing at another commit made in the same repository.
  const tree = gitIn(repo, 'mktree');
  const other = gitIn(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', tree, '-m', 'other');
  mkdirSync(join(repo, 'refs', 'replace'), { recursive: true });
  writeFileSync(join(repo, 'refs', 'replace', w.publisher.commit), `${other}\n`);
  // The repository is not sound, so it is replaced, and the pinned commit's own files are read.
  assert.match(openCommit(w.publisher.url, w.publisher.commit, cache).read('OVDB.md'), /ovdb: 1/);
  assert.equal(existsSync(join(repo, 'refs', 'replace', w.publisher.commit)), false);
});

test('two runs that start on a cold cache at the same time both succeed', async () => {
  const w = world();
  const cache = fresh('cache');
  const script = `import { setGitProtocols, onBranch, openCommit, defaultBranch } from ${JSON.stringify(new URL('./lib/git.mjs', import.meta.url).href)};
    setGitProtocols('https:file');
    const [url, commit, cache] = process.argv.slice(1);
    const branch = defaultBranch(url);
    if (!onBranch(url, branch, commit, cache + '/history')) throw new Error('not on the branch');
    const files = openCommit(url, commit, cache + '/repositories');
    if (!/ovdb: 1/.test(files.read('OVDB.md'))) throw new Error('wrong content');`;
  for (let round = 0; round < 3; round += 1) {
    const roundCache = join(cache, `round-${round}`);
    const results = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => {
      execFile(process.execPath, ['--input-type=module', '-e', script, w.publisher.url, w.publisher.commit, roundCache], (error, stdout, stderr) => resolve({ error, stderr }));
    })));
    for (const { error, stderr } of results) assert.equal(error, null, stderr);
  }
});

test('a .cache in the checkout is never read as the cache: the default cache is per user, outside it, and a cache inside the checkout is refused', async () => {
  const w = world();
  const marker = join(scratch, `checkout-hook-ran-${count++}`);
  const dir = historyPath(join(w.dir, '.cache', 'history'), w.urlFor(chinookUrl), 'main');
  planted(dir, marker);
  const home = fresh('xdg');
  chmodSync(home, 0o700);
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = home;
  try {
    const { problems } = await checkDirectory({ ...options(w), cacheDir: undefined });
    assert.deepEqual(problems.filter((problem) => !problem.startsWith('index.json')), []);
    assert.equal(existsSync(marker), false);
    assert.ok(existsSync(join(home, 'ovdb-directory', 'history')), 'the cache went to the per-user directory');
    assert.equal(defaultCacheDir(), join(home, 'ovdb-directory'));
    assert.equal(statSync(join(home, 'ovdb-directory')).mode & 0o777, 0o700);
    chmodSync(join(home, 'ovdb-directory'), 0o777);
    assert.throws(() => defaultCacheDir(), /writable by others/);
    chmodSync(join(home, 'ovdb-directory'), 0o700);
    rmSync(join(home, 'ovdb-directory'), { recursive: true });
    symlinkSync(w.dir, join(home, 'ovdb-directory'));
    assert.throws(() => defaultCacheDir(), /not a directory/);
  } finally {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = saved;
  }
  const { problems } = await checkDirectory({ ...options(w), cacheDir: join(w.dir, '.cache') });
  expectProblem(problems, /the git cache .* is inside the checkout .*; it must live outside it/);
});

// ---- what reaches index.json ----

const modelEdit = (change) => edited('model/chinook.modelspec.json', (text) => { const doc = JSON.parse(text); change(doc); return JSON.stringify(doc); });

test('recordset URLs retain path-only templates and native-name rules while source field names remain literal', async () => {
  // The three ways a name used to change the host or path of the url.
  const cases = [
    ['https://169.254.169.{name}/latest/meta-data', '254', /\{name\} in the path only/],
    ['https://metadata.google.{name}/computeMetadata/v1', 'internal', /\{name\} in the path only/],
    ['https://cloud.openvaultdb.com/a/b/{name}/admin', '..', /recordsets name "\.\." must be at most 256 characters and contain no slash, backslash or control character, and cannot be a dot path segment/],
  ];
  for (const [template, entity, pattern] of cases) {
    const w = world({
      publisher: (files, context) => {
        manifestEdit((manifest) => { manifest.deployment.recordset_page = template; manifest.recordsets = manifest.recordsets.map((name) => (name === 'Genre' ? entity : name)); })(files, context);
        files.set('model/chinook.modelspec.json', files.get('model/chinook.modelspec.json').replaceAll('"Genre"', JSON.stringify(entity)));
      },
    });
    const problems = await problemsOf(w);
    expectProblem(problems, pattern);
    await assert.rejects(() => buildIndex(options(w)), /cannot build index\.json/);
  }
  // Source names and native URL path names have different contracts.
  for (const name of ['a.b', '', '\u0085']) {
    const w = world({ publisher: modelEdit((doc) => { doc.entities[name] = doc.entities.Genre; }) });
    expectProblem(await problemsOf(w), /entity name .* must be nonblank and contain no dot/);
  }
  for (const name of ['', '\u0085']) {
    const property = world({ publisher: modelEdit((doc) => { doc.entities.Genre.properties[name] = { type: 'string' }; }) });
    expectProblem(await problemsOf(property), /property name .* must be nonblank/);
  }
  const literalNames = ['<img src=x onerror=alert(1)>', 'a b', 'a/b', 'a.b', '1abc', 'caf\u00e9'];
  const literalFields = world({ publisher: modelEdit((doc) => {
    for (const name of literalNames) doc.entities.Genre.properties[name] = { type: 'string' };
  }) });
  const [literal] = (await index(literalFields)).databases;
  for (const name of literalNames) assert.equal(field(literal, 'Genre', name).name, name);
  expectProblem(await problemsOf(world({ publisher: modelEdit((doc) => { doc.entities.Genre.properties.Name.type = '<b>string</b>'; }) })), /has type "<b>string<\/b>", which is not a type name/);
  assert.deepEqual(parseModelSpec(JSON.stringify({ modelspec: '1.0-draft-2', module: { name: 'a-b' }, records: {} })).problems, []);
  // The generated urls of the real template are exactly the ones the manifest's template gives.
  const [chinook] = (await index(world())).databases;
  assert.equal(chinook.recordsets.find((recordset) => recordset.name === 'Genre').url, 'https://cloud.openvaultdb.com/ovdb/dbs/chinook/collections/Genre');
});

test('values a publisher writes are checked before they are published: engine, licences, labels, roles', async () => {
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.deployment.engine = '<script>'; }) })), /ovdb\.yaml: deployment\.engine is required/);
  for (const key of ['data', 'model', 'meaning']) {
    expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.licences[key] = 'MIT <b>'; }) })), new RegExp(`ovdb\\.yaml: licences\\.${key} is required`));
  }
  const concept = (extra) => meaningEdit((doc) => { doc.concepts.push({ id: 'extra', kind: 'attribute', labels: { en: 'Extra' }, description: 'x', bindings: [{ model: 'modelspec:///chinook.Customer', property: 'Country', role: 'value' }], ...extra }); });
  expectProblem(await problemsOf(world({ publisher: concept({ labels: { en: { nested: 'x' } } }) })), /concept extra: the en label must be a plain string/);
  expectProblem(await problemsOf(world({ publisher: concept({ labels: { en: 'a <b>bold</b> label' } }) })), /concept extra: the en label must be a plain string/);
  expectProblem(await problemsOf(world({ publisher: concept({ labels: { en: 'x'.repeat(201) } }) })), /the en label must be a plain string of at most 200/);
  expectProblem(await problemsOf(world({ publisher: concept({ labels: 'Extra' }) })), /concept extra: labels must map language codes to labels/);
  expectProblem(await problemsOf(world({ publisher: concept({ bindings: [{ model: 'modelspec:///chinook.Customer', property: 'Country', role: 'anything goes <b>' }] }) })), /binding role "anything goes <b>" must be one of entity, instances, identifier, display-name, foreign-key, reference, value/);
  expectProblem(await problemsOf(world({ publisher: concept({ bindings: [{ model: 'modelspec:///chinook.Customer', property: 'Country' }] }) })), /binding role undefined must be one of/);
});

test('malformed meaning data is a problem, never an exception that ends the run', async () => {
  const concept = (extra) => meaningEdit((doc) => { doc.concepts.push({ id: 'extra', kind: 'attribute', labels: { en: 'Extra' }, description: 'x', ...extra }); });
  const cases = [
    [concept({ bindings: { model: 'modelspec:///chinook.Customer', role: 'entity' } }), /concept extra: bindings must be a list/],
    [concept({ bindings: 'modelspec:///chinook.Customer' }), /concept extra: bindings must be a list/],
    [concept({ bindings: [null] }), /concept extra: every binding must be a mapping/],
    [concept({ bindings: ['x'] }), /concept extra: every binding must be a mapping/],
    [concept({ bindings: [[1]] }), /concept extra: every binding must be a mapping/],
    [concept({ bindings: [{ model: 'modelspec:///chinook.Customer', property: ['Country'], role: 'value' }] }), /names property \["Country"\]/],
    [concept({ bindings: [{ model: 'modelspec:///chinook.Customer', property: { a: 1 }, role: 'value' }] }), /names property \{"a":1\}/],
    [concept({ extends: 5 }), /concept extra: extends must be a concept reference/],
    [concept({ 'values-of': { a: 1 } }), /concept extra: values-of must be a concept reference/],
    [concept({ labels: null }), /labels must map language codes to labels/],
    [concept({ labels: [] }), /labels must map language codes to labels/],
    [meaningEdit((doc) => { doc.concepts.push([1, 2]); }), /concept #\d+ has no id/],
    [meaningEdit((doc) => { doc.models = null; }), /models must name the ModelSpec module chinook/],
    [meaningEdit((doc) => { doc.models = { chinook: { a: 1 } }; }), /models must name the ModelSpec module chinook/],
    [meaningEdit((doc) => { doc.concepts = { a: 1 }; }), /has no concepts list/],
    [(files) => files.set('model/chinook.meaning.yaml', '[1, 2, 3]'), /has no concepts list/],
    [(files) => files.set('model/chinook.meaning.yaml', 'null'), /has no concepts list/],
    [(files) => files.set('model/chinook.meaning.yaml', '"just a string"'), /has no concepts list/],
  ];
  for (const [publisher, pattern] of cases) {
    let problems;
    try { problems = await problemsOf(world({ publisher })); } catch (error) { assert.fail(`threw ${error.stack}`); }
    expectProblem(problems, pattern);
  }
});

// ---- a database whose model and meaning graph are published in other repositories ----

const hosterUrl = 'https://github.com/acme/chinook-hosting';
const hosterFile = 'databases/$records/chinook-acme.yaml';
const modelAddr = 'modelspec://github.com/demo-db/chinook/chinook';
const meaningOnlyUrl = 'https://github.com/acme/chinook-meaning';
const meaningOnlyAddress = 'meaning://github.com/acme/chinook-meaning';

const modelIndex = ({ commit, edit } = {}) => {
  const models = [{
    id: 'chinook', title: 'Chinook', status: 'draft', address: modelAddr, repository: chinookUrl, commit, module: 'chinook', licence: 'MIT',
    files: { source: 'model/chinook.modelspec.hcl', json: 'model/chinook.modelspec.json' }, maintainers: ['trakhimenok'],
  }];
  edit?.(models);
  const checksum = `sha256:${createHash('sha256').update(JSON.stringify(models)).digest('hex')}`;
  return indexModelRegistry({ format: 'modelspec-registry/draft-1', checksum, models }, 'the test ModelSpec registry');
};

const chinookEntities = Object.keys(JSON.parse(fixtureChinook.get('model/chinook.modelspec.json')).entities).sort();

// The hoster's manifest: no model files and no meaning file of its own, both pinned by address.
const hosterManifest = (w) => ({
  format: 'ovdb-manifest/draft-1',
  id: 'chinook-acme',
  title: 'Chinook at Acme',
  description: 'The Chinook sample database, hosted by Acme.',
  url: 'https://ovdb.acme.com/dbs/chinook',
  deployment: { url: 'https://cloud.acme.com/ovdb/dbs/chinook', engine: 'postgres', discovery: 'https://ovdb.acme.com/.well-known/openvaultdb', recordset_page: 'https://cloud.acme.com/ovdb/dbs/chinook/collections/{name}' },
  model: { address: `${modelAddr}?ref=${w.publisher.commit}` },
  meaning: { file: 'model/chinook.meaning.yaml', address: `${chinookAddress}?ref=${w.publisher.commit}`, graph: { id: 'chinook' } },
  publisher: { name: 'Acme', url: 'https://github.com/acme', repository: hosterUrl },
  licences: { data: 'ODbL-1.0' },
  recordsets: chinookEntities,
});

// The Chinook world of `world()` plus a second hoster of the same model, and the ModelSpec registry's index.
//   manifest(manifest, w): edits the hoster's manifest        hoster(files, w): edits the hoster's files
//   record(record, w):     edits the hoster's record           models(models):    edits the ModelSpec registry
//   meaningRepo(w):        puts the meaning graph in a repository of its own: { files, file }, registered as chinook-meaning
//   chinook:               options of world() (publisher, registry, publisherOptions, ...)
function sharedWorld({ manifest: editManifest, hoster: editHoster, record: editRecord, models, meaningRepo, chinook = {} } = {}) {
  const w = world(chinook);
  const manifest = hosterManifest(w);
  const record = {
    format: 'ovdb-directory/draft-1', title: 'Chinook at Acme', description: 'The Chinook sample database, hosted by Acme.', status: 'draft', url: manifest.url,
    repository: hosterUrl, commit: '', manifest: 'ovdb.yaml', meaning_graph: 'chinook', maintainers: ['trakhimenok'],
  };
  if (meaningRepo) {
    const { files, file } = meaningRepo(w);
    const meaningOrigin = origin(files, { name: 'meaning-only' });
    w.urls.set(meaningOnlyUrl, meaningOrigin.url);
    w.meaningRegistry = meaningIndex({
      chinook: w.publisher.commit,
      core: w.core.commit,
      edit: (graphs) => graphs.push({ id: 'chinook-meaning', title: 'Chinook meaning', kind: 'dataset', status: 'draft', address: meaningOnlyAddress, repository: meaningOnlyUrl, commit: meaningOrigin.commit, meaning_files: [file], maintainers: ['trakhimenok'] }),
    });
    manifest.meaning = { file, address: `${meaningOnlyAddress}?ref=${meaningOrigin.commit}`, graph: { id: 'chinook-meaning' } };
    record.meaning_graph = 'chinook-meaning';
  }
  editManifest?.(manifest, w);
  const files = new Map([['OVDB.md', '---\novdb: 1\npublish: [./ovdb.yaml]\n---\n'], ['ovdb.yaml', stringifyYaml(manifest)]]);
  editHoster?.(files, w);
  const hosterOrigin = origin(files, { name: 'hoster' });
  w.urls.set(hosterUrl, hosterOrigin.url);
  record.commit = hosterOrigin.commit;
  editRecord?.(record, w);
  writeFileSync(join(w.dir, hosterFile), stringifyYaml(record));
  w.modelRegistry = modelIndex({ commit: w.publisher.commit, edit: models });
  return { ...w, hoster: hosterOrigin };
}
const sharedOptions = (w, extra = {}) => options(w, { modelRegistry: w.modelRegistry, ...extra });
const sharedProblems = async (w, extra) => {
  const { problems } = await checkDirectory(sharedOptions(w, extra));
  return problems.filter((problem) => problem.startsWith(hosterFile));
};
const sharedIndex = async (w, extra) => JSON.parse(await buildIndex(sharedOptions(w, extra)));
const hosterManifestEdit = (change) => ({ manifest: change });
// Chinook's own manifest also names the model's address, as the real one does.
const chinookNamesModel = { publisher: manifestEdit((manifest) => { manifest.model.address = modelAddr; }) };

test('a second hoster of Chinook points at the published model and meaning graph and is listed under the same model', async () => {
  const w = sharedWorld({ chinook: chinookNamesModel });
  writeFileSync(join(w.dir, 'index.json'), await buildIndex(sharedOptions(w)));
  const checkedResult = await checkDirectory(sharedOptions(w));
  assert.deepEqual(checkedResult.problems, []);
  assert.deepEqual(withoutSpellingNotices(checkedResult.warnings), []);
  assert.equal(checkedResult.databases, 2);
  const result = await sharedIndex(w);
  assert.deepEqual(result.databases.map((database) => database.recordId), ['chinook', 'chinook-acme']);
  const [chinook, acme] = result.databases;
  // Both are databases of the same model: the same normalised address, without a pin.
  assert.equal(chinook.model.address, modelAddr);
  assert.equal(acme.model.address, modelAddr);
  // Chinook's model is in its own repository: no repository or commit. The hoster's model is elsewhere, at its pin.
  assert.deepEqual(chinook.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl', address: modelAddr });
  assert.deepEqual(acme.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl', address: modelAddr, repository: chinookUrl, commit: w.publisher.commit });
  // The hoster's own facts are its own.
  assert.equal(acme.url, 'https://ovdb.acme.com/dbs/chinook');
  assert.equal(acme.repository, hosterUrl);
  assert.equal(acme.commit, w.hoster.commit);
  assert.equal(acme.licence, 'ODbL-1.0', 'licences.data of the hoster, not the model licence');
  assert.deepEqual(acme.deployment, { url: 'https://cloud.acme.com/ovdb/dbs/chinook', engine: 'postgres' });
  assert.equal(acme.recordsets.find((recordset) => recordset.name === 'Track').url, 'https://cloud.acme.com/ovdb/dbs/chinook/collections/Track');
  // Fields and meanings are the model's and the meaning graph's, whoever hosts: the same as Chinook's, pin for pin.
  assert.deepEqual(acme.meaning_graph, chinook.meaning_graph);
  assert.deepEqual(acme.recordsets.map((recordset) => recordset.name), chinook.recordsets.map((recordset) => recordset.name));
  for (const [theirs, ours] of chinook.recordsets.map((recordset, position) => [recordset, acme.recordsets[position]])) {
    assert.deepEqual(ours.meanings, theirs.meanings, `${theirs.name} meanings`);
    assert.deepEqual(ours.fields, theirs.fields, `${theirs.name} fields`);
  }
  assert.equal(field(acme, 'Customer', 'Country').meanings[0].address, `${chinookAddress}/customer-country?ref=${w.publisher.commit}`, 'a meaning address carries the pinned commit of the graph repository');
  assert.equal(field(acme, 'Customer', 'Country').meanings[0].values_of.address, `${coreAddress}/country?ref=${w.corePin}`);
});

test('the ModelSpec registry is read only when a database names its model by address', async () => {
  let loads = 0;
  const loaderFor = (commit) => async () => { loads += 1; return modelIndex({ commit }); };
  const plain = world();
  assert.equal((await index(plain, { loadModelRegistry: loaderFor(plain.publisher.commit) })).databases.length, 1);
  assert.equal(loads, 0, 'a directory of own-model databases that name no address never reads it');
  const naming = world(chinookNamesModel);
  assert.equal((await index(naming, { loadModelRegistry: loaderFor(naming.publisher.commit) })).databases.length, 1);
  assert.equal(loads, 1, 'an own model that names its address reads it, to compare the model with the registered one');
  loads = 0;
  const shared = sharedWorld();
  assert.equal((await sharedIndex(shared, { modelRegistry: undefined, loadModelRegistry: loaderFor(shared.publisher.commit) })).databases.length, 2);
  assert.equal(loads, 1);
});

test('a pin that differs from the one a registry registers is a warning, not a problem, and the pinned commit is the one read', async () => {
  const w = sharedWorld({
    chinook: chinookNamesModel,
    manifest: (manifest, world_) => {
      const newer = world_.publisher.more(new Map([['NOTES.txt', 'newer than the registries\n']]));
      manifest.model.address = `${modelAddr}?ref=${newer}`;
      manifest.meaning.address = `${chinookAddress}?ref=${newer}`;
      world_.newer = newer;
    },
  });
  const warned = [];
  const { problems, warnings: allWarnings } = await checkDirectory(sharedOptions(w));
  const warnings = withoutSpellingNotices(allWarnings);
  assert.deepEqual(problems.filter((problem) => !problem.startsWith('index.json')), []);
  assert.equal(warnings.length, 2);
  expectProblem(warnings, new RegExp(`^${hosterFile.replace('$', '\\$')}: model\\.address pins [0-9a-f]{40}, but the ModelSpec registry registers ${modelAddr.replaceAll('/', '\\/')} at ${w.publisher.commit}; the pinned commit is read`));
  expectProblem(warnings, new RegExp(`meaning\\.address pins [0-9a-f]{40}, but the MeaningGraph registry registers chinook at ${w.publisher.commit}`));
  const result = JSON.parse(await buildIndex(sharedOptions(w, { onWarning: (warning) => warned.push(warning) })));
  assert.equal(withoutSpellingNotices(warned).length, 2);
  const acme = result.databases.find((database) => database.recordId === 'chinook-acme');
  assert.notEqual(acme.model.commit, w.publisher.commit);
  assert.ok(field(acme, 'Customer', 'Country').meanings[0].address.endsWith(`?ref=${acme.model.commit}`), 'meaning addresses carry the pinned commit of the graph repository');
});

test('a shared model\'s address must be registered in the ModelSpec registry, in the written form, and pinned', async () => {
  expectProblem(await sharedProblems(sharedWorld({ models: (models) => models.splice(0, 1) })), new RegExp(`${hosterFile.replace('$', '\\$')}: ovdb\\.yaml: model\\.address ${modelAddr.replaceAll('/', '\\/')} is not registered in the ModelSpec registry \\(the test ModelSpec registry\\)`));
  // The module is case-sensitive: another case is another module, which is not registered.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.model.address = `modelspec://github.com/demo-db/chinook/Chinook?ref=${w.publisher.commit}`; }))), /model\.address modelspec:\/\/github\.com\/demo-db\/chinook\/Chinook is not registered/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.model.address = `modelspec://github.com/demo-db/chinook/other?ref=${w.publisher.commit}`; }))), /model\.address modelspec:\/\/github\.com\/demo-db\/chinook\/other is not registered/);
  // The repository part is written in lower case.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.model.address = `modelspec://github.com/Demo-DB/Chinook/chinook?ref=${w.publisher.commit}`; }))), /model\.address .* must be written in lower case \(host, organisation and repository; the module name is case-sensitive\)/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.model.address = `modelspec://evil.example/demo-db/chinook/chinook?ref=${w.publisher.commit}`; }))), /model\.address .* must name a repository on github\.com/);
  // The pin is required, and is a full commit id.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.model.address = modelAddr; }))), /ovdb\.yaml: model\.address must carry \?ref=<40 hex> when the model is in another repository/);
  for (const ref of ['main', 'abc123', 'A'.repeat(40)]) {
    expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.model.address = `${modelAddr}?ref=${ref}`; }))), /model\.address must be modelspec:\/\/\{host\}\/\{org\}\/\{repo\}\/\{module\}\?ref=<40 hex>/);
  }
  // A commit that does not exist is not in the history of the default branch.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.model.address = `${modelAddr}?ref=${'0'.repeat(40)}`; }))), /model\.address pins commit 0{40}, which is not in the history of main, the default branch of https:\/\/github\.com\/demo-db\/chinook/);
  // The registry's own record has to be well formed.
  expectProblem(await sharedProblems(sharedWorld({ models: (models) => { models[0].repository = 'https://github.com/someone/else'; } })), /the ModelSpec registry's record for modelspec:\/\/github\.com\/demo-db\/chinook\/chinook is not well formed/);
  expectProblem(await sharedProblems(sharedWorld({ models: (models) => { models[0].files.source = 'model/chinook.modelspec.json'; } })), /is not well formed \(files\.source must be a \.modelspec\.hcl path/);
});

test('a shared meaning graph must be registered in the MeaningGraph registry, under the record\'s graph id, and pinned', async () => {
  expectProblem(await sharedProblems(sharedWorld({ chinook: { registry: (graphs) => graphs.splice(0, 1) } })), /ovdb\.yaml: meaning\.address meaning:\/\/github\.com\/demo-db\/chinook is not registered in the MeaningGraph registry \(the test registry\)/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.meaning.address = `meaning://github.com/nobody/graph?ref=${w.publisher.commit}`; }))), /meaning\.address meaning:\/\/github\.com\/nobody\/graph is not registered/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.meaning.address = `meaning://github.com/Demo-DB/Chinook?ref=${w.publisher.commit}`; }))), /meaning\.address .* must be written in lower case/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.meaning.address = chinookAddress; }))), /ovdb\.yaml: meaning\.address must carry \?ref=<40 hex>/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.meaning.address = `${chinookAddress}?ref=main`; }))), /meaning\.address must be meaning:\/\/\{host\}\/\{org\}\/\{repo\}\?ref=<40 hex>/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.meaning.address = `${chinookAddress}?ref=${'0'.repeat(40)}`; }))), /meaning\.address pins commit 0{40}, which is not in the history of main, the default branch of https:\/\/github\.com\/demo-db\/chinook/);
  // The record's graph id is the registry's id for the address.
  expectProblem(await sharedProblems(sharedWorld({ record: (record) => { record.meaning_graph = 'core'; }, manifest: (manifest) => { manifest.meaning.graph.id = 'core'; } })), /meaning\.address names meaning:\/\/github\.com\/demo-db\/chinook, which the MeaningGraph registry registers as chinook, but the record's meaning_graph is core/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.meaning.graph.id = 'core'; }))), /ovdb\.yaml: meaning\.graph\.id is core, but the record's meaning_graph is chinook/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.meaning.graph.address = 'meaning://github.com/datatug/other'; }))), /meaning\.graph\.address is meaning:\/\/github\.com\/datatug\/other, but meaning\.address names meaning:\/\/github\.com\/demo-db\/chinook/);
  // meaning.file is one the registry lists for the graph; and it is required.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.meaning.file = 'model/other.meaning.yaml'; }))), /meaning\.file model\/other\.meaning\.yaml is not one of the meaning files the MeaningGraph registry lists for chinook/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { delete manifest.meaning.file; }))), /ovdb\.yaml: meaning\.file \(the file of the graph, in the graph's repository, that binds the model\) is required/);
  expectProblem(await sharedProblems(sharedWorld({ chinook: { registry: (graphs) => { graphs[0].meaning_files = ['other.meaning.yaml']; } } })), /meaning\.file model\/chinook\.meaning\.yaml is not one of the meaning files/);
});

test('a pinned commit that is only on a side branch is refused for the model and for the meaning graph, though the host would serve it', async () => {
  const chinook = { publisherOptions: { side: new Map([['extra.txt', 'only on a side branch\n']]) } };
  const modelSide = sharedWorld({ chinook, manifest: (manifest, w) => { manifest.model.address = `${modelAddr}?ref=${w.publisher.sideCommit}`; } });
  assert.doesNotThrow(() => openCommit(modelSide.publisher.url, modelSide.publisher.sideCommit, modelSide.cacheDir));
  const refused = await sharedProblems(modelSide);
  expectProblem(refused, /ovdb\.yaml: model\.address pins commit [0-9a-f]{40}, which is not in the history of main, the default branch of https:\/\/github\.com\/demo-db\/chinook \(a commit only a fork or another branch has\)/);
  assert.ok(!refused.some((problem) => /meaning\.address pins/.test(problem)), 'only the model pin is off the branch');
  expectProblem(await sharedProblems(sharedWorld({ chinook, manifest: (manifest, w) => { manifest.meaning.address = `${chinookAddress}?ref=${w.publisher.sideCommit}`; } })), /ovdb\.yaml: meaning\.address pins commit [0-9a-f]{40}, which is not in the history of main/);
  await assert.rejects(() => buildIndex(sharedOptions(modelSide)), /cannot build index\.json/);
});

test('the two forms do not mix: local model files with a foreign address, a shared model with a local meaning file, and the keys of the other form', async () => {
  // Own model files and an address in another repository (pinned or not).
  const foreign = 'modelspec://github.com/acme/other/chinook';
  for (const address of [foreign, `${foreign}?ref=${'a'.repeat(40)}`]) {
    const problems = await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.model.address = address; }) }));
    expectProblem(problems, /model\.address names github\.com\/acme\/other, but the model's files are in github\.com\/demo-db\/chinook; a manifest with its own model files addresses its own repository\. To use a model published in another repository, remove the local model files and the local meaning file and pin model\.address and meaning\.address instead/);
  }
  // Own model files with a pinned meaning address: the meaning is local too.
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.meaning.address = `${chinookAddress}?ref=${'a'.repeat(40)}`; }) })), /ovdb\.yaml: meaning\.address is only for a shared model/);
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.recordsets_partial = true; }) })), /ovdb\.yaml: recordsets_partial is only for a shared model/);
  // A shared model whose meaning file is local (no meaning.address), or that has only model.address, or none of the two.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { delete manifest.meaning.address; }))), /ovdb\.yaml: meaning\.address is required when model\.address names a model in another repository/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { delete manifest.model; }))), /ovdb\.yaml: model must name the model by local files \(model\.modelspec\) or, for a model published in another repository, by model\.address with \?ref=<40 hex>/);
  // Naming this very repository by pin is not a shared model.
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.model.address = `modelspec://github.com/acme/chinook-hosting/chinook?ref=${w.publisher.commit}`; }))), /model\.address .* names this repository; a model or meaning file in the publisher's own repository is named by local files/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.meaning.address = `meaning://github.com/acme/chinook-hosting?ref=${w.publisher.commit}`; }))), /meaning\.address .* names this repository/);
  // Licences: the model's and the meaning's come from the registries; a repeated value must agree.
  const licensed = await sharedIndex(sharedWorld(hosterManifestEdit((manifest) => { manifest.licences.model = 'MIT'; })));
  assert.equal(licensed.databases.length, 2);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.licences.model = 'Apache-2.0'; }))), /licences\.model is Apache-2\.0, but the ModelSpec registry records "MIT" for modelspec:\/\/github\.com\/demo-db\/chinook\/chinook/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.licences.meaning = 'CC0-1.0'; }))), /licences\.meaning is CC0-1\.0, but the MeaningGraph registry records undefined for chinook/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { delete manifest.licences.data; }))), /ovdb\.yaml: licences\.data is required/);
});

test('a shared model is read at its pin: the registered module, the model file, the models entry of the meaning file and its bindings must agree', async () => {
  // The model file at the pin is another module than the registry registers.
  const json = JSON.parse(fixtureChinook.get('model/chinook.modelspec.json'));
  json.module.name = 'other';
  expectProblem(await sharedProblems(sharedWorld({ chinook: { publisher: (files) => files.set('model/chinook.modelspec.json', JSON.stringify(json)) } })), /model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook is module other, but the ModelSpec registry registers modelspec:\/\/github\.com\/demo-db\/chinook\/chinook as module chinook/);
  expectProblem(await sharedProblems(sharedWorld({ chinook: { publisher: (files) => files.set('model/chinook.modelspec.json', '{') } })), /model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook: is not JSON/);
  expectProblem(await sharedProblems(sharedWorld({ chinook: { publisher: (files) => files.delete('model/chinook.modelspec.json') } })), /the registered model model\/chinook\.modelspec\.json does not exist at commit/);
  expectProblem(await sharedProblems(sharedWorld({ chinook: { publisher: (files) => files.delete('model/chinook.modelspec.hcl') } })), /the model source model\/chinook\.modelspec\.hcl of github\.com\/demo-db\/chinook does not exist at commit/);
  expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.model.name = 'other'; }))), /model\.name is other, but the ModelSpec at model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook is module chinook/);
  // The meaning file does not say which model it binds, or says another one.
  expectProblem(await sharedProblems(sharedWorld({ chinook: { publisher: meaningEdit((doc) => { delete doc.models; }) } })), /models must name the ModelSpec module chinook with a relative path that stays inside the repository .* or with its modelspec:\/\/ address, got undefined/);
  expectProblem(await sharedProblems(sharedWorld({ chinook: { publisher: meaningEdit((doc) => { doc.models.chinook = 'chinook.modelspec.json'; }) } })), /the chinook model model\/chinook\.modelspec\.json must be a \.modelspec\.hcl file/);
  // Same repository, but the path is not the source the registry lists.
  const other = sharedWorld({
    chinook: { publisher: (files) => { files.set('model/other.modelspec.hcl', files.get('model/chinook.modelspec.hcl')); meaningEdit((doc) => { doc.models.chinook = 'other.modelspec.hcl'; })(files); } },
  });
  expectProblem(await sharedProblems(other), /model\/chinook\.meaning\.yaml: the chinook model is model\/other\.modelspec\.hcl, but the ModelSpec registry lists model\/chinook\.modelspec\.hcl as the source of modelspec:\/\/github\.com\/demo-db\/chinook\/chinook/);
  // Bindings: the shared model's module; no other model (a binding that spells out the model's address is for a meaning graph in another repository, below).
  const binding = (model, property, role = 'value') => ({ chinook: { publisher: meaningEdit((doc) => { doc.concepts.push({ id: 'extra', kind: 'attribute', labels: { en: 'Extra' }, description: 'x', bindings: [{ model, ...(property ? { property } : {}), role }] }); }) } });
  expectProblem(await sharedProblems(sharedWorld(binding('modelspec:///other.Customer', 'Country'))), /names module other, but the ModelSpec at model\/chinook\.modelspec\.json of github\.com\/demo-db\/chinook is module chinook/);
  expectProblem(await sharedProblems(sharedWorld(binding('modelspec://github.com/x/y/chinook.Customer', 'Country'))), /binding modelspec:\/\/github\.com\/x\/y\/chinook\.Customer names a model other than the shared model modelspec:\/\/github\.com\/demo-db\/chinook\/chinook/);
  expectProblem(await sharedProblems(sharedWorld(binding(`modelspec://github.com/demo-db/chinook/chinook.Customer?ref=${'b'.repeat(40)}`, 'Country'))), /names a model other than the shared model/);
  expectProblem(await sharedProblems(sharedWorld(binding('modelspec:///chinook.Ghost', undefined, 'entity'))), /binding modelspec:\/\/\/chinook\.Ghost names an entity that is not in the ModelSpec/);
  expectProblem(await sharedProblems(sharedWorld(binding('modelspec:///chinook.Customer', 'Nope'))), /names property "Nope", which Customer does not have in the ModelSpec/);
});

test('a shared model\'s recordsets are exactly its entities, unless the manifest lists a subset and says recordsets_partial: true', async () => {
  const listing = (names, partial) => hosterManifestEdit((manifest) => { manifest.recordsets = names; if (partial !== undefined) manifest.recordsets_partial = partial; });
  expectProblem(await sharedProblems(sharedWorld(listing(chinookEntities.filter((name) => name !== 'Genre')))), /ovdb\.yaml: recordsets lacks ModelSpec entities: Genre \(to list a subset of a shared model, list it explicitly and set recordsets_partial: true\)/);
  expectProblem(await sharedProblems(sharedWorld(listing([...chinookEntities, 'Ghost']))), /ovdb\.yaml: recordsets names things that do not map to ModelSpec entities: Ghost/);
  expectProblem(await sharedProblems(sharedWorld(listing([...chinookEntities, 'Genre']))), /ovdb\.yaml: recordsets lists a name twice/);
  expectProblem(await sharedProblems(sharedWorld(listing(['Artist', 'Ghost'], true))), /recordsets names things that do not map to ModelSpec entities: Ghost/);
  expectProblem(await sharedProblems(sharedWorld(listing(chinookEntities, true))), /recordsets_partial is true, but recordsets lists every ModelSpec entity; remove recordsets_partial/);
  expectProblem(await sharedProblems(sharedWorld(listing(['Album'], true))), /recordsets lists Album, which references ModelSpec entity Artist, but a partial list must also include its mapped recordset/);
  expectProblem(await sharedProblems(sharedWorld(listing(['Artist'], 'yes'))), /recordsets_partial must be true or false/);
  expectProblem(await sharedProblems(sharedWorld(listing([], true))), /recordsets must be a non-empty list of names/);
  // recordsets_partial: false is the same as leaving it out.
  assert.deepEqual(await sharedProblems(sharedWorld(listing(chinookEntities, false))), []);
  // A partial list publishes only what it names; the bindings of the entities it leaves out are not an error.
  const partial = sharedWorld(listing(['Artist', 'Album'], true));
  assert.deepEqual(await sharedProblems(partial), []);
  const [chinook, acme] = (await sharedIndex(partial)).databases;
  assert.deepEqual(acme.recordsets.map((recordset) => recordset.name), ['Album', 'Artist']);
  assert.equal(acme.recordsets.find((recordset) => recordset.name === 'Album').url, 'https://cloud.acme.com/ovdb/dbs/chinook/collections/Album');
  const album = (database) => database.recordsets.find((recordset) => recordset.name === 'Album');
  assert.deepEqual({ ...album(acme), url: undefined }, { ...album(chinook), url: undefined }, 'a listed recordset is the model\'s, with the meanings of the graph');
  assert.equal(chinook.recordsets.length, 11, 'the other database lists every entity');
  assert.equal(acme.model.address, modelAddr);
});

test('a meaning graph in another repository than the model must say which model it binds, by address', async () => {
  const meaningText = (declared) => fixtureChinook.get('model/chinook.meaning.yaml').replaceAll(fixtureCorePin, 'PIN').replace('chinook: chinook.modelspec.hcl', `chinook: ${declared}`);
  const separate = (declared) => ({ meaningRepo: (w) => ({ files: new Map([['chinook.meaning.yaml', meaningText(declared).replaceAll('PIN', w.corePin)]]), file: 'chinook.meaning.yaml' }) });
  // A relative path can only name a file of the meaning graph's own repository: it does not say which model is bound.
  const ambiguous = await sharedProblems(sharedWorld(separate('chinook.modelspec.hcl')));
  expectProblem(ambiguous, /chinook\.meaning\.yaml: the meaning graph is in github\.com\/acme\/chinook-meaning and the model modelspec:\/\/github\.com\/demo-db\/chinook\/chinook in github\.com\/demo-db\/chinook, and the models entry for module chinook is the relative path chinook\.modelspec\.hcl, which can only name a file of the meaning graph's own repository; the meaning file does not say which model it binds\. Name the model in the meaning file by address/);
  await assert.rejects(() => buildIndex(sharedOptions(sharedWorld(separate('chinook.modelspec.hcl')))), /cannot build index\.json[\s\S]*does not say which model it binds/);
  // By address it does, and the database is listed under the shared model with the graph's own pin.
  const named = sharedWorld(separate(modelAddr));
  assert.deepEqual(await sharedProblems(named), []);
  const [chinook, acme] = (await sharedIndex(named)).databases;
  assert.equal(chinook.model.address, undefined, 'the fixture manifest of Chinook names no address; the hoster\'s is the normalised one');
  assert.deepEqual(acme.model, { name: 'chinook', path: 'model/chinook.modelspec.hcl', address: modelAddr, repository: chinookUrl, commit: named.publisher.commit });
  assert.deepEqual(acme.meaning_graph, { id: 'chinook-meaning', address: meaningOnlyAddress });
  const meaningPin = named.meaningRegistry.byId.get('chinook-meaning').commit;
  assert.equal(field(acme, 'Customer', 'Country').meanings[0].address, `${meaningOnlyAddress}/customer-country?ref=${meaningPin}`);
  assert.deepEqual(acme.recordsets.map((recordset) => recordset.name), chinookEntities);
  // A pin on the address is fine when it is the manifest's pin; another model, another pin, or no address at all is not.
  expectProblem(await sharedProblems(sharedWorld(separate('modelspec://github.com/acme/other/chinook'))), /the models entry for module chinook names modelspec:\/\/github\.com\/acme\/other\/chinook, but ovdb\.yaml pins the model modelspec:\/\/github\.com\/demo-db\/chinook\/chinook/);
  expectProblem(await sharedProblems(sharedWorld(separate('modelspec://github.com/demo-db/chinook/other'))), /the models entry for module chinook names modelspec:\/\/github\.com\/demo-db\/chinook\/other, but ovdb\.yaml pins/);
  expectProblem(await sharedProblems(sharedWorld(separate(`${modelAddr}?ref=${'c'.repeat(40)}`))), /the models entry for module chinook pins commit c{40}, but ovdb\.yaml pins [0-9a-f]{40}/);
  expectProblem(await sharedProblems(sharedWorld(separate('modelspec://not-an-address'))), /the models entry "modelspec:\/\/not-an-address" for module chinook is not a modelspec:\/\/\{host\}\/\{org\}\/\{repo\}\/\{module\} address/);
  expectProblem(await sharedProblems(sharedWorld(separate('chinook.modelspec.json'))), /the chinook model chinook\.modelspec\.json must be a \.modelspec\.hcl file/);
  // Bindings may spell out the shared model's address, with the manifest's pin or without one, but not another model or pin.
  const binds = (spelling) => sharedWorld({
    meaningRepo: (w) => {
      const doc = parseYaml(meaningText(modelAddr).replaceAll('PIN', w.corePin));
      doc.concepts.push({ id: 'extra', kind: 'attribute', labels: { en: 'Extra' }, description: 'x', bindings: [{ model: spelling(w), property: 'State', role: 'value' }] });
      return { files: new Map([['chinook.meaning.yaml', stringifyYaml(doc)]]), file: 'chinook.meaning.yaml' };
    },
  });
  for (const spelling of [() => 'modelspec://github.com/demo-db/chinook/chinook.Customer', (w) => `modelspec://github.com/demo-db/chinook/chinook.Customer?ref=${w.publisher.commit}`]) {
    const bound = binds(spelling);
    assert.deepEqual(await sharedProblems(bound), []);
    assert.deepEqual(field((await sharedIndex(bound)).databases[1], 'Customer', 'State').meanings.map((meaning) => meaning.concept), ['extra']);
  }
  expectProblem(await sharedProblems(binds(() => 'modelspec://github.com/datatug/other/chinook.Customer')), /names a model other than the shared model/);
  expectProblem(await sharedProblems(binds(() => `modelspec://github.com/demo-db/chinook/chinook.Customer?ref=${'d'.repeat(40)}`)), /names a model other than the shared model/);
  // The pin of the same address that the manifest gives is accepted.
  const samePin = sharedWorld({ ...separate(modelAddr), meaningRepo: (w) => ({ files: new Map([['chinook.meaning.yaml', meaningText(`${modelAddr}?ref=${w.publisher.commit}`).replaceAll('PIN', w.corePin)]]), file: 'chinook.meaning.yaml' }) });
  assert.deepEqual(await sharedProblems(samePin), []);
});

test('the ModelSpec registry index must be readable, in its format, match its checksum and register an address once, or the build fails loudly', async () => {
  const ok = (body, status = 200) => async () => ({ ok: status === 200, status, text: async () => body });
  const url = 'https://raw.githubusercontent.com/example/models/main/index.json';
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: ok('', 404) }), /cannot read the ModelSpec registry \(https:\/\/raw\.githubusercontent\.com\/example\/models\/main\/index\.json\): HTTP 404/);
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: async () => { throw new Error('offline'); }, retryDelayMs: 0 }), /cannot read the ModelSpec registry \(https:\/\/raw\.githubusercontent\.com\/example\/models\/main\/index\.json\): offline/);
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: ok('not json') }), /the ModelSpec registry \(https:\/\/raw\.githubusercontent\.com\/example\/models\/main\/index\.json\) is not JSON/);
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: ok(JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: 'sha256:00', models: [] })) }), /does not match its own checksum/);
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: ok(JSON.stringify({ format: 'meaning-registry/draft-1', models: [] })) }), /expected modelspec-registry\/draft-1/);
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: ok(JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: 'x' })) }), /has no models list/);
  const twice = [{ address: modelAddr }, { address: modelAddr }];
  const checksum = (models) => `sha256:${createHash('sha256').update(JSON.stringify(models)).digest('hex')}`;
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: ok(JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: checksum(twice), models: twice })) }), new RegExp(`registers ${modelAddr.replaceAll('/', '\\/')} twice`));
  const good = [{ address: modelAddr, module: 'chinook' }];
  assert.equal((await loadModelRegistry({ url, fetchImpl: ok(JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: checksum(good), models: good })) })).byAddress.size, 1);
  // The URL is MODELSPEC_REGISTRY_INDEX_URL, else the default branch of modelspec-org/registry.
  const seen = [];
  const spy = async (requested) => { seen.push(requested); return { ok: true, status: 200, text: async () => JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: checksum([]), models: [] }) }; };
  const saved = process.env.MODELSPEC_REGISTRY_INDEX_URL;
  try {
    delete process.env.MODELSPEC_REGISTRY_INDEX_URL;
    await loadModelRegistry({ fetchImpl: spy });
    process.env.MODELSPEC_REGISTRY_INDEX_URL = 'https://raw.githubusercontent.com/example/models/main/other-index.json';
    await loadModelRegistry({ fetchImpl: spy });
  } finally {
    if (saved === undefined) delete process.env.MODELSPEC_REGISTRY_INDEX_URL; else process.env.MODELSPEC_REGISTRY_INDEX_URL = saved;
  }
  assert.deepEqual(seen, [modelRegistryDefaultUrl, 'https://raw.githubusercontent.com/example/models/main/other-index.json']);
  assert.equal(modelRegistryDefaultUrl, 'https://raw.githubusercontent.com/modelspec-org/registry/main/index.json');
  // An unreadable registry is a problem of the database that needs it, never a fallback; databases of their own model are unaffected.
  const w = sharedWorld();
  const failing = async () => { throw new Error('cannot read https://raw.githubusercontent.com/example/models/main/index.json: HTTP 503'); };
  const { problems } = await checkDirectory(options(w, { loadModelRegistry: failing }));
  expectProblem(problems, new RegExp(`^${hosterFile.replace('$', '\\$')}: ModelSpec registry: cannot read https://raw\\.githubusercontent\\.com/example/models/main/index\\.json: HTTP 503`));
  assert.ok(!problems.some((problem) => problem.startsWith('databases/$records/chinook.yaml')));
  await assert.rejects(() => buildIndex(options(w, { loadModelRegistry: failing })), /cannot build index\.json:\n  databases\/\$records\/chinook-acme\.yaml: ModelSpec registry: cannot read/);
});

test('a shared-model database refuses the shapes that a shared form cannot have, before anything is fetched', async () => {
  const none = { loadModelRegistry: async () => { throw new Error('must not be read'); } };
  for (const [change, pattern] of [
    [(manifest) => { manifest.model.address = 42; }, /model\.address must be modelspec:\/\/\{host\}\/\{org\}\/\{repo\}\/\{module\}\?ref=<40 hex>/],
    [(manifest) => { manifest.meaning.address = ['x']; }, /meaning\.address must be meaning:\/\/\{host\}\/\{org\}\/\{repo\}\?ref=<40 hex>/],
    [(manifest) => { manifest.meaning.file = '../x.meaning.yaml'; }, /meaning\.file .* is required/],
    [(manifest) => { delete manifest.meaning.graph; }, /meaning\.graph\.id is required/],
    [(manifest) => { manifest.licences.model = 'not a licence!'; }, /licences\.model, when given, must be an SPDX-shaped licence id/],
  ]) {
    const problems = await sharedProblems(sharedWorld(hosterManifestEdit(change)), none);
    expectProblem(problems, pattern);
  }
});

// ---- shared-model follow-ups ----

test('a malformed meaning_files in a MeaningGraph registry record is a problem, never an exception: own form, shared form, and a graph that is only read', async () => {
  const notWellFormed = /the MeaningGraph registry's record for chinook is not well formed \(meaning_files must be a list of file paths\)/;
  for (const malformed of ['model/chinook.meaning.yaml', {}, [42], [null], [['x']], 7, true, null]) {
    const label = JSON.stringify(malformed);
    let problems;
    try { problems = await problemsOf(world({ registry: (graphs) => { graphs[0].meaning_files = malformed; } })); } catch (error) { assert.fail(`own form, ${label}: threw ${error.stack}`); }
    assert.ok(problems.some((problem) => notWellFormed.test(problem)), `own form, ${label}: ${problems.join('\n')}`);
    try { problems = await sharedProblems(sharedWorld({ chinook: { registry: (graphs) => { graphs[0].meaning_files = malformed; } } })); } catch (error) { assert.fail(`shared form, ${label}: threw ${error.stack}`); }
    assert.ok(problems.some((problem) => notWellFormed.test(problem)), `shared form, ${label}: ${problems.join('\n')}`);
    // core is reached through an address, not named by the record: its record is checked when it is read.
    try { problems = await problemsOf(world({ registry: (graphs) => { graphs[1].meaning_files = malformed; } })); } catch (error) { assert.fail(`read graph, ${label}: threw ${error.stack}`); }
    expectProblem(problems, /the MeaningGraph registry's record for core is not well formed \(meaning_files must be a list of file paths\), so it is not read/);
  }
});

test('with the model and the meaning graph in one repository, a relative models path needs both pins to be one commit', async () => {
  let newer;
  const differing = sharedWorld({
    chinook: chinookNamesModel,
    manifest: (manifest, w) => { newer = w.publisher.more(new Map([['NOTES.txt', 'newer\n']])); manifest.model.address = `${modelAddr}?ref=${newer}`; },
  });
  expectProblem(await sharedProblems(differing), new RegExp(`the models entry for module chinook is the relative path chinook\\.modelspec\\.hcl, which is the model file of the meaning graph's own commit \\(${differing.publisher.commit}\\), but ovdb\\.yaml pins the model at ${newer}; with the model and the meaning graph in one repository a relative path needs both pins to be the same commit`));
  await assert.rejects(() => buildIndex(sharedOptions(differing)), /cannot build index\.json/);
  // The same newer commit for both is fine (the registries' own pins differ, which is only a warning).
  const same = sharedWorld({
    chinook: chinookNamesModel,
    manifest: (manifest, w) => { const pin = w.publisher.more(new Map([['NOTES.txt', 'newer\n']])); manifest.model.address = `${modelAddr}?ref=${pin}`; manifest.meaning.address = `${chinookAddress}?ref=${pin}`; },
  });
  assert.deepEqual(await sharedProblems(same), []);
});

test('two databases cannot claim one address, in the same field or in different ones: a hoster cannot present another publisher\'s deployment as its own', async () => {
  const deployment = 'https://cloud.openvaultdb.com/ovdb/dbs/chinook';
  const page = `${deployment}/collections/{name}`;
  const canonical = 'https://chinookdb.com/ovdb/dbs/chinook';
  const claimsOf = async (w) => (await checkDirectory(sharedOptions(w))).problems.filter((problem) => !problem.startsWith('index.json'));
  const edit = (change) => hosterManifestEdit((manifest) => { manifest.deployment.discovery = 'https://ovdb.acme.com/.well-known/openvaultdb'; manifest.deployment.recordset_page = 'https://cloud.acme.com/other/{name}'; change(manifest); });
  const claimed = (value, owners) => new RegExp(`ovdb\\.yaml: ${value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} is claimed by ${owners.split('; ').length} databases \\(${owners.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}; compared ignoring case and a trailing slash\\); a deployment is listed once, because a second listing of the same deployment is not a second hoster`);
  // Chinook's deployment url: as written, with a trailing slash, in another case. (Chinook's own url and deployment url differ.)
  for (const copy of [deployment, `${deployment}/`, deployment.replace('/chinook', '/CHINOOK')]) {
    expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = copy; }))), claimed(deployment, 'chinook-acme as deployment.url; chinook as deployment.url'));
  }
  // The same address, across fields: the other record's canonical url as this one's deployment url or pages, and the reverse.
  expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = canonical; }))), claimed(canonical, 'chinook-acme as deployment.url; chinook as url'));
  expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = 'https://chinookdb.com/OVDB/dbs/Chinook'; }))), claimed(canonical, 'chinook-acme as deployment.url; chinook as url'));
  expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = `${canonical}/`; }))), claimed(canonical, 'chinook-acme as deployment.url; chinook as url'));
  // The reverse: Chinook claims what the hoster's own url is. (The hoster's url is its own canonical url; Chinook lists it as its deployment.)
  const reverse = sharedWorld({
    chinook: { publisher: manifestEdit((manifest) => { manifest.deployment.url = 'https://ovdb.acme.com/dbs/chinook'; manifest.deployment.recordset_page = 'https://cloud.openvaultdb.com/c/{name}'; }) },
  });
  expectProblem(await claimsOf(reverse), claimed('https://ovdb.acme.com/dbs/chinook', 'chinook-acme as url; chinook as deployment.url'));
  // The recordset pages: the same template, or the same with a trailing slash or in another case, in this field or in another one.
  for (const template of [page, `${page}/`, page.replace('/collections/', '/COLLECTIONS/')]) {
    expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = 'https://cloud.acme.com/ovdb/dbs/chinook'; manifest.deployment.recordset_page = template; }))), claimed(page, 'chinook-acme as deployment.recordset_page; chinook as deployment.recordset_page'));
  }
  // A template under another path (chinook2 is not under chinook) is another one.
  expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = 'https://cloud.acme.com/ovdb/dbs/chinook'; manifest.deployment.recordset_page = `${page}/rows`; }))), /deployment\.recordset_page .*\/chinook\/collections\/\{name\}\/rows sits under .*\/ovdb\/dbs\/chinook, the deployment\.url of chinook/);
  for (const template of [page.replace('/chinook/', '/chinook2/')]) {
    assert.deepEqual(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = 'https://cloud.acme.com/ovdb/dbs/chinook'; manifest.deployment.recordset_page = template; }))), [], template);
  }
  // Under another record's url or deployment.url, at a path-segment boundary, in any of the three fields.
  const albumPage = `${deployment}/collections/Album`;
  const underProblem = async (change) => claimsOf(sharedWorld(edit(change)));
  expectProblem(await underProblem((manifest) => { manifest.deployment.url = albumPage; manifest.deployment.recordset_page = `${canonical}/collections/{name}`; }), /ovdb\.yaml: deployment\.url https:\/\/cloud\.openvaultdb\.com\/ovdb\/dbs\/chinook\/collections\/album sits under https:\/\/cloud\.openvaultdb\.com\/ovdb\/dbs\/chinook, the deployment\.url of chinook;/);
  expectProblem(await underProblem((manifest) => { manifest.deployment.url = albumPage; manifest.deployment.recordset_page = `${canonical}/collections/{name}`; }), /ovdb\.yaml: deployment\.recordset_page https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook\/collections\/\{name\} sits under https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook, the url of chinook;/);
  // The same template with the hoster's own deployment url: still under Chinook's canonical url.
  expectProblem(await underProblem((manifest) => { manifest.deployment.url = 'https://cloud.acme.com/ovdb/dbs/chinook'; manifest.deployment.recordset_page = `${canonical}/collections/{name}`; }), /deployment\.recordset_page .* sits under https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook, the url of chinook/);
  // The hoster's deployment under Chinook's url (not only under its deployment url), in another case, with a trailing slash.
  expectProblem(await underProblem((manifest) => { manifest.deployment.url = `${canonical}/x/`.replace('/dbs/chinook', '/dbs/Chinook'); }), /deployment\.url https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook\/x sits under https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook, the url of chinook/);
  // The reverse: the hoster claims a parent of Chinook's addresses, so Chinook's url sits under the hoster's deployment url.
  expectProblem(await underProblem((manifest) => { manifest.deployment.url = 'https://chinookdb.com/ovdb/dbs'; }), /^databases\/\$records\/chinook\.yaml: ovdb\.yaml: url https:\/\/chinookdb\.com\/ovdb\/dbs\/chinook sits under https:\/\/chinookdb\.com\/ovdb\/dbs, the deployment\.url of chinook-acme;/);
  expectProblem(await underProblem((manifest) => { manifest.deployment.url = 'https://cloud.openvaultdb.com/ovdb/dbs'; }), /deployment\.url https:\/\/cloud\.openvaultdb\.com\/ovdb\/dbs\/chinook sits under https:\/\/cloud\.openvaultdb\.com\/ovdb\/dbs, the deployment\.url of chinook-acme/);
  // A path-segment boundary: /chinook2 is not under /chinook, and a sibling is not either. Chinook's own template under its own urls passes.
  assert.deepEqual(await underProblem((manifest) => { manifest.deployment.url = `${deployment}2`; manifest.deployment.recordset_page = `${deployment}2/collections/{name}`; }), []);
  assert.deepEqual(await underProblem((manifest) => { manifest.deployment.url = 'https://cloud.openvaultdb.com/ovdb/dbs/other'; manifest.deployment.recordset_page = 'https://chinookdb.com/ovdb/dbs/other/{name}'; }), []);
  assert.deepEqual(await problemsOf(world()), [], 'the real Chinook record: its template is under its own deployment url');
  // The bypasses of the URL itself: a port, a percent escape, and now any character that is not plain, are refused as a URL.
  const spellings = [
    ['https://cloud.openvaultdb.com:8443/ovdb/dbs/chinook', /deployment\.url must not name a port/],
    ['https://cloud.openvaultdb.com:443/ovdb/dbs/chinook', /deployment\.url must not name a port \(not even :443\)/],
    ['https://cloud.openvaultdb.com/ovdb%2Fdbs/chinook', /deployment\.url must not contain a percent escape in the path/],
    ['https://cloud.openvaultdb.com/ovdb/dbs/chinook;x', /deployment\.url path may only use/],
  ];
  for (const [url, pattern] of spellings) {
    expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = url; }))), pattern);
  }
  for (const [template, pattern] of [
    ['https://cloud.openvaultdb.com:8443/ovdb/dbs/chinook/collections/{name}', /deployment\.recordset_page must not name a port/],
    ['https://cloud.openvaultdb.com/ovdb%2Fdbs/chinook/collections/{name}', /deployment\.recordset_page must not contain a percent escape/],
  ]) {
    expectProblem(await claimsOf(sharedWorld(edit((manifest) => { manifest.deployment.url = 'https://cloud.acme.com/ovdb/dbs/chinook'; manifest.deployment.recordset_page = template; }))), pattern);
  }
  // Both at once is several problems, and the index is not written.
  const both = sharedWorld(edit((manifest) => { manifest.deployment.url = deployment; manifest.deployment.recordset_page = page; }));
  // Two equal addresses, and each record's template sits under the other's deployment url.
  assert.equal((await claimsOf(both)).length, 4);
  await assert.rejects(() => buildIndex(sharedOptions(both)), /cannot build index\.json[\s\S]*is claimed by[\s\S]*is claimed by/);
  // A different deployment, and a recordset page under a different path, is a different database: the ordinary hoster passes.
  assert.deepEqual(await claimsOf(sharedWorld()), []);
  // A database that does not give recordset_page claims no pages.
  const without = sharedWorld({ ...edit((manifest) => { delete manifest.deployment.recordset_page; }), chinook: { publisher: manifestEdit((manifest) => { delete manifest.deployment.recordset_page; }) } });
  assert.deepEqual(await claimsOf(without), []);
  // A record may use one value in two of its own fields: its canonical url as its deployment url and its pages.
  const itself = sharedWorld(edit((manifest) => { manifest.deployment.url = manifest.url; manifest.deployment.recordset_page = `${manifest.url}/collections/{name}`; }));
  assert.deepEqual(await claimsOf(itself), []);
  const chinookItself = world({ publisher: manifestEdit((manifest) => { manifest.deployment.url = manifest.url; manifest.deployment.recordset_page = `${manifest.url}/{name}`; }) });
  assert.deepEqual(await problemsOf(chinookItself), []);
});

test('claims are compared as whole addresses, in any field, ignoring case: honest databases that differ after {name} are not duplicates', () => {
  const claim = (key, url, deploymentUrl, recordsetPage) => {
    const manifest = { url, deployment: { url: deploymentUrl, ...(recordsetPage ? { recordset_page: recordsetPage } : {}) } };
    return { key, file: `databases/$records/${key}.yaml`, manifest: 'ovdb.yaml', addresses: addressClaims(manifest) };
  };
  const host = 'https://browse.example.org';
  assert.deepEqual(addressClaims({ url: 'https://A.example/Ovdb/X/', deployment: { url: 'https://b.example/Y//', recordset_page: 'https://b.example/Y/{name}/' } }).map(({ field, value }) => `${field}=${value}`), ['url=https://a.example/ovdb/x', 'deployment.url=https://b.example/y', 'deployment.recordset_page=https://b.example/y/{name}']);
  assert.deepEqual(claimProblems([claim('a', `${host}/ovdb/a`, `${host}/a`, `${host}/{name}/in/a`), claim('b', `${host}/ovdb/b`, `${host}/b`, `${host}/{name}/in/b`)]), []);
  // Each pair of fields: url/deployment.url, url/template, deployment.url/template, and the same field twice.
  const other = claim('b', `${host}/ovdb/b`, `${host}/b`, `${host}/{name}/in/b`);
  const pairs = [
    [claim('a', `${host}/ovdb/a`, `${host}/ovdb/b`), /https:\/\/browse\.example\.org\/ovdb\/b is claimed by 2 databases \(a as deployment\.url; b as url;/],
    [claim('a', `${host}/ovdb/a`, `${host}/a`, `${host}/B`), /https:\/\/browse\.example\.org\/b is claimed by 2 databases \(a as deployment\.recordset_page; b as deployment\.url;/],
    [claim('a', `${host}/ovdb/a`, `${host}/a`, `${host}/ovdb/B/`), /https:\/\/browse\.example\.org\/ovdb\/b is claimed by 2 databases \(a as deployment\.recordset_page; b as url;/],
    [claim('a', `${host}/ovdb/a`, `${host}/B/`), /https:\/\/browse\.example\.org\/b is claimed by 2 databases \(a as deployment\.url; b as deployment\.url;/],
    [claim('a', `${host}/ovdb/a`, `${host}/a2`, `${host}/{name}/IN/b/`), /\{name\}\/in\/b is claimed by 2 databases \(a as deployment\.recordset_page; b as deployment\.recordset_page;/],
  ];
  for (const [mine, pattern] of pairs) {
    const problems = claimProblems([mine, other]);
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], pattern);
    assert.match(problems[0], /^databases\/\$records\/b\.yaml: ovdb\.yaml: /, 'reported on the last record');
  }
  // Under another database's url or deployment.url: the same host and its path followed by "/", in any field, in both directions.
  const under = (mine, other_) => claimProblems([mine, other_]);
  assert.deepEqual(under(claim('a', `${host}/dbs/a`, `${host}/dbs/a-d`), claim('b', `${host}/dbs/b`, `${host}/dbs/b-d`)), [], 'siblings');
  assert.deepEqual(under(claim('a', `${host}/dbs/chinook2`, `${host}/dbs/chinook2/d`), claim('b', `${host}/dbs/chinook`, `${host}/dbs/chinook-d`)), [], 'a segment boundary: chinook2 is not under chinook');
  assert.deepEqual(under(claim('a', `${host}/dbs/a`, `${host}/dbs/a/d`, `${host}/dbs/a/d/{name}`), claim('b', `${host}/dbs/b`, `${host}/dbs/b/d`)), [], 'one database\'s own template under its own addresses');
  assert.deepEqual(under(claim('a', 'https://other.example.org/dbs/chinook/x', 'https://other.example.org/dbs/chinook/d'), claim('b', `${host}/dbs/chinook`, `${host}/dbs/chinook-d`)), [], 'the same path on another host');
  for (const [mine, pattern] of [
    [claim('a', `${host}/dbs/a`, `${host}/dbs/b/x`), /deployment\.url https:\/\/browse\.example\.org\/dbs\/b\/x sits under https:\/\/browse\.example\.org\/dbs\/b, the url of b/],
    [claim('a', `${host}/dbs/b/sub`, `${host}/dbs/a`), /url https:\/\/browse\.example\.org\/dbs\/b\/sub sits under https:\/\/browse\.example\.org\/dbs\/b, the url of b/],
    [claim('a', `${host}/dbs/a`, `${host}/dbs/a`, `${host}/DBS/B-d/Sub/{name}`), /deployment\.recordset_page https:\/\/browse\.example\.org\/dbs\/b-d\/sub\/\{name\} sits under https:\/\/browse\.example\.org\/dbs\/b-d, the deployment\.url of b/],
  ]) {
    const problems = under(mine, claim('b', `${host}/dbs/b`, `${host}/dbs/b-d`));
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], pattern);
    assert.match(problems[0], /^databases\/\$records\/a\.yaml: /, 'on the database that claims the longer address');
  }
  // An equal address is the first rule's, reported once, not as "under".
  assert.equal(under(claim('a', `${host}/dbs/a`, `${host}/dbs/b-d/`), claim('b', `${host}/dbs/b`, `${host}/dbs/b-d`)).length, 1);
  // The other direction: a database whose url is a prefix of the other's claims.
  const prefix = under(claim('a', `${host}/dbs`, `${host}/x`), claim('b', `${host}/dbs/b`, `${host}/dbs/b-d`));
  assert.equal(prefix.length, 2);
  assert.match(prefix[0], /^databases\/\$records\/b\.yaml: ovdb\.yaml: url https:\/\/browse\.example\.org\/dbs\/b sits under https:\/\/browse\.example\.org\/dbs, the url of a/);
  // A template of another database is not an address to sit under (only url and deployment.url are).
  assert.deepEqual(under(claim('a', `${host}/dbs/a`, `${host}/dbs/a-d`, `${host}/t/{name}`), claim('b', `${host}/dbs/b`, `${host}/dbs/b-d`, `${host}/t/{name}/x`)), []);
  // Two databases that claim only the same canonical url are reported by recordProblems, not twice.
  assert.deepEqual(claimProblems([claim('a', `${host}/ovdb/same`, `${host}/a`), claim('b', `${host}/ovdb/same`, `${host}/b`)]), []);
  // One database using one value in two of its own fields is fine, whatever the other databases do.
  assert.deepEqual(claimProblems([claim('a', `${host}/ovdb/a`, `${host}/ovdb/a`, `${host}/ovdb/a/{name}`), other]), []);
  assert.match(claimProblems([claim('a', `${host}/ovdb/a`, `${host}/ovdb/a`, `${host}/ovdb/a/{name}`), claim('b', `${host}/ovdb/b`, `${host}/OVDB/A/`)])[0], /is claimed by 2 databases \(a as url and deployment\.url; b as deployment\.url;/);
  // Three databases claim one address: one problem, naming all three.
  assert.match(claimProblems([claim('a', `${host}/ovdb/a`, `${host}/x`), claim('b', `${host}/ovdb/b`, `${host}/x`), claim('c', `${host}/ovdb/c`, `${host}/x`)])[0], /^databases\/\$records\/c\.yaml: ovdb\.yaml: .*\(a as deployment\.url; b as deployment\.url; c as deployment\.url;/);
});

test('a shared discovery claim needs matching server ids and origins', () => {
  const make = (key, serverId, discovery) => ({
    key,
    file: `databases/$records/${key}.yaml`,
    manifest: 'ovdb.yaml',
    serverId,
    addresses: [{ field: 'deployment.discovery', value: discovery }],
  });
  assert.deepEqual(claimProblems([
    make('one', 'https://api.example.org/ovdb', 'https://api.example.org/.well-known/openvaultdb'),
    make('two', 'https://api.example.org/ovdb', 'https://api.example.org/.well-known/openvaultdb'),
  ]), []);
  assert.match(claimProblems([
    make('one', 'https://api.example.org/ovdb', 'https://api.example.org/.well-known/openvaultdb'),
    make('two', 'https://api.other.org/ovdb', 'https://api.example.org/.well-known/openvaultdb'),
  ])[0], /is claimed by 2 databases/);
  assert.match(claimProblems([
    make('one', 'https://api.other.org/ovdb', 'https://api.example.org/.well-known/openvaultdb'),
    make('two', 'https://api.other.org/ovdb', 'https://api.example.org/.well-known/openvaultdb'),
  ])[0], /is claimed by 2 databases/, 'matching serverIds do not authorize a discovery URL on another origin');
});

test('the registries\' paths hold at the registry\'s own commit: at another pin they must exist there, or the problem names both commits and nothing is guessed', async () => {
  const v2 = 'model/v2/chinook.modelspec.json';
  // The ModelSpec registry moved its files to v2 at a newer commit; the hoster still pins the older one.
  let newer;
  const modelMoved = sharedWorld({
    manifest: (manifest, w) => { newer = w.publisher.more(new Map([[v2, fixtureChinook.get('model/chinook.modelspec.json')], ['model/v2/chinook.modelspec.hcl', fixtureChinook.get('model/chinook.modelspec.hcl')]])); },
    models: (models) => { models[0].commit = newer; models[0].files = { source: 'model/v2/chinook.modelspec.hcl', json: v2 }; },
  });
  const pinned = modelMoved.publisher.commit;
  const problems = await sharedProblems(modelMoved);
  expectProblem(problems, new RegExp(`the registered model ${v2.replaceAll('.', '\\.')} does not exist at commit ${pinned} \\(the ModelSpec registry names this path for its own commit ${newer}; this manifest pins ${pinned}, where the path is not there, so the files may have moved between the two\\. Pin the registry's commit, or wait until the registry follows\\)`));
  // The same record at the registry's own commit has the path, and is read: the meaning file's models entry moved with it.
  const movedMeaning = fixtureChinook.get('model/chinook.meaning.yaml').replace('chinook: chinook.modelspec.hcl', 'chinook: v2/chinook.modelspec.hcl');
  assert.notEqual(movedMeaning, fixtureChinook.get('model/chinook.meaning.yaml'));
  const atRegistry = sharedWorld({
    manifest: (manifest, w) => {
      newer = w.publisher.more(new Map([[v2, fixtureChinook.get('model/chinook.modelspec.json')], ['model/v2/chinook.modelspec.hcl', fixtureChinook.get('model/chinook.modelspec.hcl')], ['model/chinook.meaning.yaml', movedMeaning.replaceAll(fixtureCorePin, w.corePin)]]));
      manifest.model.address = `${modelAddr}?ref=${newer}`;
      manifest.meaning.address = `${chinookAddress}?ref=${newer}`;
    },
    models: (models) => { models[0].commit = newer; models[0].files = { source: 'model/v2/chinook.modelspec.hcl', json: v2 }; },
  });
  assert.deepEqual(await sharedProblems(atRegistry), [], 'both pins are the commit where the files moved: the record is read, not refused');
  // Pins equal and the path missing: the registry's record is what is wrong, and there is no "moved" note.
  const wrong = await sharedProblems(sharedWorld({ models: (models) => { models[0].files.json = 'model/nowhere.modelspec.json'; } }));
  expectProblem(wrong, /the registered model model\/nowhere\.modelspec\.json does not exist at commit [0-9a-f]{40}$/);
  // The model's source, and the graph's meaning_files, in the same way.
  const sourceMoved = sharedWorld({
    manifest: (manifest, w) => { newer = w.publisher.more(new Map([['model/v2/chinook.modelspec.hcl', fixtureChinook.get('model/chinook.modelspec.hcl')]])); },
    models: (models) => { models[0].commit = newer; models[0].files.source = 'model/v2/chinook.modelspec.hcl'; },
  });
  expectProblem(await sharedProblems(sourceMoved), /the model source model\/v2\/chinook\.modelspec\.hcl of github\.com\/demo-db\/chinook does not exist at commit [0-9a-f]{40} \(the ModelSpec registry names this path for its own commit [0-9a-f]{40}; this manifest pins/);
  const meaningMoved = sharedWorld({
    manifest: (manifest, w) => { newer = w.publisher.more(new Map([['model/v2/chinook.meaning.yaml', fixtureChinook.get('model/chinook.meaning.yaml')]])); w.meaningRegistry = meaningIndex({ chinook: newer, core: w.core.commit, edit: (graphs) => { graphs[0].meaning_files = ['model/v2/chinook.meaning.yaml']; } }); },
  });
  // A mistyped meaning.file at a pin other than the registry's is a mistyped file: the registry's own file is there, so nothing "moved".
  const typo = sharedWorld(hosterManifestEdit((manifest, w) => { const pin = w.publisher.more(new Map([['NOTES.txt', 'newer\n']])); manifest.model.address = `${modelAddr}?ref=${pin}`; manifest.meaning.address = `${chinookAddress}?ref=${pin}`; manifest.meaning.file = 'model/chinok.meaning.yaml'; }));
  const typoProblems = await sharedProblems(typo);
  expectProblem(typoProblems, /meaning\.file model\/chinok\.meaning\.yaml is not one of the meaning files the MeaningGraph registry lists for chinook \(model\/chinook\.meaning\.yaml\) at commit [0-9a-f]{40}$/);
  assert.ok(!typoProblems.some((problem) => /may have moved/.test(problem)), typoProblems.join('\n'));
  expectProblem(await sharedProblems(meaningMoved), /meaning\.file model\/chinook\.meaning\.yaml is not one of the meaning files the MeaningGraph registry lists for chinook \(model\/v2\/chinook\.meaning\.yaml\) at commit [0-9a-f]{40} \(the MeaningGraph registry names this path for its own commit [0-9a-f]{40}; this manifest pins/);
});

test('a graph the MeaningGraph registry registers with capitals is found by its lower-case address; the manifest is still written in lower case', async () => {
  const capitals = 'https://github.com/Demo-DB/Chinook';
  const registered = (graphs) => { graphs[0].address = 'meaning://github.com/Demo-DB/Chinook'; graphs[0].repository = capitals; };
  const world_ = (extra = {}) => sharedWorld({ chinook: { registry: registered, publisher: manifestEdit((manifest) => { manifest.meaning.graph.address = 'meaning://github.com/Demo-DB/Chinook'; }) }, ...extra, manifest: (manifest, w) => { w.urls.set(capitals, w.publisher.url); extra.manifest?.(manifest, w); } });
  const found = world_();
  assert.deepEqual(await sharedProblems(found), []);
  const acme = (await sharedIndex(found)).databases.find((database) => database.recordId === 'chinook-acme');
  assert.deepEqual(acme.meaning_graph, { id: 'chinook', address: 'meaning://github.com/Demo-DB/Chinook' }, 'the index spells the graph as the registry does');
  assert.equal(field(acme, 'Customer', 'Country').meanings[0].address, `meaning://github.com/Demo-DB/Chinook/customer-country?ref=${found.publisher.commit}`);
  // One rule: the manifest writes host, organisation and repository in lower case, whatever the registry does.
  expectProblem(await sharedProblems(world_({ manifest: (manifest, w) => { manifest.meaning.address = `meaning://github.com/Demo-DB/Chinook?ref=${w.publisher.commit}`; } })), /meaning\.address meaning:\/\/github\.com\/Demo-DB\/Chinook\?ref=[0-9a-f]{40} must be written in lower case \(host, organisation and repository\)$/);
  // meaning.graph.address, when given, is the registry's spelling of the unpinned address.
  expectProblem(await sharedProblems(world_({ manifest: (manifest) => { manifest.meaning.graph.address = 'meaning://github.com/demo-db/chinook'; } })), /meaning\.graph\.address is meaning:\/\/github\.com\/demo-db\/chinook, but meaning\.address names meaning:\/\/github\.com\/Demo-DB\/Chinook; leave meaning\.graph\.address out or make it the unpinned address as the registry spells it/);
  assert.deepEqual(await sharedProblems(world_({ manifest: (manifest) => { manifest.meaning.graph.address = 'meaning://github.com/Demo-DB/Chinook'; } })), []);
  // A registry that lists one repository twice, in two cases, does not say which record is the graph's.
  expectProblem(await sharedProblems(sharedWorld({ chinook: { registry: (graphs) => graphs.push({ ...graphs[0], id: 'chinook-twice', address: 'meaning://github.com/DEMO-DB/chinook' }) } })), /meaning\.address meaning:\/\/github\.com\/demo-db\/chinook matches 2 records of the MeaningGraph registry \(chinook, chinook-twice\), which differ only in case/);
  // The message about a meaning address no longer talks about module names.
  const messages = await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.meaning.address = `meaning://github.com/Demo-DB/Chinook?ref=${w.publisher.commit}`; })));
  assert.ok(messages.some((message) => /meaning\.address .* must be written in lower case \(host, organisation and repository\)$/.test(message)), messages.join('\n'));
  assert.ok(!messages.some((message) => /meaning\.address.*module name/.test(message)));
});

test('a hoster that keeps its meaning graph in its own repository is told what to do', async () => {
  const problems = await sharedProblems(sharedWorld(hosterManifestEdit((manifest, w) => { manifest.meaning.address = `meaning://github.com/acme/chinook-hosting?ref=${w.publisher.commit}`; })));
  expectProblem(problems, /meaning\.address meaning:\/\/github\.com\/acme\/chinook-hosting\?ref=[0-9a-f]{40} names this repository; a manifest that names a model published in another repository must name a meaning graph in a third repository, registered in the MeaningGraph registry \(a graph in the publisher's own repository goes with a model in that repository, named by local files: model\.modelspec and meaning\.file\)/);
});

test('an own model that names a registered address is the registered model: its file is compared with the registry\'s files.json at the registry\'s pin, else a warning', async () => {
  const named = () => world(chinookNamesModel);
  // The registry registers the model at this record's commit, with the same files.json: nothing to report.
  const same = named();
  assert.deepEqual(withoutSpellingNotices((await checkDirectory(options(same, { modelRegistry: modelIndex({ commit: same.publisher.commit }) }))).warnings), []);
  assert.deepEqual(await problemsOf(same, { modelRegistry: modelIndex({ commit: same.publisher.commit }) }), []);
  // files.json is another file with another model: the two are not the same model.
  const other = world({ publisher: (files) => { const json = JSON.parse(files.get('model/chinook.modelspec.json')); delete json.entities.Genre; files.set('model/registered.modelspec.json', JSON.stringify(json)); manifestEdit((manifest) => { manifest.model.address = modelAddr; })(files); } });
  expectProblem(await problemsOf(other, { modelRegistry: modelIndex({ commit: other.publisher.commit, edit: (models) => { models[0].files.json = 'model/registered.modelspec.json'; } }) }), /ovdb\.yaml: model\/chinook\.modelspec\.json is not the model the ModelSpec registry registers as modelspec:\/\/github\.com\/demo-db\/chinook\/chinook: it differs from model\/registered\.modelspec\.json, the registry's files\.json, at [0-9a-f]{40} \(the order of entities, properties and other keys counts\); databases that share a model\.address are databases of the same model/);
  // White space does not matter, the order does: the order of an entity's properties is the order of a recordset's fields in
  // index.json, so two listings under one model.address must not be able to publish different orders.
  const reversedFiles = (mutate) => (files) => { const json = JSON.parse(files.get('model/chinook.modelspec.json')); mutate(json); files.set('model/registered.modelspec.json', JSON.stringify(json)); manifestEdit((manifest) => { manifest.model.address = modelAddr; })(files); };
  const reversedProperties = (json) => { json.entities.Customer.properties = Object.fromEntries(Object.entries(json.entities.Customer.properties).reverse()); };
  const reversedEntities = (json) => { json.entities = Object.fromEntries(Object.entries(json.entities).reverse()); };
  for (const mutate of [reversedProperties, reversedEntities]) {
    const flipped = world({ publisher: reversedFiles(mutate) });
    expectProblem(await problemsOf(flipped, { modelRegistry: modelIndex({ commit: flipped.publisher.commit, edit: (models) => { models[0].files.json = 'model/registered.modelspec.json'; } }) }), /is not the model the ModelSpec registry registers as modelspec:\/\/github\.com\/demo-db\/chinook\/chinook: it differs from model\/registered\.modelspec\.json, the registry's files\.json, at [0-9a-f]{40} \(the order of entities, properties and other keys counts\)/);
  }
  const unchanged = world({ publisher: reversedFiles(() => {}) });
  assert.deepEqual(await problemsOf(unchanged, { modelRegistry: modelIndex({ commit: unchanged.publisher.commit, edit: (models) => { models[0].files.json = 'model/registered.modelspec.json'; } }) }), []);
  const reordered = world({ publisher: (files) => { files.set('model/registered.modelspec.json', JSON.stringify(JSON.parse(files.get('model/chinook.modelspec.json')), null, 4)); manifestEdit((manifest) => { manifest.model.address = modelAddr; })(files); } });
  assert.deepEqual(await problemsOf(reordered, { modelRegistry: modelIndex({ commit: reordered.publisher.commit, edit: (models) => { models[0].files.json = 'model/registered.modelspec.json'; } }) }), []);
  // The registry's file is missing, or not JSON, or its record is not well formed.
  expectProblem(await problemsOf(same, { modelRegistry: modelIndex({ commit: same.publisher.commit, edit: (models) => { models[0].files.json = 'model/nowhere.json'; } }) }), /the model the ModelSpec registry registers as model\/nowhere\.json does not exist at commit [0-9a-f]{40} \(its files\.json for modelspec:\/\/github\.com\/demo-db\/chinook\/chinook\)/);
  expectProblem(await problemsOf(same, { modelRegistry: modelIndex({ commit: same.publisher.commit, edit: (models) => { models[0].files.json = 'OVDB.md'; } }) }), /OVDB\.md, the files\.json of modelspec:\/\/github\.com\/demo-db\/chinook\/chinook in the ModelSpec registry, is not JSON/);
  expectProblem(await problemsOf(same, { modelRegistry: modelIndex({ commit: same.publisher.commit, edit: (models) => { delete models[0].files; } }) }), /the ModelSpec registry's record for modelspec:\/\/github\.com\/demo-db\/chinook\/chinook is not well formed \(files\.json must be a path inside the repository\)/);
  expectProblem(await problemsOf(same, { modelRegistry: modelIndex({ commit: same.publisher.commit, edit: (models) => { models[0].repository = 'https://github.com/someone/else'; } }) }), /is not well formed \(its repository and module must give that address\)/);
  // Another commit: not compared, and said so; the record is still listed.
  const behind = named();
  const registryCommit = 'a'.repeat(40);
  const result = await checkDirectory(options(behind, { modelRegistry: modelIndex({ commit: registryCommit, edit: (models) => { models[0].files.json = 'model/nowhere.json'; } }) }));
  assert.deepEqual(result.problems.filter((problem) => !problem.startsWith('index.json')), []);
  assert.equal(withoutSpellingNotices(result.warnings).length, 1);
  assert.match(withoutSpellingNotices(result.warnings)[0], new RegExp(`^databases/\\$records/chinook\\.yaml: model\\.address ${modelAddr.replaceAll('/', '\\/')} is registered in the ModelSpec registry at ${registryCommit}, but this record pins ${behind.publisher.commit}; model/chinook\\.modelspec\\.json was not compared with the registry's model/nowhere\\.json$`));
  // An address the registry does not know is not compared (the own form is not registered anywhere); an unreadable registry is a problem, never a fallback.
  assert.deepEqual(await problemsOf(named()), []);
  expectProblem(await problemsOf(named(), { loadModelRegistry: async () => { throw new Error('cannot read https://raw.githubusercontent.com/example/models/main/index.json: HTTP 503'); } }), /^databases\/\$records\/chinook\.yaml: ModelSpec registry: cannot read https:\/\/raw\.githubusercontent\.com\/example\/models\/main\/index\.json: HTTP 503/);
  // A manifest that names no address is never compared.
  assert.deepEqual(await problemsOf(world(), { loadModelRegistry: async () => { throw new Error('must not be read'); } }), []);
});

test('warnings: a refused pin is not "read", a registry commit that is not a string is shown as JSON, and both commands print them', async () => {
  // A pin that only a side branch has, and that differs from the registry's: refused, so no "the pinned commit is read".
  const chinook = { publisherOptions: { side: new Map([['extra.txt', 'only on a side branch\n']]) } };
  const side = sharedWorld({ chinook, manifest: (manifest, w) => { manifest.model.address = `${modelAddr}?ref=${w.publisher.sideCommit}`; manifest.meaning.address = `${chinookAddress}?ref=${w.publisher.sideCommit}`; } });
  const refused = await checkDirectory(sharedOptions(side));
  expectProblem(refused.problems, /model\.address pins commit [0-9a-f]{40}, which is not in the history of main/);
  assert.deepEqual(withoutSpellingNotices(refused.warnings), [], 'nothing was read, so nothing says the pinned commit is read');
  // A malformed registry commit is shown as it is written, never as [object Object].
  for (const [commit, shown] of [[{ a: 1 }, '{"a":1}'], [42, '42'], [null, 'null'], [['x'], '["x"]'], ['not a commit\u001b[2J', '"not a commit\\u001b[2J"']]) {
    const w = sharedWorld({ models: (models) => { models[0].commit = commit; } });
    const { warnings } = await checkDirectory(sharedOptions(w));
    const warning = warnings.find((text) => text.includes('ModelSpec registry registers'));
    assert.ok(warning, JSON.stringify(warnings));
    assert.ok(warning.includes(`at ${shown};`), warning);
    assert.ok(!warning.includes('[object Object]') && !warning.includes('\u001b'), warning);
  }
  // `npm run check` and `npm run index` print every warning as a "warning:" line, and a failure as "error:" lines.
  const w = sharedWorld({ chinook: chinookNamesModel, manifest: (manifest, world_) => { const newer = world_.publisher.more(new Map([['NOTES.txt', 'newer\n']])); manifest.model.address = `${modelAddr}?ref=${newer}`; manifest.meaning.address = `${chinookAddress}?ref=${newer}`; } });
  const capture = () => { const lines = { out: [], err: [] }; return { lines, io: { out: (line) => lines.out.push(line), err: (line) => lines.err.push(line) } }; };
  const written = capture();
  assert.equal(await runIndex(sharedOptions(w), written.io), 0);
  assert.deepEqual(written.lines.out, ['wrote index.json']);
  const writtenWarnings = withoutSpellingNotices(written.lines.err);
  assert.equal(writtenWarnings.length, 2);
  assert.match(writtenWarnings[0], /^warning: databases\/\$records\/chinook-acme\.yaml: model\.address pins [0-9a-f]{40}, but the ModelSpec registry registers modelspec:\/\/github\.com\/demo-db\/chinook\/chinook at [0-9a-f]{40}; the pinned commit is read$/);
  assert.match(writtenWarnings[1], /^warning: databases\/\$records\/chinook-acme\.yaml: meaning\.address pins [0-9a-f]{40}, but the MeaningGraph registry registers chinook at [0-9a-f]{40}; the pinned commit is read$/);
  assert.equal(readFileSync(join(w.dir, 'index.json'), 'utf8').includes('"chinook-acme"'), true);
  const checkedRun = capture();
  assert.equal(await runCheck(sharedOptions(w), checkedRun.io), 0);
  assert.deepEqual(checkedRun.lines.out, ['ok: 2 databases checked']);
  assert.deepEqual(checkedRun.lines.err, written.lines.err);
  // A failure: the warnings still come first, then each problem, then the count, and the exit code is 1; no index is written.
  const broken = sharedWorld({ chinook: chinookNamesModel, manifest: (manifest, world_) => { manifest.model.address = `${modelAddr}?ref=${world_.publisher.commit}`; manifest.recordsets = ['Album']; } });
  const failing = capture();
  assert.equal(await runCheck(sharedOptions(broken), failing.io), 1);
  assert.deepEqual(failing.lines.out, []);
  assert.ok(failing.lines.err.some((line) => /^error: databases\/\$records\/chinook-acme\.yaml: ovdb\.yaml: recordsets lacks ModelSpec entities/.test(line)), failing.lines.err.join('\n'));
  assert.match(failing.lines.err.at(-1), /^\d+ problems? in 2 databases$/);
  const noIndex = capture();
  assert.equal(await runIndex(sharedOptions(broken), noIndex.io), 1);
  assert.equal(existsSync(join(broken.dir, 'index.json')), false);
  assert.match(noIndex.lines.err.at(-1), /^error: cannot build index\.json:/);
  assert.deepEqual(noIndex.lines.out, []);
});

test('MODELSPEC_REGISTRY_INDEX_URL, and any index URL, must be https', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: `sha256:${createHash('sha256').update('[]').digest('hex')}`, models: [] }) }; };
  for (const url of ['data:application/json,{}', 'file:///etc/passwd', 'http://example.test/index.json', 'ftp://example.test/index.json', '/tmp/index.json', 'index.json', '', 'javascript:alert(1)', 'https:', 'HTTP://example.test/x']) {
    await assert.rejects(() => loadModelRegistry({ url, fetchImpl }), /must be read over https/, url);
  }
  assert.equal(fetched, 0, 'nothing is fetched for a URL that is refused');
  // Only raw.githubusercontent.com and github.com, on the default port and without credentials.
  for (const url of ['https://example.test/index.json', 'https://raw.githubusercontent.com.evil.example/x/index.json', 'https://evil.example/raw.githubusercontent.com/index.json', 'https://raw.githubusercontent.com@evil.example/index.json', 'https://evil.example@raw.githubusercontent.com/index.json', 'https://raw.githubusercontent.com:8443/x/index.json', 'https://gist.github.com/x/index.json', 'https://github.com/example/models/raw/main/index.json', 'https://github.com/meaninggraph/registry/raw/main/index.json', 'https://api.github.com/x', 'https://127.0.0.1/index.json', 'https://localhost/index.json']) {
    await assert.rejects(() => loadModelRegistry({ url, fetchImpl }), /(must be read from raw\.githubusercontent\.com;|must not contain credentials|must use the default https port)/, url);
    await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl }), /(must be read from raw\.githubusercontent\.com;|must not contain credentials|must use the default https port)/, url);
  }
  // The check is in the reader, not in a loader: neither registry loader can be handed a data:, file: or http: URL.
  for (const url of ['data:application/json,{}', 'file:///etc/passwd', 'http://raw.githubusercontent.com/x/index.json']) {
    await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl }), /must be read over https/, url);
  }
  assert.equal(fetched, 0, 'nothing is fetched for a URL that is refused');
  await loadModelRegistry({ url: 'https://raw.githubusercontent.com/example/models/main/index.json', fetchImpl });
  fetched = 0;
  assert.equal((await loadModelRegistry({ url: 'https://raw.githubusercontent.com/example/meaning/main/index.json', fetchImpl })).byAddress.size, 0);
  assert.equal(fetched, 1);
  const saved = process.env.MODELSPEC_REGISTRY_INDEX_URL;
  try {
    process.env.MODELSPEC_REGISTRY_INDEX_URL = 'data:application/json,{}';
    await assert.rejects(() => loadModelRegistry({ fetchImpl }), /must be read over https; "data:application\/json,\{\}" is not an https URL \(check MODELSPEC_REGISTRY_INDEX_URL\)/);
    process.env.MODELSPEC_REGISTRY_INDEX_URL = 'https://raw.githubusercontent.com/example/models/main/other.json';
    await loadModelRegistry({ fetchImpl });
  } finally {
    if (saved === undefined) delete process.env.MODELSPEC_REGISTRY_INDEX_URL; else process.env.MODELSPEC_REGISTRY_INDEX_URL = saved;
  }
  assert.equal(fetched, 2);
  // A run with a bad variable reports the registry as unreadable, for the databases that need it.
  const w = sharedWorld();
  const { problems } = await checkDirectory(options(w, { loadModelRegistry: () => loadModelRegistry({ url: 'data:text/plain,x', fetchImpl }) }));
  expectProblem(problems, /^databases\/\$records\/chinook-acme\.yaml: ModelSpec registry: the ModelSpec registry index must be read over https/);
});

test('a binding to an entity or module whose name starts with _ says why it cannot be bound', async () => {
  const bind = (model) => meaningEdit((doc) => { doc.concepts.push({ id: 'hidden', kind: 'attribute', labels: { en: 'Hidden' }, description: 'x', bindings: [{ model, role: 'entity' }] }); });
  expectProblem(await problemsOf(world({ publisher: bind('modelspec:///chinook._Hidden') })), /binding model "modelspec:\/\/\/chinook\._Hidden" is not a modelspec:\/\/\/\{module\}\.\{Entity\} reference \(the module and the entity name in a reference start with a letter, so an entity or module whose name starts with _ cannot be bound\)/);
  expectProblem(await problemsOf(world({ publisher: bind('modelspec:///_chinook.Customer') })), /is not a modelspec:\/\/\/\{module\}\.\{Entity\} reference \(the module and the entity name in a reference start with a letter/);
  // An entity named with a leading underscore is still a ModelSpec entity: it can be listed as a recordset, just not bound.
  const underscore = world({ publisher: (files) => { modelEdit((doc) => { doc.entities._Audit = { properties: { Id: { type: 'int' } } }; })(files); manifestEdit((manifest) => { manifest.recordsets.push('_Audit'); })(files); } });
  assert.deepEqual(await problemsOf(underscore), []);
});

test('the list of two-label public suffixes is short, and a name under a suffix that is not on it counts as having a subdomain', () => {
  for (const url of ['https://ovdb.co.il/sales', 'https://ovdb.com.sg/sales', 'https://ovdb.github.io/sales', 'https://ovdb.pages.dev/sales']) {
    assert.equal(hasOvdbMarker(url), true, `${url} counts the marker as a subdomain`);
  }
  for (const url of ['https://ovdb.co.uk/sales', 'https://ovdb.com.au/sales']) assert.equal(hasOvdbMarker(url), false, `${url}: the suffix is on the list, so ovdb is the registered name`);
  const readme = readFileSync(join(root, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(readme, /old OVDB host\/path marker remains available as a legacy classification helper/);
  assert.match(readme, /short two-label suffix list \(17 common ones, kept by hand in scripts\/lib\/urls\.mjs/);
  const comment = readFileSync(join(root, 'scripts', 'lib', 'urls.mjs'), 'utf8').replace(/\n\/\/ ?/g, ' ');
  assert.match(comment, /The list is short: 17 of the common ones, kept by hand/);
});

// ---- the git cache: what a planted repository can do ----

const lazyOrigin = () => {
  const source = origin(new Map([['a.txt', 'hello\n']]), { name: 'lazy' });
  gitIn(source.dir, 'config', 'uploadpack.allowFilter', 'true');
  gitIn(source.dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  return { ...source, blob: gitIn(source.dir, 'rev-parse', 'HEAD:a.txt') };
};
const partialClone = (url) => {
  const dir = join(fresh('partial'), 'repo');
  execFileSync('git', ['clone', '-q', '--bare', '--filter=blob:none', '--end-of-options', url, dir], { stdio: 'pipe', env: testGitEnv() });
  return dir;
};

test('git never fetches a missing object on its own: GIT_NO_LAZY_FETCH, and a planted remote that is not the one the repository was cloned from is refused', async () => {
  assert.equal(gitEnv().GIT_NO_LAZY_FETCH, '1');
  const source = lazyOrigin();
  // Positive control: with plain git a partial clone fetches the blob it lacks from its remote, on its own.
  const control = partialClone(source.url);
  assert.equal(execFileSync('git', ['-C', control, 'cat-file', '-p', source.blob], { stdio: 'pipe', env: testGitEnv() }).toString(), 'hello\n');
  // With this module's git it does not.
  const clone = partialClone(source.url);
  assert.throws(() => git(['-C', clone, 'cat-file', '-p', source.blob]), /unable to read|fatal/);
  // The planted remote: the repository is a partial clone whose origin is somewhere else. It is not the repository cloned from the url.
  assert.equal(cacheRepoSound(clone, { url: source.url }), true, 'the clone of that url is sound');
  assert.equal(cacheRepoSound(clone, { url: 'file:///somewhere/else' }), false, 'another url');
  gitIn(clone, 'config', 'remote.origin.url', 'file:///planted');
  assert.equal(cacheRepoSound(clone, { url: source.url }), false, 'a planted remote.origin.url');
  gitIn(clone, 'config', '--add', 'remote.origin.url', source.url);
  assert.equal(cacheRepoSound(clone, { url: source.url }), false, 'two urls');
  // A one-commit repository was made by `init` and a fetch that names the url: it has no remote at all.
  const oneCommit = fresh('repo');
  gitIn(oneCommit, 'init', '-q', '--bare');
  assert.equal(cacheRepoSound(oneCommit, { commit: 'a'.repeat(40), url: source.url }), true);
  gitIn(oneCommit, 'config', 'remote.origin.url', 'file:///planted');
  assert.equal(cacheRepoSound(oneCommit, { commit: 'a'.repeat(40), url: source.url }), false, 'a remote in a one-commit repository');
  const promisor = fresh('repo');
  gitIn(promisor, 'init', '-q', '--bare');
  gitIn(promisor, 'config', 'extensions.partialclone', 'origin');
  assert.equal(cacheRepoSound(promisor, { commit: 'a'.repeat(40) }), false, 'a promisor in a one-commit repository');
  // End to end: a history clone in the cache whose remote was changed is thrown away and made again from the right url.
  const w = world();
  const url = w.urlFor(chinookUrl);
  const history = join(w.cacheDir, 'history');
  assert.equal(onBranch(url, 'main', w.publisher.commit, history, new Set()), true);
  const dir = historyPath(history, url, 'main');
  assert.equal(gitIn(dir, 'config', '--get', 'remote.origin.url'), url);
  gitIn(dir, 'config', 'remote.origin.url', 'file:///planted');
  assert.equal(onBranch(url, 'main', w.publisher.commit, history, new Set()), true);
  assert.equal(gitIn(dir, 'config', '--get', 'remote.origin.url'), url, 'made again');
});

test('a cached repository directory that is itself a symbolic link is never used, even to a sound repository; the link is replaced, its target left alone', async () => {
  const w = world();
  const cache = fresh('cache');
  openCommit(w.publisher.url, w.publisher.commit, cache);
  const repo = readdirSync(cache).map((name) => join(cache, name)).find((path) => existsSync(join(path, 'HEAD')));
  const elsewhere = join(fresh('elsewhere'), 'copy');
  cpSync(repo, elsewhere, { recursive: true });
  assert.equal(cacheRepoSound(elsewhere, { commit: w.publisher.commit }), true, 'the copy is a sound repository');
  rmSync(repo, { recursive: true });
  symlinkSync(elsewhere, repo);
  assert.equal(cacheRepoSound(repo, { commit: w.publisher.commit }), false, 'the link to it is not');
  writeFileSync(join(elsewhere, 'target-marker'), 'x');
  assert.match(openCommit(w.publisher.url, w.publisher.commit, cache).read('OVDB.md'), /ovdb: 1/);
  assert.equal(lstatSync(repo).isSymbolicLink(), false, 'the link was replaced by a real directory');
  assert.ok(cacheRepoSound(repo, { commit: w.publisher.commit }));
  assert.equal(existsSync(join(elsewhere, 'target-marker')), true, 'the target was not touched');
  // A dangling link at the repository\'s place does not stop the run either, and history clones are covered too.
  rmSync(repo, { recursive: true });
  symlinkSync(join(scratch, `nowhere-${count++}`), repo);
  assert.match(openCommit(w.publisher.url, w.publisher.commit, cache).read('OVDB.md'), /ovdb: 1/);
  assert.equal(lstatSync(repo).isSymbolicLink(), false);
  const url = w.urlFor(chinookUrl);
  const history = join(w.cacheDir, 'history');
  assert.equal(onBranch(url, 'main', w.publisher.commit, history, new Set()), true);
  const clone = historyPath(history, url, 'main');
  const copy = join(fresh('elsewhere'), 'copy');
  cpSync(clone, copy, { recursive: true });
  rmSync(clone, { recursive: true });
  symlinkSync(copy, clone);
  assert.equal(onBranch(url, 'main', w.publisher.commit, history, new Set()), true);
  assert.equal(lstatSync(clone).isSymbolicLink(), false);
  assert.equal(existsSync(join(copy, 'HEAD')), true);
});

// ---- a history clone that cannot be fetched into ----

// A publisher whose big file changes a little with every commit, on a server that honours the partial-clone filter
// (uploadpack.allowFilter, as GitHub does). A commits-only clone of it that is several commits behind is the real
// failure of the issue: asked for no filter, the server sends a thin pack whose deltas are made against trees and
// blobs that the clone does not have, and git, which must not fetch them itself, stops with "unresolved deltas".
const bigFile = (version) => Array.from({ length: 4000 }, (_, line) => `line ${line} of the file, some text that compresses well${line % 500 === version ? ' (changed)' : ''}\n`).join('');
function behindPublisher({ commitsBehind = 3 } = {}) {
  const source = origin(new Map([['big.txt', bigFile(-1)], ['sub/other.txt', 'x\n']]), { name: 'behind' });
  gitIn(source.dir, 'config', 'uploadpack.allowFilter', 'true');
  const history = join(fresh('history'), 'history');
  const url = source.url;
  const first = onBranch(url, 'main', source.commit, history, new Set());
  assert.equal(first, true);
  const dir = historyPath(history, url, 'main');
  writeFileSync(join(dir, 'stale-marker'), 'the entry that was there before\n');
  // A fetch that names the URL and asks for the filter registers `[remote "<url>"]` with it, after which git applies the
  // filter to every later fetch of that URL. The entry of the issue was made before that, so it has no such section.
  try { git(['config', '--file', join(dir, 'config'), '--remove-section', `remote.${url}`]); } catch { /* the first clone has none */ }
  let head = source.commit;
  for (let n = 0; n < commitsBehind; n += 1) head = source.more([['big.txt', bigFile(n)]]);
  const fetchWithoutFilter = (target) => git(['-C', target, 'fetch', '-q', '--force', '--end-of-options', url, '+refs/heads/main:refs/heads/main']);
  return { source, history, url, dir, head, fetchWithoutFilter };
}
const unpackFailure = (error) => /unresolved deltas|unpack-objects failed/.test(String(error.stderr ?? error.message));
const tempEntries = (history) => readdirSync(history).filter((name) => name.startsWith('.'));

// Runs `work` with a `git` in front of PATH that records every call the module makes (arguments and GIT_* variables)
// and then runs the real git, and with hostile inherited GIT_* variables the module must drop.
function recordedGit(work) {
  const shim = fresh('shim');
  const log = join(shim, 'calls.log');
  const real = execFileSync('which', ['git'], { env: process.env }).toString().trim();
  writeFileSync(join(shim, 'git'), `#!/bin/sh
{ printf 'CALL'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; env | grep '^GIT_' | sort | sed 's/^/ENV\\t/'; echo END; } >> '${log}'
exec '${real}' "$@"
`, { mode: 0o755 });
  const hostile = { GIT_DIR: join(shim, 'nowhere'), GIT_WORK_TREE: shim, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: join(shim, 'evil-hooks'), GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/evil'" };
  const saved = { PATH: process.env.PATH, ...Object.fromEntries(Object.keys(hostile).map((name) => [name, process.env[name]])) };
  Object.assign(process.env, hostile, { PATH: `${shim}:${process.env.PATH}` });
  let outcome;
  try { outcome = { value: work() }; } catch (error) { outcome = { error }; } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
  const calls = existsSync(log) ? readFileSync(log, 'utf8').split('END\n').filter(Boolean).map((block) => {
    const lines = block.split('\n').filter(Boolean);
    return { args: lines[0].split('\t').slice(1), env: Object.fromEntries(lines.slice(1).map((line) => line.replace(/^ENV\t/, '').split(/=(.*)/s).slice(0, 2))) };
  }) : [];
  if (outcome.error) { outcome.error.calls = calls; throw outcome.error; }
  return { value: outcome.value, calls };
}
const hardenedArgs = ['-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', '-c', 'core.useReplaceRefs=false'];
// What every git call the module makes must have, whatever it does.
const assertHardened = (calls) => {
  assert.ok(calls.length > 0, 'the module ran git');
  for (const { args, env } of calls) {
    assert.deepEqual(args.slice(0, hardenedArgs.length), hardenedArgs, args.join(' '));
    assert.equal(env.GIT_NO_LAZY_FETCH, '1', args.join(' '));
    assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1', args.join(' '));
    assert.equal(env.GIT_CONFIG_GLOBAL, devNull, args.join(' '));
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1', args.join(' '));
    assert.equal(env.GIT_TERMINAL_PROMPT, '0', args.join(' '));
    assert.equal(env.GIT_ALLOW_PROTOCOL, 'https:file', args.join(' '));
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS']) assert.equal(name in env, false, `${name} reached git: ${args.join(' ')}`);
    // A url or a branch from a record only ever comes after --end-of-options.
    if (['clone', 'fetch', 'ls-remote'].includes(args[hardenedArgs.length] === '-C' ? args[hardenedArgs.length + 2] : args[hardenedArgs.length])) assert.ok(args.includes('--end-of-options'), args.join(' '));
  }
};
const cloneCall = (calls) => calls.filter(({ args }) => args[hardenedArgs.length] === 'clone');

test('an incremental fetch into a history clone that is several commits behind works with the checker\'s git environment: it asks for the clone\'s own filter, so the clone stays commits-only and is kept', async () => {
  const p = behindPublisher();
  // Positive control: the stand-in is the failure of the issue. The same fetch without the filter dies on a copy of the clone.
  const copy = join(fresh('copy'), 'clone');
  cpSync(p.dir, copy, { recursive: true });
  assert.throws(() => p.fetchWithoutFilter(copy), unpackFailure);
  const tree = gitIn(p.source.dir, 'rev-parse', `${p.head}^{tree}`);
  const { calls } = recordedGit(() => assert.equal(onBranch(p.url, 'main', p.head, p.history, new Set()), true));
  assert.equal(existsSync(join(p.dir, 'stale-marker')), true, 'the cached clone was fetched into, not replaced');
  assert.equal(cloneCall(calls).length, 0, 'no fresh clone was needed');
  assert.ok(calls.some(({ args }) => args.includes('fetch') && args.includes('--filter=tree:0')));
  assertHardened(calls);
  assert.throws(() => git(['-C', p.dir, 'cat-file', '-e', tree]), /./, 'the filter held: the new commit\'s tree was not downloaded');
  assert.equal(cacheRepoSound(p.dir, { url: p.url }), true, 'still a clone this module made, so the next run reuses it');
  const inode = identity(p.dir);
  assert.equal(onBranch(p.url, 'main', p.head, p.history, new Set()), true);
  assert.equal(identity(p.dir), inode, 'and it does');
  assert.deepEqual(tempEntries(p.history), []);
});

test('a history clone that cannot be fetched into is replaced by a fresh clone made with the same hardening as a first clone; the run succeeds and the unusable entry is gone', async () => {
  const p = behindPublisher();
  // The server stops honouring the filter, as a mirror or a changed hoster could: the fetch is the issue's failure again,
  // now in spite of the filter, so the fallback is what makes the run work.
  gitIn(p.source.dir, 'config', 'uploadpack.allowFilter', 'false');
  const copy = join(fresh('copy'), 'clone');
  cpSync(p.dir, copy, { recursive: true });
  assert.throws(() => git(['-C', copy, 'fetch', '-q', '--force', '--filter=tree:0', '--end-of-options', p.url, '+refs/heads/main:refs/heads/main']), unpackFailure);
  const before = identity(p.dir);
  const { calls } = recordedGit(() => assert.equal(onBranch(p.url, 'main', p.head, p.history, new Set()), true));
  assert.notEqual(identity(p.dir), before, 'the entry was replaced');
  assert.equal(existsSync(join(p.dir, 'stale-marker')), false, 'the unusable entry is gone, not reused');
  assert.deepEqual(tempEntries(p.history), [], 'nothing of the old entry or of the clone is left in the cache');
  assert.equal(cacheRepoSound(p.dir, { url: p.url }), true);
  assert.equal(git(['-C', p.dir, 'rev-parse', 'refs/heads/main']).trim(), p.head);
  // The fresh clone is the same kind of repository as a first clone: bare, from the verified URL, no hooks, no index, no checkout.
  assert.equal(git(['-C', p.dir, 'rev-parse', '--is-bare-repository']).trim(), 'true');
  assert.equal(git(['-C', p.dir, 'config', '--get-all', 'remote.origin.url']).trim(), p.url);
  assert.equal(git(['-C', p.dir, 'config', '--get', 'remote.origin.partialclonefilter']).trim(), 'tree:0');
  assert.equal(existsSync(join(p.dir, 'hooks')), false, 'cloned with --template=');
  assert.equal(existsSync(join(p.dir, 'index')), false);
  assert.equal(existsSync(join(p.dir, 'shallow')), false);
  // Every call, the fresh clone's included, had the cleaned GIT_* environment and every hardening; it was made once, like a first clone.
  assertHardened(calls);
  const fallback = cloneCall(calls);
  assert.equal(fallback.length, 1, 'one fresh clone, no loop');
  const firstClone = recordedGit(() => onBranch(p.url, 'main', p.head, join(fresh('history'), 'history'), new Set()));
  const normalised = ({ args, env }) => ({ args: [...args.slice(0, -1), 'DESTINATION'], env });
  assert.deepEqual(normalised(fallback[0]), normalised(cloneCall(firstClone.calls)[0]), 'the same arguments and environment as a first clone');
  assert.ok(fallback[0].args.includes('--template=') && fallback[0].args.includes('--filter=tree:0') && fallback[0].args.includes('--single-branch'));
  assert.ok(fallback[0].args.indexOf('--end-of-options') < fallback[0].args.indexOf(p.url));
});

test('a remote that fails for the fetch and for the fresh clone gives one clear error from the remote, tries one clone, and leaves the cache as it was', async () => {
  const p = behindPublisher();
  const gone = `${p.source.dir}-moved`;
  renameSync(p.source.dir, gone);
  const before = identity(p.dir);
  let error;
  try { recordedGit(() => onBranch(p.url, 'main', p.head, p.history, new Set())); } catch (thrown) { error = thrown; }
  assert.ok(error, 'the run failed');
  const { calls } = error;
  assert.match(error.message, new RegExp(`^cannot read the history of main in ${p.url.replace(/[.+?^${}()|[\]\\]/g, '\\$&')}: '[^']*' does not appear to be a git repository$`));
  assert.equal(error.message.split('\n').length, 1, 'one line');
  assert.equal(cloneCall(calls).length, 1, 'one fresh clone, no loop');
  assertHardened(calls);
  assert.equal(identity(p.dir), before, 'the entry is still the one that was there: a remote that is down does not cost the cache');
  assert.equal(existsSync(join(p.dir, 'stale-marker')), true);
  assert.deepEqual(tempEntries(p.history), [], 'no half-made clone');
  // The remote comes back: the same entry is fetched into, not replaced.
  renameSync(gone, p.source.dir);
  assert.equal(onBranch(p.url, 'main', p.head, p.history, new Set()), true);
  assert.equal(identity(p.dir), before);
  // A clone that cannot be made, with nothing cached, leaves nothing either.
  const empty = join(fresh('history'), 'history');
  renameSync(p.source.dir, gone);
  assert.throws(() => onBranch(p.url, 'main', p.head, empty, new Set()), /cannot read the history of main/);
  assert.deepEqual(readdirSync(empty), []);
  renameSync(gone, p.source.dir);
});

test('only the entry that was found unusable is replaced: a replacement that another run moved in first is kept, and the loser leaves no trace', async () => {
  const slot = fresh('slot');
  const scratchDir = fresh('scratch');
  const repository = (marker) => {
    const dir = join(fresh('repository'), 'repo');
    mkdirSync(dir);
    gitIn(dir, 'init', '-q', '--bare');
    writeFileSync(join(dir, marker), marker);
    return dir;
  };
  const entry = join(slot, 'entry');
  renameSync(repository('stale'), entry);
  const unusable = identity(entry);
  assert.ok(unusable);
  // Another run replaced the unusable entry before this one got to it: it is kept, this run's clone is dropped.
  rmSync(entry, { recursive: true });
  renameSync(repository('from-the-other-run'), entry);
  const mine = repository('mine');
  install(mine, entry, () => cacheRepoSound(entry), scratchDir, unusable);
  assert.equal(existsSync(join(entry, 'from-the-other-run')), true, 'the other run\'s fresh clone was not deleted');
  assert.equal(existsSync(mine), false);
  assert.deepEqual(readdirSync(scratchDir), []);
  // The entry still there is the unusable one although it looks sound: it is replaced, moved aside first and then removed.
  const stillThere = identity(entry);
  const second = repository('second');
  install(second, entry, () => cacheRepoSound(entry), scratchDir, stillThere);
  assert.equal(existsSync(join(entry, 'second')), true);
  assert.equal(existsSync(join(entry, 'from-the-other-run')), false);
  assert.deepEqual(readdirSync(scratchDir), []);
  // Another run swaps the entry in the moment this one has looked at it: the replacement is not moved aside.
  let swapped = false;
  const replaced = identity(entry);
  const third = repository('third');
  install(third, entry, () => {
    if (!swapped) { swapped = true; rmSync(entry, { recursive: true }); renameSync(repository('swapped-in'), entry); return false; }
    return cacheRepoSound(entry);
  }, scratchDir, undefined);
  assert.notEqual(identity(entry), replaced);
  assert.equal(existsSync(join(entry, 'swapped-in')), true, 'the swapped-in clone survived');
  assert.deepEqual(readdirSync(scratchDir), []);
});

test('several runs that start on the same unusable history clone all succeed and leave one sound entry', async () => {
  const p = behindPublisher();
  gitIn(p.source.dir, 'config', 'uploadpack.allowFilter', 'false');
  const script = `import { setGitProtocols, onBranch } from ${JSON.stringify(new URL('./lib/git.mjs', import.meta.url).href)};
    setGitProtocols('https:file');
    const [url, commit, history] = process.argv.slice(1);
    if (!onBranch(url, 'main', commit, history)) throw new Error('not on the branch');`;
  for (let round = 0; round < 3; round += 1) {
    const history = join(fresh('history'), 'history');
    mkdirSync(history, { recursive: true });
    const entry = historyPath(history, p.url, 'main');
    cpSync(p.dir, entry, { recursive: true });
    const results = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => {
      execFile(process.execPath, ['--input-type=module', '-e', script, p.url, p.head, history], (error, stdout, stderr) => resolve({ error, stderr }));
    })));
    for (const { error, stderr } of results) assert.equal(error, null, stderr);
    assert.equal(existsSync(join(entry, 'stale-marker')), false, 'replaced');
    assert.equal(cacheRepoSound(entry, { url: p.url }), true);
    assert.equal(git(['-C', entry, 'rev-parse', 'refs/heads/main']).trim(), p.head);
    assert.deepEqual(tempEntries(history), []);
  }
});

test('a promisor remote that a filtered fetch registers under the URL is part of what a history clone may hold, for that URL only', async () => {
  const p = behindPublisher();
  assert.equal(onBranch(p.url, 'main', p.head, p.history, new Set()), true);
  const keys = git(['config', '--file', join(p.dir, 'config'), '--list', '--name-only']).split('\n');
  assert.ok(keys.includes(`remote.${p.url}.promisor`) && keys.includes(`remote.${p.url}.partialclonefilter`), keys.join(', '));
  assert.equal(cacheRepoSound(p.dir, { url: p.url }), true);
  assert.equal(cacheRepoSound(p.dir, { url: `${p.url}-other` }), false, 'another url');
  assert.equal(cacheRepoSound(p.dir), false, 'no url to hold it against');
  // Nothing else in that section is allowed: not a url, a proxy or a helper.
  for (const key of ['url', 'proxy', 'uploadpack', 'pushurl', 'vcs']) {
    const probe = join(fresh('probe'), 'clone');
    cpSync(p.dir, probe, { recursive: true });
    git(['config', '--file', join(probe, 'config'), `remote.${p.url}.${key}`, 'x']);
    assert.equal(cacheRepoSound(probe, { url: p.url }), false, key);
  }
});

const gitAtLeast = (major, minor) => {
  const [found, foundMinor] = /(\d+)\.(\d+)/.exec(execFileSync('git', ['--version'], { env: testGitEnv() }).toString()).slice(1).map(Number);
  return found > major || (found === major && foundMinor >= minor);
};

test('git 2.54 and later run hooks that a repository\'s configuration defines (hook.<name>.command), wherever core.hooksPath points; the configuration allow-list keeps them out', async () => {
  const marker = join(scratch, `config-hook-ran-${count++}`);
  const planted = (dir) => {
    mkdirSync(dir, { recursive: true });
    gitIn(dir, 'init', '-q', '--bare');
    writeFileSync(join(dir, 'config'), `${readFileSync(join(dir, 'config'), 'utf8')}[hook "plant"]\n\tevent = reference-transaction\n\tcommand = touch '${marker}'\n`);
  };
  const dir = fresh('repo');
  planted(dir);
  assert.equal(cacheRepoSound(dir), false, 'a configured hook is not in the allow-list');
  assert.equal(cacheRepoSound(dir, { commit: 'a'.repeat(40) }), false);
  if (gitAtLeast(2, 54)) {
    // Positive control: this git runs it, with core.hooksPath pointed at nothing as the module does.
    const tree = gitIn(dir, 'mktree');
    const commit = gitIn(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', tree, '-m', 'x');
    gitIn(dir, '-c', `core.hooksPath=${devNull}`, 'update-ref', 'refs/heads/control', commit);
    assert.equal(existsSync(marker), true, 'the configured hook runs although core.hooksPath is /dev/null');
    rmSync(marker, { force: true });
  }
  // A cache that holds such a repository where the history clone goes: it is thrown away, and the hook never runs.
  const w = world();
  const target = historyPath(join(w.cacheDir, 'history'), w.urlFor(chinookUrl), 'main');
  planted(target);
  const { problems } = await checkDirectory(options(w));
  assert.deepEqual(problems.filter((problem) => !problem.startsWith('index.json')), []);
  assert.equal(existsSync(marker), false, 'the configured hook did not run during the check');
  assert.equal(cacheRepoSound(target, { url: w.urlFor(chinookUrl) }), true, 'the repository there now is the one made here');
  // The same for every other key that makes git run something.
  for (const key of ['hook.x.command', 'hook.x.event', 'hook.x.enabled', 'core.fsmonitor', 'core.hooksPath', 'core.attributesFile', 'core.sshCommand', 'core.pager', 'core.editor', 'core.gitProxy', 'filter.x.clean', 'filter.x.smudge', 'diff.x.textconv', 'diff.external', 'merge.x.driver', 'credential.helper', 'gpg.program', 'uploadpack.packObjectsHook', 'remote.origin.uploadpack', 'remote.origin.receivepack', 'remote.origin.proxy', 'url.x.insteadOf', 'safe.directory', 'maintenance.auto', 'gc.auto', 'includeIf.gitdir:/.path']) {
    const probe = fresh('repo');
    gitIn(probe, 'init', '-q', '--bare');
    gitIn(probe, 'config', '--file', join(probe, 'config'), key, 'x');
    assert.equal(cacheRepoSound(probe), false, key);
  }
});

test('the cache keeps no checkout: bare repositories only, no index and no work tree, so there is no index to trust and no .gitattributes to obey', async () => {
  const w = world({ publisher: (files) => { files.set('.gitattributes', '* text eol=crlf\n*.yaml filter=evil\n* export-ignore\n'); } });
  const cache = fresh('cache');
  const files = openCommit(w.publisher.url, w.publisher.commit, cache);
  const body = files.read('OVDB.md');
  const url = w.urlFor(chinookUrl);
  assert.equal(onBranch(url, 'main', w.publisher.commit, join(cache, 'history'), new Set()), true);
  // Everything in the cache is a bare repository: git says so, there is no index, no work tree and no checked-out file.
  const repositories = [...readdirSync(cache).filter((name) => !name.startsWith('.') && name !== 'history').map((name) => join(cache, name)), ...readdirSync(join(cache, 'history')).filter((name) => !name.startsWith('.')).map((name) => join(cache, 'history', name))];
  assert.ok(repositories.length >= 2, repositories.join(', '));
  for (const repo of repositories) {
    assert.equal(gitIn(repo, 'rev-parse', '--is-bare-repository'), 'true', repo);
    assert.equal(existsSync(join(repo, 'index')), false, `${repo} has no index`);
    assert.deepEqual(readdirSync(repo).filter((name) => ['OVDB.md', 'ovdb.yaml', '.gitattributes', 'model'].includes(name)), [], `${repo} holds no checked-out file`);
  }
  // A tracked .gitattributes, and one planted in the repository's info/, change nothing: files are read from the object store, byte for byte.
  const repo = repositories.find((path) => existsSync(join(path, 'shallow')));
  mkdirSync(join(repo, 'info'), { recursive: true });
  writeFileSync(join(repo, 'info', 'attributes'), '* text eol=crlf\n* filter=evil\n* ident\n');
  const again = openCommit(w.publisher.url, w.publisher.commit, cache);
  assert.equal(again.read('OVDB.md'), body);
  assert.ok(!body.includes('\r'), 'no line ending was rewritten');
  assert.equal(again.read('OVDB.md'), fixtureChinook.get('OVDB.md'));
  // An index file is something a bare repository made here never has: a repository with one is not trusted.
  const withIndex = fresh('repo');
  gitIn(withIndex, 'init', '-q', '--bare');
  assert.equal(cacheRepoSound(withIndex), true);
  writeFileSync(join(withIndex, 'index'), 'DIRC');
  assert.equal(cacheRepoSound(withIndex), false);
  // The whole check passes with a tracked .gitattributes in the publisher's repository.
  assert.deepEqual(await problemsOf(w), []);
});

test('an optional homepage is accepted in both forms, held to the URL rules, and published only when the manifest has one', async () => {
  const site = 'https://chinookdb.com/';
  // Without it (the fixture, like the pinned Chinook): no key in the entry.
  const [plain] = (await index(world())).databases;
  assert.equal('homepage' in plain, false);
  // Own form, on the canonical origin or on any other.
  for (const homepage of [site, 'https://www.example.org/databases/chinook', 'https://acme.com/']) {
    const withHomepage = world({ publisher: manifestEdit((manifest) => { manifest.homepage = homepage; }) });
    assert.deepEqual(await problemsOf(withHomepage), [], homepage);
    const [entry] = (await index(withHomepage)).databases;
    assert.equal(entry.homepage, homepage);
  }
  // Shared form.
  const shared = sharedWorld(hosterManifestEdit((manifest) => { manifest.homepage = 'https://acme.com/chinook'; }));
  assert.deepEqual(await sharedProblems(shared), []);
  const [chinook, acme] = (await sharedIndex(shared)).databases;
  assert.equal(acme.homepage, 'https://acme.com/chinook');
  assert.equal('homepage' in chinook, false);
  // Refused like every other URL a manifest publishes, and more strictly: it is published as written.
  const refused = [
    ['http://chinookdb.com/', /homepage must be https, not http/],
    ['https://user:pw@chinookdb.com/', /homepage must not contain credentials/],
    ['https://chinookdb.com/?x=1', /homepage must not contain a query/],
    ['https://chinookdb.com/#top', /homepage must not contain a fragment/],
    ['https://127.0.0.1/', /homepage 127\.0\.0\.1 is an IP address/],
    ['https://[::1]/', /homepage \[::1\] is an IP address/],
    ['https://localhost/', /homepage localhost is a single-label name/],
    ['https://metadata.google.internal/', /homepage metadata\.google\.internal is a local, internal or reserved name/],
    ['https://CHINOOKDB.com/', /homepage is not written canonically/],
    ['https://acme.com', /homepage is not written canonically \(it would be https:\/\/acme\.com\/\)/],
    ['chinookdb.com', /homepage is not a URL/],
    ['', /homepage is not a URL \(leave homepage out when the database has no website\)/],
    [null, /homepage is not a URL \(leave homepage out/],
    [42, /homepage is not a URL \(leave homepage out/],
    // Ports, punctuation that could leave an HTML attribute, percent escapes, length.
    ['https://acme.com:22/', /homepage must not name a port/],
    ['https://acme.com:443/', /homepage must not name a port \(not even :443\)/],
    ['https://acme.com:0/', /homepage must not name a port/],
    ['https://x"onmouseover="alert(1)"y=".example.com/', /homepage host .* must be lower-case labels of ASCII letters, digits and hyphen/],
    ['https://example.com/\'onmouseover=\'alert(1)\'y=\'', /homepage path may only use A-Z a-z 0-9 \. _ ~ \/ and -/],
    ['https://acme.com/a&b=c', /homepage path may only use/],
    ['https://acme.com/a;b', /homepage path may only use/],
    ['https://acme.com/a,b', /homepage path may only use/],
    ['https://acme.com/a(b)', /homepage path may only use/],
    ['https://acme.com/a@b', /homepage path may only use/],
    ['https://acme.com/a+b', /homepage path may only use/],
    ['https://acme.com/a%2Fb', /homepage must not contain a percent escape/],
    ['https://acme.com/a%27b', /homepage must not contain a percent escape/],
    ['https://acme.com/a//b', /homepage has an empty path segment/],
    ['https://acme.com/a/./b', /homepage is not written canonically/],
    ['https://acme.com/a/../b', /homepage is not written canonically/],
    ['https://-acme.com/', /homepage host -acme\.com must be lower-case labels/],
    ['https://acme-.com/', /homepage host acme-\.com must be lower-case labels/],
    ['https://acme_x.com/', /homepage host acme_x\.com must be lower-case labels/],
    ['https://acme.com./', /homepage .* ends with a dot/],
    ['https://b\u00fccher.example.com/', /homepage is not a URL|must be lower-case labels|canonically/],
    [`https://acme.com/${'a'.repeat(200)}`, /homepage is longer than 200 characters/],
  ];
  for (const [homepage, pattern] of refused) {
    expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.homepage = homepage; }) })), new RegExp(`ovdb\\.yaml: ${pattern.source}`));
    expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit((manifest) => { manifest.homepage = homepage; }))), new RegExp(`ovdb\\.yaml: ${pattern.source}`));
  }
  expectProblem(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.homepage = ['https://chinookdb.com/']; }) })), /ovdb\.yaml: homepage is not a URL/);
  // What is accepted: letters, digits, hyphen in the host (two labels or more), and A-Z a-z 0-9 . _ ~ / - in the path; 200 characters.
  for (const homepage of ['https://acme.com/', 'https://a-b.c-d.example.org/A/b_c/d-e/f.g~h', `https://acme.com/${'a'.repeat(200 - 'https://acme.com/'.length)}`, 'https://xn--bcher-kva.de/']) {
    assert.deepEqual(await problemsOf(world({ publisher: manifestEdit((manifest) => { manifest.homepage = homepage; }) })), [], homepage);
  }
});

test('the registries are searched ignoring case: a model registered with capitals, a graph reached from a meaning file in another case', async () => {
  // The ModelSpec registry spells the repository with capitals: the manifest's lower-case address finds it.
  const capitals = (models) => { models[0].address = 'modelspec://github.com/Demo-DB/Chinook/chinook'; models[0].repository = 'https://github.com/Demo-DB/Chinook'; };
  const found = sharedWorld({ manifest: (manifest, w) => { w.urls.set('https://github.com/Demo-DB/Chinook', w.publisher.url); }, models: capitals });
  assert.deepEqual(await sharedProblems(found), []);
  const acme = (await sharedIndex(found)).databases.find((database) => database.recordId === 'chinook-acme');
  assert.equal(acme.model.address, modelAddr, 'the index spells the model address in lower case, the module as written');
  // Still a problem when the record is not that repository's, and when the registry lists the model twice.
  expectProblem(await sharedProblems(sharedWorld({ models: (models) => { models[0].address = 'modelspec://github.com/Demo-DB/Chinook/chinook'; models[0].repository = 'https://github.com/someone/else'; } })), /is not well formed \(its repository and module must give that address\)/);
  expectProblem(await sharedProblems(sharedWorld({ models: (models) => { models.push({ ...models[0], id: 'chinook-twice', address: 'modelspec://github.com/DEMO-DB/chinook/chinook' }); } })), /model\.address modelspec:\/\/github\.com\/demo-db\/chinook\/chinook matches 2 records of the ModelSpec registry \(.*\), which differ only in case/);
  // Another case of the module is another module.
  expectProblem(await sharedProblems(sharedWorld({ models: (models) => { models[0].address = 'modelspec://github.com/demo-db/chinook/Chinook'; } })), /is not registered in the ModelSpec registry/);
  // A meaning file that reaches core by an address in another case than the registry's: found, with one rule for every lookup.
  const core = world({
    registry: (graphs) => { graphs[1].address = 'meaning://github.com/MeaningGraph/Core'; graphs[1].repository = 'https://github.com/MeaningGraph/Core'; },
  });
  core.urls.set('https://github.com/MeaningGraph/Core', core.core.url);
  assert.deepEqual(await problemsOf(core), []);
  const [chinook] = (await index(core)).databases;
  assert.equal(field(chinook, 'Customer', 'Country').meanings[0].values_of.address, `meaning://github.com/MeaningGraph/Core/country?ref=${core.corePin}`, 'the index spells it the way the registry does');
});

test('registry reads time out and are tried twice, and say which registry failed', async () => {
  const body = (graphs) => JSON.stringify({ format: 'meaning-registry/draft-1', checksum: `sha256:${createHash('sha256').update(JSON.stringify(graphs)).digest('hex')}`, graphs });
  const url = 'https://raw.githubusercontent.com/example/meaning/main/index.json';
  // A dropped connection, then an answer: one retry.
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls === 1) throw new Error('fetch failed'); return { ok: true, status: 200, text: async () => body([]) }; };
  assert.equal((await loadMeaningRegistry({ url, fetchImpl: flaky, retryDelayMs: 0 })).byId.size, 0);
  assert.equal(calls, 2);
  // A 503 and then success; the same for the ModelSpec registry.
  calls = 0;
  const busy = async () => { calls += 1; return calls === 1 ? { ok: false, status: 503 } : { ok: true, status: 200, text: async () => JSON.stringify({ format: 'modelspec-registry/draft-1', checksum: `sha256:${createHash('sha256').update('[]').digest('hex')}`, models: [] }) }; };
  assert.equal((await loadModelRegistry({ url, fetchImpl: busy, retryDelayMs: 0 })).byAddress.size, 0);
  assert.equal(calls, 2);
  // Two failures: an error that names the registry, the URL and the last reason; exactly two attempts.
  calls = 0;
  const refusedBy = (code, message) => async () => { calls += 1; throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) }); };
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: refusedBy('ENOTFOUND', 'getaddrinfo ENOTFOUND raw.githubusercontent.com'), retryDelayMs: 0 }), /^Error: cannot read the ModelSpec registry \(https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json\): fetch failed \(ENOTFOUND\)$/);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: refusedBy('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error'), retryDelayMs: 0 }), /: fetch failed \(UND_ERR_CONNECT_TIMEOUT\)$/);
  calls = 0;
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: async () => { calls += 1; throw new Error('plain failure'); }, retryDelayMs: 0 }), /: plain failure$/);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: async () => { calls += 1; return { ok: false, status: 502 }; }, retryDelayMs: 0 }), /^Error: cannot read the MeaningGraph registry \(https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json\): HTTP 502$/);
  assert.equal(calls, 2);
  // A 404 or 403 is final: no second attempt.
  calls = 0;
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: async () => { calls += 1; return { ok: false, status: 404 }; }, retryDelayMs: 0 }), /HTTP 404/);
  assert.equal(calls, 1);
  // A connection that never answers, and a body that never ends, are cut off, with the abort signal passed to fetch.
  let signal;
  const hung = async (requested, init) => { calls += 1; signal = init.signal; return new Promise(() => {}); };
  calls = 0;
  const started = Date.now();
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: hung, timeoutMs: 30, retryDelayMs: 0 }), /^Error: cannot read the ModelSpec registry \(https:\/\/raw\.githubusercontent\.com\/example\/meaning\/main\/index\.json\): no answer within 30 ms$/);
  assert.equal(calls, 1, 'one deadline for the whole read: a silent port uses it up, there is no second 30 ms');
  assert.ok(Date.now() - started < 1000);
  assert.equal(signal.aborted, true);
  // A failure, then silence: the deadline still ends it, and the message keeps what the first attempt said.
  calls = 0;
  const failsThenHangs = async (requested, init) => { calls += 1; if (calls === 1) throw new Error('connection reset'); return new Promise(() => {}); };
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: failsThenHangs, timeoutMs: 60, retryDelayMs: 0 }), /: no answer within 60 ms \(the last attempt failed with connection reset\)$/);
  assert.equal(calls, 2);
  // The retry delay counts against the deadline too.
  calls = 0;
  const start = Date.now();
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: async () => { calls += 1; throw new Error('down'); }, timeoutMs: 50, retryDelayMs: 10_000 }), /no answer within 50 ms \(the last attempt failed with down\)$/);
  assert.equal(calls, 1);
  assert.ok(Date.now() - start < 2000, 'a long retry delay does not outlast the deadline');
  // A certificate failure will not pass on a second try; a 304 is not a redirect.
  calls = 0;
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: async () => { calls += 1; throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }) }); }, retryDelayMs: 0 }), /: fetch failed \(UNABLE_TO_VERIFY_LEAF_SIGNATURE\)$/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: async () => { calls += 1; return { ok: false, status: 304 }; }, retryDelayMs: 0 }), /: HTTP 304$/);
  assert.equal(calls, 1);
  // A redirect is final: reported, never retried, never followed.
  calls = 0;
  await assert.rejects(() => loadModelRegistry({ url, fetchImpl: async () => { calls += 1; return { ok: false, status: 307 }; }, retryDelayMs: 0 }), /: HTTP 307, a redirect \(a redirect is never followed\)$/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: async () => { calls += 1; return { ok: false, status: 301 }; }, retryDelayMs: 0 }), /HTTP 301, a redirect/);
  assert.equal(calls, 1);
  const endless = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) });
  await assert.rejects(() => loadMeaningRegistry({ url, fetchImpl: endless, timeoutMs: 30, retryDelayMs: 0 }), /cannot read the MeaningGraph registry .*: no answer within 30 ms/);
  // The answer of a redirect is handed back, not followed.
  let init;
  await loadMeaningRegistry({ url, fetchImpl: async (requested, options_) => { init = options_; return { ok: true, status: 200, text: async () => body([]) }; } });
  assert.equal(init.redirect, 'manual');
});

test('the suite\'s own git calls ignore the caller\'s GIT_* variables and global configuration', async () => {
  // A decoy repository that GIT_DIR points at, and a decoy global configuration with a hook that would leave a mark.
  const decoy = fresh('decoy');
  execFileSync('git', ['init', '-q', '--bare', decoy], { stdio: 'pipe', env: testGitEnv() });
  const marker = join(scratch, `decoy-hook-ran-${count++}`);
  const hooks = fresh('decoy-hooks');
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  chmodSync(join(hooks, 'pre-commit'), 0o755);
  const globalConfig = join(fresh('decoy-config'), 'gitconfig');
  writeFileSync(globalConfig, `[core]\n\thooksPath = ${hooks}\n[user]\n\tname = decoy\n[commit]\n\tgpgsign = true\n[init]\n\tdefaultBranch = decoy\n`);
  const listing = () => execFileSync('find', [decoy, '-type', 'f'], { stdio: 'pipe' }).toString().split('\n').sort().join('\n');
  const before = listing();
  const saved = { ...process.env };
  try {
    process.env.GIT_DIR = decoy;
    process.env.GIT_WORK_TREE = scratch;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_INDEX_FILE = join(decoy, 'decoy-index');
    process.env.GIT_AUTHOR_NAME = 'decoy';
    // Positive control: with the caller's environment git is pointed at the decoy and runs its configuration.
    assert.equal(execFileSync('git', ['rev-parse', '--git-dir'], { stdio: 'pipe', cwd: scratch, env: { ...process.env } }).toString().trim(), decoy);
    // The helpers of this suite are not.
    const built = origin(new Map([['a.txt', 'x\n']]), { name: 'isolated' });
    assert.equal(existsSync(marker), false, 'the global configuration\'s hook did not run');
    assert.equal(gitIn(built.dir, 'rev-parse', '--git-dir'), '.git');
    assert.equal(gitIn(built.dir, 'log', '-1', '--format=%an'), 'test', 'the author is the one the helper sets, not the decoy');
    assert.equal(testGitEnv().GIT_DIR, undefined);
    assert.equal(testGitEnv().GIT_CONFIG_GLOBAL, devNull);
    assert.equal(testGitEnv().GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(Object.keys(testGitEnv()).some((name) => name.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].includes(name)), false);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
  assert.equal(listing(), before, 'nothing was written to the decoy repository');
});

test('every URL a manifest publishes is plain: no quote, apostrophe, ampersand or backtick reaches index.json, in any field', async () => {
  const hostile = [
    ['deployment.url', 'https://cloud.a"onmouseover="alert(1).com/ovdb/dbs/chinook', /deployment\.url host .* must be lower-case labels/],
    ['deployment.url', 'https://cloud.a`b.com/ovdb/dbs/chinook', /deployment\.url host .* must be lower-case labels/],
    ['deployment.url', "https://cloud.acme.com/ovdb/'onmouseover='alert(1)&x", /deployment\.url path may only use/],
    ['deployment.recordset_page', 'https://cloud.a"onmouseover="alert(1).com/c/{name}', /deployment\.recordset_page host .* must be lower-case labels/],
    ['deployment.recordset_page', "https://cloud.acme.com/c/'x'/{name}", /deployment\.recordset_page path may only use/],
    ['deployment.discovery', 'https://ovdb.acme.com/.well-known/o"x', /deployment\.discovery (path may only use|must not contain a percent|is not written canonically)/],
    ['deployment.discovery', 'https://ovdb.a"b.com/.well-known/openvaultdb', /deployment\.discovery host .* must be lower-case labels/],
    ['publisher.url', 'https://github.com/a"b', /publisher\.url (path may only use|must not contain a percent|is not written canonically)/],
    ['publisher.url', 'https://git`hub.com/acme', /publisher\.url host .* must be lower-case labels/],
    ['homepage', 'https://x"onmouseover="alert(1)"y=".example.com/', /homepage host .* must be lower-case labels/],
    ['homepage', "https://example.com/'onmouseover='alert(1)'y='", /homepage path may only use/],
    ['url', 'https://ovdb.a"onmouseover="alert(1).com/dbs/chinook', /url host .* must be lower-case labels/],
    ['url', "https://acme.com/ovdb/'x'", /url path may only use/],
    ['host label of 64 characters', `https://${'a'.repeat(64)}.openvaultdb.com/ovdb/x`, /host .* must be lower-case labels/],
  ];
  for (const [fieldName, value, pattern] of hostile) {
    if (fieldName === 'host label of 64 characters') { assert.match(publicHttpsProblem(value) ?? '', pattern); continue; }
    const set = (manifest) => { if (fieldName === 'publisher.url') manifest.publisher.url = value; else if (fieldName.startsWith('deployment.')) manifest.deployment[fieldName.slice('deployment.'.length)] = value; else manifest[fieldName] = value; };
    const w = world({ publisher: manifestEdit(set) });
    expectProblem(await problemsOf(w), pattern);
    await assert.rejects(() => buildIndex(options(w)), /cannot build index\.json/);
    // The same in a shared-model manifest.
    expectProblem(await sharedProblems(sharedWorld(hosterManifestEdit(set))), pattern);
  }
  // The record's own url (the same rule, in databases/$records).
  expectProblem(recordProblems(directoryOf([recordWith({ url: 'https://ovdb.a"onmouseover="alert(1).com/dbs/chinook' })])), /url host .* must be lower-case labels/);
  // What reaches the index is only plain text: no quote, apostrophe, ampersand or backtick in any URL of an accepted entry.
  const built = (await sharedIndex(sharedWorld({ chinook: chinookNamesModel, ...hosterManifestEdit((manifest) => { manifest.homepage = 'https://acme.com/a/b-c_d'; }) }))).databases;
  const urls = [];
  built.forEach((database) => { urls.push(database.url, database.deployment.url, database.homepage, ...database.recordsets.map((recordset) => recordset.url)); });
  for (const url of urls.filter(Boolean)) assert.match(url, /^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._~/-]*$/, url);
});

test('publicHttpsProblem accepts only plain characters: every character U+0000 to U+FFFF, in host and path position, plain and template', () => {
  const plainHost = /[a-z0-9.-]/;
  const plainPath = /[A-Za-z0-9._~/-]/;
  const shapes = [
    ['host', false, (c) => `https://a${c}b.openvaultdb.com/x`, plainHost],
    ['host, template', true, (c) => `https://a${c}b.openvaultdb.com/{name}`, plainHost],
    ['path', false, (c) => `https://e.openvaultdb.com/a${c}b`, plainPath],
    ['path, template after', true, (c) => `https://e.openvaultdb.com/a${c}b/{name}`, plainPath],
    ['path, template before', true, (c) => `https://e.openvaultdb.com/{name}a${c}b`, plainPath],
  ];
  for (const [label, template, build, allowed] of shapes) {
    const accepted = [];
    const refusedPlain = [];
    for (let code = 0; code <= 0xffff; code += 1) {
      const character = String.fromCharCode(code);
      const problem = publicHttpsProblem(build(character), { template });
      if (problem === null) accepted.push(character);
      else if (allowed.test(character)) refusedPlain.push(`U+${code.toString(16).padStart(4, '0')} ${problem}`);
    }
    assert.deepEqual(accepted.filter((character) => !allowed.test(character)), [], `${label}: a character outside the plain set was accepted`);
    assert.deepEqual(refusedPlain, [], `${label}: a plain character was refused`);
  }
  // The placeholder only where a template allows it, and only once.
  assert.notEqual(publicHttpsProblem('https://e.openvaultdb.com/{name}'), null);
  assert.notEqual(publicHttpsProblem('https://e.openvaultdb.com/a{b'), null);
  assert.equal(publicHttpsProblem('https://e.openvaultdb.com/{name}', { template: true }), null);
  assert.notEqual(publicHttpsProblem('https://e.openvaultdb.com/{name}/{name}', { template: true }), null);
  // Labels: 63 characters pass, 64 do not; a label may not start or end with a hyphen; two labels at least; 253 characters in all.
  assert.equal(publicHttpsProblem(`https://${'a'.repeat(63)}.openvaultdb.com/x`), null);
  assert.match(publicHttpsProblem(`https://${'a'.repeat(64)}.openvaultdb.com/x`), /must be lower-case labels/);
  for (const host of ['-a.openvaultdb.com', 'a-.openvaultdb.com', 'a.-b.openvaultdb.com', 'a.b-.openvaultdb.com']) assert.match(publicHttpsProblem(`https://${host}/x`), /must be lower-case labels/, host);
  const long = `${Array.from({ length: 4 }, () => 'a'.repeat(62)).join('.')}.openvaultdb.com`;
  assert.ok(long.length > 253);
  assert.match(publicHttpsProblem(`https://${long}/x`), /at most 253 characters in all/);
  assert.equal(publicHttpsProblem('https://a.openvaultdb.com/x'), null);
  assert.equal(publicHttpsProblem('https://a-b.c0.openvaultdb.com/A/b_c~d.e/f-g'), null);
  // No dot segment, no empty segment, no escape, no port.
  for (const url of ['https://e.openvaultdb.com/a/./b', 'https://e.openvaultdb.com/a/../b', 'https://e.openvaultdb.com/a//b', 'https://e.openvaultdb.com/a%2fb', 'https://e.openvaultdb.com:8443/a', 'https://e.openvaultdb.com:443/a']) assert.notEqual(publicHttpsProblem(url), null, url);
});

test('a graph id from the MeaningGraph registry is held to the id pattern before it is used or published', async () => {
  const bad = 'core"><x';
  const w = world({ registry: (graphs) => { graphs[1].id = bad; } });
  const problems = await problemsOf(w);
  expectProblem(problems, /the MeaningGraph registry's record for "core\\"><x" is not well formed \(its id must be lower-case letters and digits in words joined by single hyphens\), so it is not read/);
  await assert.rejects(() => buildIndex(options(w)), /cannot build index\.json/);
  // Never published, whichever way it is reached.
  for (const id of ['Core', 'core_x', 'core x', '-core', 'core-', 'core--x', '', 'co"re', "co're", 'a&b', 5, null]) {
    const attempt = world({ registry: (graphs) => { graphs[1].id = id; } });
    expectProblem(await problemsOf(attempt), /is not well formed \(its id must be/);
  }
  // The graph a record names: the same check, in both forms.
  expectProblem(await sharedProblems(sharedWorld({ chinook: { registry: (graphs) => { graphs[0].id = 'Chinook'; } } })), /the MeaningGraph registry's record for "Chinook" is not well formed \(its id must be/);
  expectProblem(await problemsOf(world({ registry: (graphs) => { graphs[0].id = 'chinook"x'; } })), /not registered in the MeaningGraph registry|is not well formed \(its id must be/);
  // A good id passes, and the index carries it as written.
  const [chinook] = (await index(world())).databases;
  assert.equal(chinook.meaning_graph.id, 'chinook');
  assert.equal(field(chinook, 'Customer', 'Country').meanings[0].values_of.graph, 'core');
});


// W1 grammar extends data only; preserve every prior single-ID shape.
test('data licence conjunction accepts exact known atoms and preserves legacy single IDs', async () => {
  const atoms = ['0BSD', 'AGPL-3.0-only', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'GPL-2.0-only', 'GPL-3.0-only', 'ISC', 'LGPL-3.0-only', 'MIT', 'MPL-2.0', 'ODC-By-1.0', 'ODbL-1.0', 'PDDL-1.0', 'Unlicense'];
  const valid = [...atoms, 'GPL-2.0+', 'LicenseRef-x', 'Shaped-Unknown', 'mit', 'CC-BY-SA-3.0', 'CC0-1.0 AND CC-BY-4.0', 'CC-BY-4.0 AND CC0-1.0', 'MIT AND Apache-2.0', 'MIT AND ISC AND 0BSD', 'AGPL-3.0-only AND BSD-2-Clause AND BSD-3-Clause AND GPL-2.0-only'];
  assert.equal(Buffer.byteLength(valid.at(-1)), 64);
  for (const value of valid) {
    const own = parseYaml(fixtureChinook.get('ovdb.yaml')); own.licences.data = value;
    assert.deepEqual(manifestProblems(own), [], value);
    const shared = hosterManifest({publisher:{commit:'a'.repeat(40)}}); shared.licences.data = value;
    assert.deepEqual(manifestProblems(shared), [], value);
  }
  const conjunction = 'CC-BY-4.0 AND CC0-1.0';
  const own = await index(world({ publisher: manifestEdit((m) => { m.licences.data = conjunction; }) }));
  const shared = await sharedIndex(sharedWorld(hosterManifestEdit((m) => { m.licences.data = conjunction; })));
  assert.equal(own.databases[0].licence, conjunction); assert.equal(shared.databases.find((d) => d.repository === hosterUrl).licence, conjunction);
});

test('data conjunction grammar refuses normalization/operators/unknown/duplicate/count/byte changes', () => {
  const over = 'AGPL-3.0-only AND GPL-2.0-only AND GPL-3.0-only AND LGPL-3.0-only'; assert.equal(Buffer.byteLength(over),65);
  const bad = [over, 'MIT AND ISC AND 0BSD AND CC0-1.0 AND MPL-2.0', 'MIT AND MIT', 'MIT AND Unknown', 'mit AND ISC', 'GPL-2.0+ AND MIT', 'LicenseRef-x AND MIT', 'MIT OR ISC', 'MIT WITH ISC', '(MIT AND ISC)', ' MIT AND ISC', 'MIT AND ISC ', 'MIT  AND ISC', 'MIT\tAND ISC', 'MIT\nAND ISC', 'MIT\u00a0AND ISC', 'MIT AND ', ' AND ISC', ['MIT','ISC'], {}, null, 42];
  for (const value of bad) {
    const own = parseYaml(fixtureChinook.get('ovdb.yaml')); own.licences.data = value;
    assert.ok(manifestProblems(own).some((p) => p.includes('licences.data')), JSON.stringify(value));
  }
  for (const field of ['model','meaning']) {
    const own = parseYaml(fixtureChinook.get('ovdb.yaml')); own.licences[field] = 'MIT AND ISC';
    assert.ok(manifestProblems(own).some((p) => p.includes(`licences.${field}`)));
    const shared = hosterManifest({publisher:{commit:'a'.repeat(40)}}); shared.licences[field] = 'MIT AND ISC';
    assert.ok(manifestProblems(shared).some((p) => p.includes(`licences.${field}`)));
  }
});

function representationWorld({ contractEdit, sourceData = '[{"grain":"1","id":"US"}]', withoutMeaning = false } = {}) {
  const hash = (v) => createHash('sha256').update(v).digest('hex');
  const sourceBytes = Buffer.from(sourceData);
  const sourceModel = JSON.stringify({ modelspec:'1.0-draft', module:{id:'test-input',name:'input'}, entities:{Rows:{key:['grain'],properties:{grain:{type:'string',required:true},id:{type:'string',required:false}}}} });
  const source = origin(new Map([['input.json',sourceBytes],['input.modelspec.json',sourceModel],['decision.md','opaque test provenance']]));
  let attachment;
  const w = world({ publisher: (files, {coreCommit}) => {
    const ref = (path) => ({path,sha256:hash(files.get(path))});
    const external = (path) => ({repository:'https://github.com/example/input',revision:source.commit,path,sha256:hash(path === 'input.json' ? sourceBytes : path === 'input.modelspec.json' ? sourceModel : 'opaque test provenance')});
    const model = JSON.parse(files.get('model/chinook.modelspec.json'));
    model.entities.TestNative = {key:['native_id'],properties:{native_id:{type:'string',required:true},serving_id:{type:'string'}}};
    files.set('model/chinook.modelspec.json',JSON.stringify(model));
    const binding = parseYaml(files.get('model/chinook.meaning.yaml'));
    binding.concepts.push({id:'test-native',kind:'entity',extends:`${coreAddress}/country?ref=${coreCommit}`,bindings:[{model:'modelspec:///chinook.TestNative',property:'native_id',role:'identifier'}]});
    files.set('model/chinook.meaning.yaml',stringifyYaml(binding));
    const modelRef=ref('model/chinook.modelspec.json'), bindingRef=ref('model/chinook.meaning.yaml');
    const dataset={path:'native.sqlite',sha256:'a'.repeat(64)};
    files.set('provenance.json',JSON.stringify({native_key:{module:'chinook',entity:'TestNative',property:'native_id',namespace:'TEST:ID',model:modelRef,binding:bindingRef,dataset,records:1,duplicates:0},snapshot:{outputs:{'native.sqlite':{sha256:dataset.sha256}},counts:{TestNative:1}}}));
    const provenance=ref('provenance.json');
    files.set('snapshot.json',JSON.stringify({generator:{repository:chinookUrl,revision:'b'.repeat(40)},artifacts:[modelRef,bindingRef,dataset,provenance]}));
    const contract={execution:'native-identifier',source:{schema:external('input.modelspec.json'),data:external('input.json'),module:'input',entity:'Rows',property:'id',datatype:'string',namespace:'TEST:ID'},target:{model:modelRef,snapshot:ref('snapshot.json'),module:'chinook',entity:'TestNative',property:'native_id',datatype:'string',namespace:'TEST:ID',binding:{document:bindingRef,concept:'test-native',role:'identifier',meaning:{document:{repository:coreUrl,revision:coreCommit,path:'geo.meaning.yaml',sha256:hash(fixtureCore.get('geo.meaning.yaml'))},concept:'country'}}},native:{dataset,provenance,serving_identity_column:'serving_id'},policy:{transform:'identity',equality:'utf8-byte-exact',cardinality:'zero-or-one',unmatched:'exception',collision:'ineligible'},decision:{document:external('decision.md'),scope:'synthetic-only'}};
    contractEdit?.(contract);
    files.set('representation.json',JSON.stringify({format:'ovdb-representation-contract/3',contracts:[contract]})); attachment=ref('representation.json');
    const manifest=parseYaml(files.get('ovdb.yaml')); manifest.recordsets.push('TestNative'); manifest.representation_contract=attachment;
    if (withoutMeaning) { delete manifest.meaning; delete manifest.licences.meaning; files.delete('model/chinook.meaning.yaml'); }
    files.set('ovdb.yaml',stringifyYaml(manifest));
  }, record: withoutMeaning ? (record) => { delete record.meaning_graph; } : undefined });
  w.dependencies = withoutMeaning ? new Map() : new Map([[`https://github.com/example/input@${source.commit}`,openDependency(source.dir,source.commit)],[`${coreUrl}@${w.core.commit}`,openDependency(w.core.dir,w.core.commit)]]);
  return {...w,attachment};
}

test('Directory emits only the completely checked attachment envelope at its provider pin', async () => {
  const w = representationWorld();
  const result = await index(w,{representationDependencies:w.dependencies});
  assert.deepEqual(result.databases[0].representation_contract,w.attachment);
  assert.equal(result.databases[0].commit,w.publisher.commit);
  assert.equal(JSON.stringify(result).includes('accepted'),false);
  expectProblem(await problemsOf(w), /explicit immutable dependency/);
  const changed = representationWorld({contractEdit:(c)=>{c.source.data.sha256='0'.repeat(64);}});
  expectProblem(await problemsOf(changed,{representationDependencies:changed.dependencies}),/source.data raw-byte size\/SHA-256 mismatch/);
});


// Model-only fixtures exercise the model path without allowing either registry loader to stand in for local data.
const modelOnlyOwn = (format) => world({
  publisher: (files) => {
    files.delete('model/chinook.meaning.yaml');
    manifestEdit((manifest) => {
      delete manifest.meaning;
      delete manifest.licences.meaning;
      if (format === 'draft-2') { manifest.format = 'ovdb-manifest/draft-2'; manifest.recordsets = chinookNames(); }
    })(files);
  },
  record: (record) => { delete record.meaning_graph; },
});
const modelOnlyShared = (format, changeManifest, changeRecord) => {
  const w=sharedWorld({
  chinook: { publisher: (files) => files.delete('model/chinook.meaning.yaml') },
  manifest: (manifest) => {
    delete manifest.meaning;
    if (format === 'draft-2') { manifest.format = 'ovdb-manifest/draft-2'; manifest.recordsets = chinookNames(); }
    changeManifest?.(manifest);
  },
  record: (record) => { delete record.meaning_graph; changeRecord?.(record); },
});
  rmSync(join(w.dir,'databases/$records/chinook.yaml'));
  return w;
};
const modelOnlyOptions = (w, {shared = false, ...extra} = {}) => options(w, {
  meaningRegistry: undefined,
  loadRegistry: async () => { throw new Error('unexpected MeaningGraph registry load for a model-only database'); },
  modelRegistry: shared ? w.modelRegistry : undefined,
  loadModelRegistry: async () => { throw new Error('unexpected ModelSpec registry network load for a local test'); },
  ...extra,
});

test('own and shared model-only databases pass both manifest drafts without semantic registry loads', async () => {
  let meaningLoads = 0;
  let modelLoads = 0;
  const guardOptions = (w, shared = false) => modelOnlyOptions(w, {
    shared,
    loadRegistry: async () => { meaningLoads += 1; throw new Error('unexpected MeaningGraph registry load'); },
    loadModelRegistry: async () => { modelLoads += 1; throw new Error('unexpected ModelSpec registry network load'); },
  });
  for (const format of ['draft-1', 'draft-2']) {
    for (const [kind, w, shared] of [
      ['own', modelOnlyOwn(format), false],
      ['shared', modelOnlyShared(format), true],
    ]) {
      const result = JSON.parse(await buildIndex(guardOptions(w, shared))).databases[0];
      assert.equal(result.model.name, 'chinook', `${kind}/${format}`);
      assert.ok(!Object.hasOwn(result, 'meaning_graph'), `${kind}/${format} has no graph projection`);
      assert.deepEqual(result.recordsets.map((recordset) => recordset.name).sort(), chinookNames());
      assert.equal(result.recordsets.find((recordset) => recordset.name === 'Customer').fields.find((field) => field.name === 'Country').type, 'string');
      for (const recordset of result.recordsets) {
        assert.deepEqual(recordset.meanings, [], `${kind}/${format}/${recordset.name}`);
        for (const field of recordset.fields) assert.deepEqual(field.meanings, [], `${kind}/${format}/${recordset.name}.${field.name}`);
      }
    }
  }
  assert.equal(meaningLoads, 0, 'no MeaningGraph registry request is made');
  assert.equal(modelLoads, 0, 'the shared ModelSpec registry is supplied from the local pinned test fixture');
});

test('model-only checks still reject an invalid shared model pin and incomplete recordset coverage', async () => {
  const pinned = modelOnlyShared('draft-1', (manifest) => { manifest.model.address = `${modelAddr}?ref=${'0'.repeat(40)}`; });
  await assert.rejects(buildIndex(modelOnlyOptions(pinned, {shared: true})), /model\.address pins commit 0{40}, which is not in the history of main/);
  // Make a new world so this edit is present at its pinned provider commit.
  const broken = world({publisher: (files) => {
    files.delete('model/chinook.meaning.yaml');
    const value = parseYaml(files.get('ovdb.yaml'));
    delete value.meaning; delete value.licences.meaning;
    value.format = 'ovdb-manifest/draft-2'; value.recordsets = chinookNames().filter((name) => name !== 'Genre');
    files.set('ovdb.yaml', stringifyYaml(value));
  }, record: (record) => { delete record.meaning_graph; }});
  await assert.rejects(buildIndex(modelOnlyOptions(broken)), /recordsets lacks .*Genre/);
});

test('a malformed supplied meaning is still refused, and a model-only representation contract still needs its semantic dependency', async () => {
  const malformed = world({publisher: (files) => {
    files.delete('model/chinook.meaning.yaml');
    manifestEdit((manifest) => { manifest.meaning.file = 'model/missing.meaning.yaml'; })(files);
  }});
  expectProblem(await problemsOf(malformed), /meaning\.file model\/missing\.meaning\.yaml does not exist at commit/);
  const contract = representationWorld({withoutMeaning: true});
  expectProblem(await problemsOf(contract, {representationDependencies: contract.dependencies}), /representation_contract/);
});

test('meaning_graph is optional on the Directory record but, when supplied, agrees with manifest meaning', async () => {
  const optional = world({record: (record) => { delete record.meaning_graph; }});
  const [database] = (await index(optional)).databases;
  assert.deepEqual(database.meaning_graph, {id: 'chinook', address: chinookAddress});
  const mismatch = world({record: (record) => { record.meaning_graph = 'core'; }});
  expectProblem(await problemsOf(mismatch), /meaning\.graph\.id is chinook, but the record's meaning_graph is core/);
  const legacy = world();
  const unchanged = (await index(legacy)).databases[0];
  assert.deepEqual(unchanged.meaning_graph, {id: 'chinook', address: chinookAddress});
  assert.deepEqual(field(unchanged, 'Customer', 'Country').meanings[0].values_of, {graph: 'core', concept: 'country', label: 'Country', address: `${coreAddress}/country?ref=${legacy.corePin}`, extends: []});
});


test('JSON-only own DataModels retain their validated source path in both manifest drafts',async()=>{
  for(const format of ['draft-1','draft-2']) {
    const w=world({publisher:files=>{
      files.delete('model/chinook.meaning.yaml');files.delete('model/chinook.modelspec.hcl');
      const manifest=parseYaml(files.get('ovdb.yaml'));delete manifest.meaning;delete manifest.licences.meaning;delete manifest.model.hcl;
      if(format==='draft-2'){manifest.format='ovdb-manifest/draft-2';manifest.recordsets=chinookNames();}
      files.set('ovdb.yaml',stringifyYaml(manifest));
    },record:r=>{delete r.meaning_graph;}});
    const result=JSON.parse(await buildIndex(modelOnlyOptions(w))).databases[0];
    assert.equal(result.model.path,'model/chinook.modelspec.json');
    assert.ok(!Object.hasOwn(result,'meaning_graph'));
  }
});

// These are source-language cases, separate from the immutable publisher binding
// and column path grammars. Every model-only case goes through buildIndex.
const sourceModel = (records = {}, components = {}, enums = {}) => ({ modelspec: '1.0-draft-2', module: { id: 'test/source', name: 'chinook', version: '1' }, records, components, enums });
const sourceWorld = (model, recordsets, { shared = false, partial = false, legacy = false } = {}) => {
  const publisher = (files) => {
    files.set('model/chinook.modelspec.json', JSON.stringify(model));
    files.delete('model/chinook.meaning.yaml');
    manifestEdit((manifest) => { delete manifest.meaning; delete manifest.licences.meaning; manifest.format = legacy ? 'ovdb-manifest/draft-1' : 'ovdb-manifest/draft-2'; manifest.recordsets = legacy ? recordsets.map((entry) => typeof entry === 'string' ? entry : entry.name) : recordsets;
      if (legacy) manifest.recordset_entities = Object.fromEntries(recordsets.filter((entry) => typeof entry !== 'string').map((entry) => [entry.name, entry.record_type]));
    })(files);
  };
  if (!shared) return world({ publisher, record: (record) => { delete record.meaning_graph; } });
  const w = sharedWorld({ chinook: { publisher }, manifest: (manifest) => {
    delete manifest.meaning; manifest.format = 'ovdb-manifest/draft-2'; manifest.recordsets = recordsets;
    if (partial) manifest.recordsets_partial = true;
  }, record: (record) => { delete record.meaning_graph; } });
  rmSync(join(w.dir, 'databases/$records/chinook.yaml'));
  return w;
};
const sourceIndex = async (model, recordsets, mode) => {
  const w = sourceWorld(model, recordsets, mode);
  return JSON.parse(await buildIndex(modelOnlyOptions(w, mode))).databases[0];
};

test('source-faithful parsing retains exact source, declarations, repeated uses and typed raw/local references', () => {
  const model = sourceModel({ 'Order-Line': { use: ['Common', 'chinook.Common', 'Common'], fields: { target: { record: 'chinook.Target' }, nested: { component: 'Node' }, 'a.b': { type: 'int' } } }, Target: {}, '\uFEFF': {} },
    { Common: { fields: { 'field-name': { type: 'string', enum: 'State' } } }, Node: { fields: { self: { component: 'chinook.Node' } } } }, { State: { values: ['open', 'closed'] } });
  const text = JSON.stringify(model, null, 2) + '\n';
  const parsed = parseModelSpec(text);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.source.text, text);
  assert.deepEqual(parsed.source.document, model);
  assert.deepEqual(parsed.source.declarations.records.get('Order-Line').use, ['Common', 'chinook.Common', 'Common']);
  const target = parsed.source.declarations.records.get('Order-Line').fields.get('target').references[0];
  assert.equal(target.reference, 'chinook.Target');
  assert.equal(target.localTarget, 'Target');
  assert.equal(parsed.entities.get('Order-Line').fieldSetComplete, true);
  assert.deepEqual(parsed.entities.get('Order-Line').properties.map((field) => field.name), ['target', 'nested', 'a.b', 'field-name']);
  assert.deepEqual(parseModelSpec(JSON.stringify(sourceModel({}, { Only: { fields: {} } }, { State: { values: [1, 'one'] } }))).problems, []);
  assert.deepEqual(parseModelSpec(JSON.stringify({ ...sourceModel(), module: { id: 'x', version: '1' } })).problems, []);
  for (const name of ['', '\u0085', 'bad.name']) assert.notDeepEqual(parseModelSpec(JSON.stringify(sourceModel({ [name]: {} }))).problems, [], name);
  assert.notDeepEqual(parseModelSpec(JSON.stringify(sourceModel({ A: { fields: { '\u0085': { type: 'int' } } } }))).problems, []);
  for (const reference of ['Missing', 'chinook.Missing', '.A', 'chinook.', 'a.b.c']) {
    const parsed = parseModelSpec(JSON.stringify(sourceModel({}, { Unused: { fields: { bad: { component: reference } } } })));
    assert.notDeepEqual(parsed.problems, [], reference);
  }
});

test('source-faithful model-only publication accepts punctuation, local uses, repeats, own overrides, nested and empty fields', async () => {
  const model = sourceModel({ 'Order-Line': { use: ['Left', 'chinook.Left', 'Right'], fields: { shared: { type: 'bool' }, nested: { component: 'Node' }, 'a.b': { type: 'int' } } }, Empty: {}, Target: {} }, {
    Left: { fields: { shared: { record: 'Target' }, inherited: { type: 'string' } } },
    Right: { fields: { shared: { type: 'int' } } }, Node: { fields: { self: { component: 'Node' } } },
  });
  const result = await sourceIndex(model, [{ name: 'orders', record_type: 'Order-Line', columns: { Shared: { field: 'shared' }, Inherited: { field: 'inherited' } } }, 'Empty', 'Target']);
  const fields = result.recordsets.find((record) => record.name === 'orders').fields;
  assert.deepEqual(fields, [
    { name: 'shared', type: 'bool', meanings: [] }, { name: 'nested', type: 'component Node', meanings: [] },
    { name: 'a.b', type: 'int', meanings: [] }, { name: 'inherited', type: 'string', meanings: [] },
  ]);
  assert.deepEqual(result.recordsets.find((record) => record.name === 'Empty').fields, []);
  assert.ok(!JSON.stringify(result).includes('fieldSetComplete'));
  // A source-valid literal dotted field retains its spelling. The established
  // column path grammar explicitly refuses a physical mapping to that spelling.
  await assert.rejects(sourceIndex(model, [{ name: 'orders', record_type: 'Order-Line', columns: { Dotted: { field: 'a.b' } } }, 'Empty', 'Target']), /holds "a.b"/);
  // Old-form structured mapping also preserves Go concept names.
  const old = await sourceIndex(model, [{ name: 'orders', record_type: 'Order-Line' }, 'Empty', 'Target'], { legacy: true });
  assert.equal(old.recordsets.find((record) => record.name === 'orders').modelRecordType, 'Order-Line');
});

test('source-faithful publication refuses unavailable or ambiguous effective field sets as capability failures', async () => {
  for (const model of [
    sourceModel({ A: { use: ['Foreign.Common'] } }),
    sourceModel({ A: { use: ['Left', 'Right'] } }, { Left: { fields: { shared: { type: 'int' } } }, Right: { fields: { shared: { type: 'string' } } } }),
  ]) {
    const parsed = parseModelSpec(JSON.stringify(model));
    assert.deepEqual(parsed.problems, []);
    assert.equal(parsed.entities.get('A').fieldSetComplete, false);
    assert.ok(parsed.diagnostics.length > 0);
    await assert.rejects(sourceIndex(model, ['A']), /cannot publish dataset field list for A: field set is incomplete or ambiguous/);
  }
});

test('source-faithful partial closure follows nested component edges, self aliases, cycles and effective overrides', async () => {
  const model = sourceModel({ A: { fields: { nested: { component: 'Node' } } }, Target: {}, Other: {} }, {
    Node: { fields: { self: { component: 'chinook.Node' }, target: { record: 'chinook.Target' } } },
  });
  await assert.rejects(sourceIndex(model, ['A'], { shared: true, partial: true }), /references ModelSpec entity Target, but a partial list must also include its mapped recordset/);
  const result = await sourceIndex(model, ['A', { name: 'targets', record_type: 'Target' }], { shared: true, partial: true });
  assert.equal(result.recordsets.find((record) => record.name === 'A').fields.length, 1);
  const override = sourceModel({ A: { use: ['Common'], fields: { target: { type: 'int' } } }, Target: {} }, { Common: { fields: { target: { record: 'Target' } } } });
  await sourceIndex(override, ['A'], { shared: true, partial: true });
  const foreign = sourceModel({ A: { fields: { target: { record: 'Foreign.Target' } } }, Other: {} });
  assert.equal((await sourceIndex(foreign, ['A', 'Other'])).recordsets.find((record) => record.name === 'A').fields[0].references, 'Foreign.Target');
  await assert.rejects(sourceIndex(foreign, ['A'], { shared: true, partial: true }), /cannot prove partial recordset reference closure.*Foreign.Target/);
  const nestedForeign = sourceModel({ A: { fields: { nested: { component: 'Node' } } }, Other: {} }, { Node: { fields: { nested: { component: 'Foreign.Node' } } } });
  await assert.rejects(sourceIndex(nestedForeign, ['A'], { shared: true, partial: true }), /cannot prove partial recordset reference closure.*Foreign.Node/);
});

test('source-faithful Go-approved fixture reaches the dataset caller with exact references and names', async () => {
  const text = readFileSync(join(root, 'scripts/fixtures/modelspec-source-reader.modelspec.json'), 'utf8');
  const model = JSON.parse(text);
  const parsed = parseModelSpec(text);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.source.text, text);
  const result = await sourceIndex(model, [{ name: 'orders', record_type: 'Order-Line' }, 'Empty', { name: 'targets', record_type: 'Target' }, { name: 'nonblank', record_type: '\uFEFF' }]);
  const fields = result.recordsets.find((record) => record.name === 'orders').fields;
  assert.equal(fields.find((field) => field.name === 'target').references, 'targets');
  assert.equal(parsed.entities.get('Order-Line').properties.find((field) => field.name === 'target').references, 'chinook.Target', 'raw source reference is separate from the mapped dataset target');
  assert.equal(fields.find((field) => field.name === 'field-name').type, 'string');
  assert.equal(fields.filter((field) => field.name === 'nested').length, 1);
  for (const reference of ['Missing', 'chinook.Missing', 'a.b.c']) for (const kind of ['record', 'component', 'enum']) {
    const field = kind === 'enum' ? { type: 'string', enum: reference } : { [kind]: reference };
    assert.notDeepEqual(parseModelSpec(JSON.stringify(sourceModel({}, { Unused: { fields: { invalid: field } } }))).problems, [], `${kind}/${reference}`);
  }
  const componentOnly = sourceModel({}, { Only: { fields: {} } });
  assert.deepEqual(parseModelSpec(JSON.stringify(componentOnly)).problems, []);
  await assert.rejects(sourceIndex(componentOnly, ['Only']), /cannot publish dataset field lists: the model has no records/);
  const unnamed = sourceModel({ A: {} }); delete unnamed.module.name;
  assert.deepEqual(parseModelSpec(JSON.stringify(unnamed)).problems, []);
  await assert.rejects(sourceIndex(unnamed, ['A']), /dataset projection requires module.name/);
});


test('source-faithful capability refusal never claims an unknown inherited binding field is absent', async () => {
  const w = world({ publisher: (files) => {
    modelEdit((model) => { model.entities.Customer.use = ['Foreign.Common']; })(files);
    meaningEdit((doc) => { doc.concepts.push({ id: 'remote-field', kind: 'attribute', labels: { en: 'remote' }, bindings: [{ model: 'modelspec:///chinook.Customer', property: 'Remote', role: 'value' }] }); })(files);
  } });
  const problems = await problemsOf(w);
  expectProblem(problems, /cannot publish dataset field list for Customer/);
  assert.ok(!problems.some((problem) => /names property "Remote", which Customer does not have/.test(problem)), problems.join('\n'));
});

test('source-faithful earlier components always use fields for top-level composition and nested values', async () => {
  const model = JSON.parse(readFileSync(join(root, 'scripts/fixtures/modelspec-source-reader-earlier.modelspec.json'), 'utf8'));
  const parsed = parseModelSpec(JSON.stringify(model));
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.earlierSpelling, true);
  assert.deepEqual([...parsed.source.declarations.components.get('Left').fields.keys()], ['shared', 'field-name']);
  assert.equal(parsed.source.declarations.components.get('Node').fields.get('target').references[0].reference, 'Target');
  const mappings = [{ name: 'orders', record_type: 'Order-Line' }, 'Empty', { name: 'targets', record_type: 'Target' }, { name: 'nonblank', record_type: '\uFEFF' }];
  const result = await sourceIndex(model, mappings);
  const fields = result.recordsets.find((record) => record.name === 'orders').fields;
  assert.equal(fields.find((field) => field.name === 'field-name').type, 'string');
  assert.equal(fields.find((field) => field.name === 'shared').type, 'bool', 'own override still precedes inherited ambiguity');
  assert.equal(fields.find((field) => field.name === 'target').references, 'targets');
  assert.equal(fields.filter((field) => field.name === 'nested').length, 1);
  const partial = { modelspec: '1.0-draft', module: model.module, components: { Node: model.components.Node }, entities: { A: { properties: { nested: { component: 'Node' } } }, Target: { properties: {} }, Other: { properties: {} } } };
  await assert.rejects(sourceIndex(partial, ['A'], { shared: true, partial: true }), /references ModelSpec entity Target/);
  await sourceIndex(partial, ['A', 'Target'], { shared: true, partial: true });
  const wrongWord = structuredClone(model); wrongWord.components.Node.fields.target = { record: 'Target' };
  assert.ok(parseModelSpec(JSON.stringify(wrongWord)).problems.some((problem) => problem.includes('"record" is a key of format')));
  const wrongFields = structuredClone(model); wrongFields.components.Left.properties = wrongFields.components.Left.fields; delete wrongFields.components.Left.fields;
  assert.ok(parseModelSpec(JSON.stringify(wrongFields)).problems.some((problem) => problem.includes('members are always spelled "fields"')));
});


test('source-faithful dataset projection refuses unavailable record scopes that collide with native names', async () => {
  for (const inherited of [false, true]) {
    const field = { customer: { record: 'Foreign.Customer' } };
    const model = sourceModel({ Order: inherited ? { use: ['Common'] } : { fields: field }, Customer: {} }, inherited ? { Common: { fields: field } } : {});
    const parsed = parseModelSpec(JSON.stringify(model));
    assert.deepEqual(parsed.problems, []);
    assert.equal(parsed.entities.get('Order').effectiveFields.get('customer').references[0].localTarget, undefined);
    await assert.rejects(sourceIndex(model, [{ name: 'orders', record_type: 'Order' }, { name: 'Foreign.Customer', record_type: 'Customer' }]), /cannot publish dataset reference for orders.customer: qualified reference Foreign.Customer has unavailable scope and collides with a native recordset name/);
    const result = await sourceIndex(model, [{ name: 'orders', record_type: 'Order' }, { name: 'customers', record_type: 'Customer' }]);
    assert.equal(result.recordsets.find((record) => record.name === 'orders').fields[0].references, 'Foreign.Customer', 'unavailable references remain literal when their scope cannot be mistaken for a native edge');
  }
});

test('source-faithful genuine local record references retain dotted native recordset targets', async () => {
  const model = sourceModel({ Order: { fields: { bare: { record: 'Customer' }, qualified: { record: 'chinook.Customer' } } }, Customer: {} });
  const result = await sourceIndex(model, [{ name: 'orders', record_type: 'Order' }, { name: 'Foreign.Customer', record_type: 'Customer' }]);
  assert.deepEqual(result.recordsets.find((record) => record.name === 'orders').fields, [
    { name: 'bare', type: 'reference', references: 'Foreign.Customer', meanings: [] },
    { name: 'qualified', type: 'reference', references: 'Foreign.Customer', meanings: [] },
  ]);
});

test('source-faithful component values use type labels without fabricating native recordset edges', async () => {
  const model = sourceModel({ Order: { use: ['Shared'], fields: { local: { component: 'A' }, qualified: { component: 'chinook.A' }, foreign: { component: 'Foreign.A' } } }, Other: {} }, {
    A: { fields: { self: { component: 'A' } } }, Shared: { fields: { inherited: { component: 'A' } } },
  });
  const parsed = parseModelSpec(JSON.stringify(model));
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.entities.get('Order').effectiveFields.get('local').references[0].reference, 'A');
  const result = await sourceIndex(model, [{ name: 'orders', record_type: 'Order' }, { name: 'A', record_type: 'Other' }]);
  const fields = result.recordsets.find((record) => record.name === 'orders').fields;
  assert.deepEqual(fields, [
    { name: 'local', type: 'component A', meanings: [] },
    { name: 'qualified', type: 'component chinook.A', meanings: [] },
    { name: 'foreign', type: 'component Foreign.A', meanings: [] },
    { name: 'inherited', type: 'component A', meanings: [] },
  ]);
  assert.ok(fields.every((field) => !Object.hasOwn(field, 'references')));
});

test('source-faithful producer accepts literal logical field paths without changing authored segments', async () => {
  const names = ['a/b', 'field-name', '\uFEFF', 'колонка', '9field', ' field '];
  const fields = Object.fromEntries(names.map((name) => [name, { type: 'string' }]));
  const columns = Object.fromEntries(names.map((name, position) => [`physical_${position}`, { field: name }]));
  for (const inherited of [false, true]) {
    const model = sourceModel({ A: inherited ? { use: ['Common'] } : { fields } }, inherited ? { Common: { fields } } : {});
    const result = await sourceIndex(model, [{ name: 'records', record_type: 'A', columns }]);
    assert.deepEqual(result.recordsets[0].fields.map((field) => field.name), names);
    assert.deepEqual(result.recordsets[0].fields.map((field) => field.type), names.map(() => 'string'));
    await assert.rejects(sourceIndex(model, [{ name: 'records', record_type: 'A', columns: { physical: { field: 'unknown/literal' } } }]), /has no field "unknown\/literal"/);
    for (const path of ['.field-name', 'field-name.', 'field-name..tail', '\u0085']) {
      await assert.rejects(sourceIndex(model, [{ name: 'records', record_type: 'A', columns: { physical: { field: path } } }]), /each name must be nonblank under Unicode White_Space/);
    }
  }
});

test('source-faithful logical field paths retain dot delimiters without escapes or nested traversal', async () => {
  const model = sourceModel({ A: { fields: { 'a.b': { type: 'string' }, 'a/b': { component: 'Nested' } } } }, { Nested: { fields: { 'field-name': { type: 'string' } } } });
  await assert.rejects(sourceIndex(model, [{ name: 'records', record_type: 'A', columns: { physical: { field: 'a.b' } } }]), /has no field "a"/);
  await assert.rejects(sourceIndex(model, [{ name: 'records', record_type: 'A', columns: { physical: { field: 'a%2Eb' } } }]), /has no field "a%2Eb"/);
  await assert.rejects(sourceIndex(model, [{ name: 'records', record_type: 'A', columns: { physical: { field: 'a\\.b' } } }]), /has no field "a\\\\"/);
  await assert.rejects(sourceIndex(model, [{ name: 'records', record_type: 'A', columns: { physical: { field: 'a/b.field-name' } } }]), /"field-name" cannot be read in a\/b/);
});
