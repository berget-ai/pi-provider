import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const target = process.argv[2] ?? './index.ts';
const localPi = path.join(process.cwd(), 'node_modules', '.bin', 'pi');
const piBinary = process.env.PI_BIN ?? (existsSync(localPi) ? localPi : 'pi');
const agentDirectory =
  process.env.PI_CODING_AGENT_DIR ?? mkdtempSync(path.join(tmpdir(), 'pi-smoke-'));

const child = spawn(piBinary, ['--mode', 'rpc', '--no-session', '-ne', '-e', target], {
  env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
let done = false;

function finish(code, message = '') {
  if (done) return;
  done = true;
  clearTimeout(timer);
  if (message) console.error(message);
  if (stderr.trim()) process.stderr.write(stderr);
  if (code === 0) child.stdin.end();
  child.kill('SIGTERM');
  process.exitCode = code;
}

const timer = setTimeout(() => finish(1, 'timeout waiting for get_state'), 30_000);

child.stdout.setEncoding('utf8');

function handleLine(line) {
  if (!line.trim()) return;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (record.type === 'extension_error') {
    finish(1, `extension error: ${record.error}`);
  } else if (record.type === 'response' && record.id === 'smoke') {
    finish(record.success ? 0 : 1, record.success ? '' : `get_state failed: ${record.error}`);
  }
}

child.stdout.on('data', (chunk) => {
  stdout += chunk;
  let newlineIndex = stdout.indexOf('\n');
  while (newlineIndex !== -1) {
    const line = stdout.slice(0, newlineIndex).replace(/\r$/, '');
    stdout = stdout.slice(newlineIndex + 1);
    handleLine(line);
    newlineIndex = stdout.indexOf('\n');
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderr += chunk;
});
child.on('error', (error) => finish(1, `failed to start pi: ${error.message}`));
child.on('exit', (code, signal) =>
  finish(1, `pi exited before answering (code=${code}, signal=${signal})`),
);
child.stdin.write(`${JSON.stringify({ id: 'smoke', type: 'get_state' })}\n`);
