'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

const {diskName, resolvePath, readInputs, run} = require('../index.js');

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
