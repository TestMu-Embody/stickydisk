// Embody Sticky Disk: asks the runner's agent for the repository's disk named by key, mounted on path. The disk is
// saved after the job by Embody, only when the job passed and commit allows it, so there is no post step. Without a
// disk (another runner, or the agent answers anything but mounted) the folder is a plain one and the job goes on.
// On a Mac the step reports its job to Embody instead, which plugs the repository's one disk into the VM at
// /Volumes/sticky; each key is a folder there, and path a link to it.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const AGENT_SOCKET = '/run/ci-agent/disks.sock';
const ANSWER_TIMEOUT_MS = 60_000; // the agent answers within 50 s
const NAME_PATTERN = /^[A-Za-z0-9._/-]{1,64}$/; // the agent's rule for a disk name
const HASHED_NAME_PREFIX = 'k-';
const HASHED_NAME_CHARS = 62;
const COMMITS = ['true', 'on-change', 'false', 'if-missing'];
const MAC_VOLUME = '/Volumes/sticky';
const MAC_DISK_WAIT_MS = 180_000; // a new disk is formatted before it is plugged in: about a minute
const MAC_POLL_MS = 1_000;
const HIDDEN_SUFFIX = '.before-sticky-disk';

// diskName is the key as the agent takes it: as it is when it fits the agent's rule, else hashed.
function diskName(key) {
  if (NAME_PATTERN.test(key)) {
    return key;
  }
  return HASHED_NAME_PREFIX + crypto.createHash('sha256').update(key).digest('hex').slice(0, HASHED_NAME_CHARS);
}

// resolvePath makes the folder absolute and clean, as the agent requires: ~ is home, a relative path is under the workspace.
function resolvePath(folder, home, workspace) {
  if (folder === '~' || folder.startsWith('~/')) {
    return path.resolve(home, folder.slice(2));
  }
  return path.resolve(workspace, folder);
}

function readInputs(env) {
  const input = name => (env[`INPUT_${name.toUpperCase()}`] || '').trim();
  const key = input('key'), folder = input('path'), commit = input('commit') || 'true', size = input('size-gb') || '0';
  if (!key) {
    throw new Error('key is required');
  }
  if (!folder) {
    throw new Error('path is required');
  }
  if (!COMMITS.includes(commit)) {
    throw new Error(`commit must be one of ${COMMITS.join(', ')}, not "${commit}"`);
  }
  if (!/^\d+$/.test(size)) {
    throw new Error(`size-gb must be a whole number, not "${size}"`);
  }
  return {key, name: diskName(key), path: resolvePath(folder, env.HOME || os.homedir(), env.GITHUB_WORKSPACE || process.cwd()),
    commit, sizeGB: Number(size)};
}

// askAgent sends the disk request to the agent's socket and returns its JSON answer.
function askAgent(socketPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request({socketPath, path: '/v1/disks', method: 'POST', timeout: timeoutMs,
      headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload)}}, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`the agent answered HTTP ${response.statusCode}: ${text.trim()}`));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`the agent answered no JSON: ${text.trim()}`));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error(`no answer within ${timeoutMs / 1000} s`)));
    request.on('error', reject);
    request.end(payload);
  });
}

// command writes a workflow command, escaped as the runner expects.
function command(kind, message) {
  return `::${kind}::${String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;
}

// allowedPath is the agent's rule for a path, on a Mac: not /, the home folder or a folder above it, not on the volume,
// and in the runner's folder only below _work (runnerWork), outside its _ folders but _tool.
function allowedPath(target, home, volume, runnerWork) {
  const within = (child, parent) => parent === '/' || child === parent || child.startsWith(parent + '/');
  const runner = runnerWork && path.dirname(runnerWork);
  if (within(home, target) || within(target, volume) || (runner && within(runner, target))) {
    return false;
  }
  if (!runner || !within(target, runner)) {
    return true;
  }
  const below = path.relative(runnerWork, target);
  return within(target, runnerWork) && target !== runnerWork && (!below.startsWith('_') || within(below, '_tool'));
}

// macDisk reports the job to Embody, which plugs the repository's disk into this Mac (an earlier step's report did it
// already: 409), waits for the volume, and links path to the key's folder on it. What was at path is kept beside it.
async function macDisk(env, disk, volume, waitMs) {
  const runnerWork = env.RUNNER_WORKSPACE ? path.dirname(path.resolve(env.RUNNER_WORKSPACE)) : '';
  if (!allowedPath(disk.path, path.resolve(env.HOME || os.homedir()), volume, runnerWork)) {
    return {result: 'refused', cache: 'none', why: `${disk.path} cannot hold a disk`};
  }
  const response = await fetch(env.EMBODY_REPORT_URL, {method: 'POST', signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    headers: {Authorization: `Bearer ${env.EMBODY_REPORT_TOKEN}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({repository: env.GITHUB_REPOSITORY, repository_id: Number(env.GITHUB_REPOSITORY_ID),
      run_id: Number(env.GITHUB_RUN_ID), run_attempt: Number(env.GITHUB_RUN_ATTEMPT), kind: 'sticky'})});
  if (response.status !== 202 && response.status !== 409) {
    throw new Error(`Embody answered HTTP ${response.status}: ${(await response.text()).trim()}`);
  }
  // The mount point is there, empty and not writable, a moment before the volume is mounted on it.
  const mounted = () => { try { fs.accessSync(volume, fs.constants.W_OK); return true; } catch { return false; } };
  for (const ends = Date.now() + waitMs; !mounted();) {
    if (Date.now() > ends) {
      return {result: 'late', cache: 'none', why: `${volume} did not come within ${waitMs / 1000} s`};
    }
    await new Promise(resolve => setTimeout(resolve, MAC_POLL_MS));
  }
  const folder = path.join(volume, encodeURIComponent(disk.name).replace(/\./g, '%2E')); // one entry, never . or ..
  const cache = fs.existsSync(folder) ? 'warm' : 'cold';
  fs.mkdirSync(folder, {recursive: true});
  const existing = fs.lstatSync(disk.path, {throwIfNoEntry: false});
  if (existing?.isSymbolicLink() && fs.readlinkSync(disk.path) === folder) {
    return {result: 'mounted', cache}; // the same key twice
  }
  if (existing?.isDirectory() && fs.readdirSync(disk.path).length === 0) {
    fs.rmdirSync(disk.path);
  } else if (existing) {
    fs.renameSync(disk.path, disk.path + HIDDEN_SUFFIX);
  }
  fs.mkdirSync(path.dirname(disk.path), {recursive: true});
  fs.symlinkSync(folder, disk.path);
  return {result: 'mounted', cache};
}

function plainFolder(folder, log) {
  try {
    fs.mkdirSync(folder, {recursive: true});
  } catch (err) {
    log(command('warning', `${folder} could not be made: ${err.message}`));
  }
}

async function run({env = process.env, socketPath = AGENT_SOCKET, timeoutMs = ANSWER_TIMEOUT_MS, log = console.log,
  platform = process.platform, macVolume = MAC_VOLUME, macWaitMs = MAC_DISK_WAIT_MS} = {}) {
  const disk = readInputs(env);
  let outputs = {result: 'none', cache: 'none', 'request-id': ''};
  if (platform === 'darwin' && env.EMBODY_REPORT_URL && env.EMBODY_REPORT_TOKEN) {
    let answer;
    try {
      answer = await macDisk(env, disk, macVolume, macWaitMs);
    } catch (err) {
      answer = {result: 'failed', cache: 'none', why: err.message};
    }
    outputs = {result: answer.result, cache: answer.cache, 'request-id': ''};
    if (answer.result === 'mounted') {
      log(`Disk "${disk.key}" is on ${disk.path} (${answer.cache}).`);
    } else {
      plainFolder(disk.path, log);
      log(command('warning', `No disk for "${disk.key}" (${answer.result}: ${answer.why}): ${disk.path} is a plain folder for this job.`));
    }
  } else if (!fs.existsSync(socketPath)) {
    plainFolder(disk.path, log);
    log(command('notice', `No Embody disk on this runner: ${disk.path} is a plain folder for this job.`));
  } else {
    try {
      const answer = await askAgent(socketPath, {name: disk.name, path: disk.path, size_gb: disk.sizeGB, kind: 'sticky',
        commit: disk.commit}, timeoutMs);
      outputs = {result: answer.result || 'failed', cache: answer.cache || 'none', 'request-id': answer.request_id || ''};
    } catch (err) {
      outputs.result = 'failed';
      log(command('warning', `Asking for disk "${disk.key}" failed: ${err.message}`));
    }
    if (outputs.result === 'mounted') {
      log(`Disk "${disk.key}" is on ${disk.path} (${outputs.cache}).`);
    } else {
      plainFolder(disk.path, log);
      log(command('warning', `No disk for "${disk.key}" (${outputs.result}): ${disk.path} is a plain folder for this job.`));
    }
  }
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`).join(''));
  }
  return outputs;
}

if (require.main === module) {
  run().catch(err => {
    console.log(command('error', err.message));
    process.exitCode = 1;
  });
}

module.exports = {diskName, resolvePath, readInputs, askAgent, allowedPath, run};
