'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

const {diskName, resolvePath, readInputs, allowedPath, run} = require('../index.js');

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stickydisk-'));

// fakeAgent answers each disk request with answer (an object, or a status code), and keeps the bodies it got.
async function fakeAgent(t, answer) {
  const dir = scratch(), socketPath = path.join(dir, 'disks.sock'), bodies = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => {
      bodies.push({method: request.method, url: request.url, body: JSON.parse(text)});
      if (typeof answer === 'number') {
        response.writeHead(answer).end('{"error":"boom"}');
        return;
      }
      if (answer === 'hang') {
        return;
      }
      response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(answer));
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {socketPath, bodies};
}

function jobEnv(inputs) {
  const dir = scratch(), env = {HOME: path.join(dir, 'home'), GITHUB_WORKSPACE: path.join(dir, 'work'), GITHUB_OUTPUT: path.join(dir, 'output')};
  for (const [name, value] of Object.entries(inputs)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }
  return env;
}

const outputsOf = env => fs.readFileSync(env.GITHUB_OUTPUT, 'utf8');

test('diskName keeps a key the agent takes and hashes any other', () => {
  assert.equal(diskName('acme/api-npm.cache_1'), 'acme/api-npm.cache_1');
  for (const key of ['x'.repeat(65), 'npm cache', 'deps-' + 'f'.repeat(64), 'ünïcode']) {
    const name = diskName(key);
    assert.match(name, /^k-[0-9a-f]{62}$/);
    assert.equal(diskName(key), name, 'the same key gets the same name');
  }
  assert.notEqual(diskName('a b'), diskName('a  b'));
});

test('resolvePath makes the folder absolute and clean', () => {
  const home = '/home/runner', work = '/home/runner/_work/r/r';
  const cases = [['~', home], ['~/.npm', '/home/runner/.npm'], ['~/.cache/go-build/', '/home/runner/.cache/go-build'],
    ['node_modules', `${work}/node_modules`], ['./.turbo', `${work}/.turbo`], ['../x', '/home/runner/_work/r/x'],
    ['/opt/cache//a/', '/opt/cache/a']];
  for (const [folder, want] of cases) {
    assert.equal(resolvePath(folder, home, work), want, folder);
  }
});

test('readInputs refuses what the agent would refuse', () => {
  assert.throws(() => readInputs(jobEnv({path: 'x'})), /key is required/);
  assert.throws(() => readInputs(jobEnv({key: 'k'})), /path is required/);
  assert.throws(() => readInputs(jobEnv({key: 'k', path: 'x', commit: 'yes'})), /commit must be one of/);
  assert.throws(() => readInputs(jobEnv({key: 'k', path: 'x', 'size-gb': '1.5'})), /size-gb must be a whole number/);
  const inputs = readInputs(jobEnv({key: 'k', path: 'x'}));
  assert.equal(inputs.commit, 'true');
  assert.equal(inputs.sizeGB, 0);
});

test('off Embody the folder is a plain one and the step goes on', async () => {
  const env = jobEnv({key: 'npm', path: '~/.npm'}), logs = [];
  const outputs = await run({env, socketPath: '/nonexistent/disks.sock', log: line => logs.push(line)});
  assert.deepEqual(outputs, {result: 'none', cache: 'none', 'request-id': ''});
  assert.ok(fs.statSync(path.join(env.HOME, '.npm')).isDirectory());
  assert.equal(outputsOf(env), 'result=none\ncache=none\nrequest-id=\n');
  assert.match(logs.join('\n'), /::notice::No Embody disk on this runner/);
});

test('the agent gets the disk request and a mounted answer sets the outputs', async t => {
  const agent = await fakeAgent(t, {request_id: 'R1', result: 'mounted', cache: 'warm'});
  const env = jobEnv({key: 'x'.repeat(70), path: 'node_modules', commit: 'on-change', 'size-gb': '20'});
  const outputs = await run({env, socketPath: agent.socketPath, log: () => {}});
  assert.deepEqual(outputs, {result: 'mounted', cache: 'warm', 'request-id': 'R1'});
  assert.equal(outputsOf(env), 'result=mounted\ncache=warm\nrequest-id=R1\n');
  assert.deepEqual(agent.bodies, [{method: 'POST', url: '/v1/disks', body: {name: diskName('x'.repeat(70)),
    path: path.join(env.GITHUB_WORKSPACE, 'node_modules'), size_gb: 20, kind: 'sticky', commit: 'on-change'}}]);
});

test('any other answer leaves a plain folder and a warning, never a failed step', async t => {
  for (const [answer, result] of [[{request_id: 'R2', result: 'refused', cache: 'none'}, 'refused'], [500, 'failed']]) {
    const agent = await fakeAgent(t, answer);
    const env = jobEnv({key: 'k', path: 'cache'}), logs = [];
    const outputs = await run({env, socketPath: agent.socketPath, log: line => logs.push(line)});
    assert.equal(outputs.result, result);
    assert.ok(fs.statSync(path.join(env.GITHUB_WORKSPACE, 'cache')).isDirectory());
    assert.match(logs.join('\n'), /::warning::No disk for "k"/);
  }
});

test('an agent that never answers counts as failed', async t => {
  const agent = await fakeAgent(t, 'hang');
  const env = jobEnv({key: 'k', path: 'cache'}), logs = [];
  const outputs = await run({env, socketPath: agent.socketPath, timeoutMs: 200, log: line => logs.push(line)});
  assert.equal(outputs.result, 'failed');
  assert.match(logs.join('\n'), /no answer within 0.2 s/);
});

// fakeEmbody answers a Mac step's job report with status, keeps what it got, and plugs the disk in: it makes the volume.
async function fakeEmbody(t, status, volume) {
  const reports = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => {
      reports.push({auth: request.headers.authorization, body: JSON.parse(text)});
      if (status === 202) {
        fs.mkdirSync(volume, {recursive: true});
      }
      response.writeHead(status).end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {url: `http://127.0.0.1:${server.address().port}/v1/github/runners/report`, reports};
}

function macEnv(inputs, url) {
  const env = jobEnv(inputs);
  Object.assign(env, {EMBODY_REPORT_URL: url, EMBODY_REPORT_TOKEN: 'runner.secret', GITHUB_REPOSITORY: 'acme/web',
    GITHUB_REPOSITORY_ID: '78', GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: '2', RUNNER_WORKSPACE: path.join(env.GITHUB_WORKSPACE, '..', 'r')});
  return env;
}

test('allowedPath keeps the home folder, the volume and the runner itself out of reach', () => {
  const home = '/Users/lease', volume = '/Volumes/sticky', work = '/Users/lease/actions-runner/_work';
  for (const [target, want] of [['/Users/lease/.npm', true], ['/opt/cache', true], [`${work}/web/web/node_modules`, true],
    [`${work}/_tool/node`, true], ['/', false], ['/Users', false], [home, false], ['/Volumes/sticky/x', false],
    ['/Users/lease/actions-runner', false], ['/Users/lease/actions-runner/bin', false], [work, false], [`${work}/_temp`, false]]) {
    assert.equal(allowedPath(target, home, volume, work), want, target);
  }
});

test('on a Mac the step reports its job, waits for the volume and links each key to a folder on it', async t => {
  const volume = path.join(scratch(), 'sticky'), embody = await fakeEmbody(t, 202, volume);
  const env = macEnv({key: 'acme/web-npm', path: '~/.npm'}, embody.url), logs = [];
  fs.mkdirSync(path.join(env.HOME, '.npm'), {recursive: true});
  fs.writeFileSync(path.join(env.HOME, '.npm', 'old'), 'kept');
  const options = {env, platform: 'darwin', macVolume: volume, macWaitMs: 5_000, log: line => logs.push(line)};
  assert.deepEqual(await run(options), {result: 'mounted', cache: 'cold', 'request-id': ''});
  const folder = path.join(volume, 'acme%2Fweb-npm');
  assert.equal(fs.readlinkSync(path.join(env.HOME, '.npm')), folder);
  assert.equal(fs.readFileSync(path.join(env.HOME, '.npm.before-sticky-disk', 'old'), 'utf8'), 'kept');
  assert.deepEqual(embody.reports, [{auth: 'Bearer runner.secret', body: {repository: 'acme/web', repository_id: 78, run_id: 5, run_attempt: 2, kind: 'sticky'}}]);
  assert.deepEqual(await run(options), {result: 'mounted', cache: 'warm', 'request-id': ''}, 'the same key twice');
});

test('on a Mac a disk that does not come, or a refused report, leaves a plain folder', async t => {
  const volume = path.join(scratch(), 'sticky');
  for (const [status, result] of [[409, 'late'], [401, 'failed']]) {
    const embody = await fakeEmbody(t, status, volume), env = macEnv({key: 'k', path: 'cache'}, embody.url), logs = [];
    const outputs = await run({env, platform: 'darwin', macVolume: volume, macWaitMs: 100, log: line => logs.push(line)});
    assert.equal(outputs.result, result);
    assert.ok(fs.statSync(path.join(env.GITHUB_WORKSPACE, 'cache')).isDirectory());
    assert.match(logs.join('\n'), /::warning::No disk for "k"/);
  }
});
