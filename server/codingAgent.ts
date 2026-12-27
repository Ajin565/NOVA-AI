import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  SANDBOX_BASE_DIR,
  getSandboxProjectRoot,
  parseSafeCommand,
  resolveSandboxPath,
  sanitizeIdSegment,
} from './security';
import type { SandboxCommandResult, SandboxFileEntry } from './types';

const activeProcesses = new Map<string, ChildProcess>();
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

function ensureProjectRoot(ownerUid: string, projectId: string): string {
  const root = getSandboxProjectRoot(ownerUid, projectId);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

export function listSandboxProjects(ownerUid: string): string[] {
  const safeUid = sanitizeIdSegment(ownerUid, 'owner');
  const ownerDir = path.resolve(SANDBOX_BASE_DIR, safeUid);
  if (!ownerDir.startsWith(SANDBOX_BASE_DIR + path.sep) || !fs.existsSync(ownerDir)) {
    return ['default'];
  }
  const entries = fs
    .readdirSync(ownerDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  return entries.length ? entries : ['default'];
}

export function createSandboxProject(
  ownerUid: string,
  projectId: string,
  template: 'empty' | 'node' | 'python' | 'html' = 'node'
): { projectId: string; files: SandboxFileEntry[] } {
  const safeProject = sanitizeIdSegment(projectId, 'project');
  const root = ensureProjectRoot(ownerUid, safeProject);

  if (template === 'node') {
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify(
        {
          name: safeProject,
          version: '1.0.0',
          type: 'module',
          scripts: {
            start: 'node index.js',
            test: 'node --test',
          },
        },
        null,
        2
      ),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(root, 'index.js'),
      `export function greet(name = 'NOVA') {\n  return \`Hello, \${name}!\`;\n}\n\nconsole.log(greet());\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(root, 'index.test.js'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from './index.js';\n\ntest('greet returns expected greeting', () => {\n  assert.equal(greet('Owner'), 'Hello, Owner!');\n});\n`,
      'utf-8'
    );
  } else if (template === 'python') {
    fs.writeFileSync(
      path.join(root, 'main.py'),
      `def add(a: float, b: float) -> float:\n    return a + b\n\n\nif __name__ == "__main__":\n    print("Result:", add(2, 3))\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(root, 'test_main.py'),
      `import unittest\nfrom main import add\n\n\nclass TestMain(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n\nif __name__ == "__main__":\n    unittest.main()\n`,
      'utf-8'
    );
  } else if (template === 'html') {
    fs.writeFileSync(
      path.join(root, 'index.html'),
      `<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8" />\n  <title>${safeProject}</title>\n</head>\n<body>\n  <h1>${safeProject}</h1>\n  <script src="app.js"></script>\n</body>\n</html>\n`,
      'utf-8'
    );
    fs.writeFileSync(path.join(root, 'app.js'), `console.log('${safeProject} loaded');\n`, 'utf-8');
  }

  return { projectId: safeProject, files: listSandboxFiles(ownerUid, safeProject) };
}

function walkFiles(baseRoot: string, currentDir: string, out: SandboxFileEntry[], depth = 0) {
  if (depth > 5 || out.length >= 250) return;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === '.git') continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(baseRoot, full).replace(/\\/g, '/');
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    out.push({
      path: rel,
      name: entry.name,
      isDirectory: entry.isDirectory(),
      size: stat.isDirectory() ? 0 : stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
    if (entry.isDirectory()) {
      walkFiles(baseRoot, full, out, depth + 1);
    }
  }
}

export function listSandboxFiles(ownerUid: string, projectId: string): SandboxFileEntry[] {
  const root = ensureProjectRoot(ownerUid, projectId);
  const files: SandboxFileEntry[] = [];
  walkFiles(root, root, files);
  files.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return files;
}

export function readSandboxFile(ownerUid: string, projectId: string, relPath: string): { path: string; content: string; size: number } {
  const root = ensureProjectRoot(ownerUid, projectId);
  const target = resolveSandboxPath(root, relPath);
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    throw new Error(`File "${relPath}" does not exist in project "${projectId}".`);
  }
  const size = fs.statSync(target).size;
  if (size > MAX_FILE_BYTES) {
    throw new Error(`File "${relPath}" exceeds readable limit (${MAX_FILE_BYTES} bytes).`);
  }
  const content = fs.readFileSync(target, 'utf-8');
  return { path: path.relative(root, target).replace(/\\/g, '/'), content, size };
}

export function writeSandboxFile(
  ownerUid: string,
  projectId: string,
  relPath: string,
  content: string
): { path: string; size: number; created: boolean } {
  if (Buffer.byteLength(content, 'utf-8') > MAX_FILE_BYTES) {
    throw new Error(`File content exceeds maximum size (${MAX_FILE_BYTES} bytes).`);
  }
  const root = ensureProjectRoot(ownerUid, projectId);
  const target = resolveSandboxPath(root, relPath);
  const created = !fs.existsSync(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf-8');
  return {
    path: path.relative(root, target).replace(/\\/g, '/'),
    size: Buffer.byteLength(content, 'utf-8'),
    created,
  };
}

export function deleteSandboxFile(ownerUid: string, projectId: string, relPath: string): { path: string; deleted: boolean } {
  const root = ensureProjectRoot(ownerUid, projectId);
  const target = resolveSandboxPath(root, relPath);
  if (target === root) {
    throw new Error('Cannot delete the project root directory.');
  }
  if (!fs.existsSync(target)) {
    return { path: relPath, deleted: false };
  }
  fs.rmSync(target, { recursive: true, force: true });
  return { path: path.relative(root, target).replace(/\\/g, '/'), deleted: true };
}

export function stopActiveSandboxProcess(ownerUid: string): boolean {
  const proc = activeProcesses.get(ownerUid);
  if (!proc) return false;
  activeProcesses.delete(ownerUid);
  try {
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (!proc.killed) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }, 1000).unref?.();
    return true;
  } catch {
    return false;
  }
}

function buildSafeSandboxEnv(projectRoot: string): NodeJS.ProcessEnv {
  // Explicitly strip GEMINI_API_KEY, Firebase creds, and all server secrets!
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: projectRoot,
    TMPDIR: projectRoot,
    NODE_ENV: 'development',
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    TERM: 'xterm-256color',
  };
}

export async function runSandboxCommand(
  ownerUid: string,
  projectId: string,
  command: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<SandboxCommandResult> {
  const root = ensureProjectRoot(ownerUid, projectId);
  const { bin, args } = parseSafeCommand(command);
  const timeoutMs = Math.min(30_000, Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  // Kill any prior lingering command from this owner
  stopActiveSandboxProcess(ownerUid);

  const startedAt = Date.now();
  return new Promise<SandboxCommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let killed = false;
    let finished = false;

    const child = spawn(bin, args, {
      cwd: root,
      shell: false,
      env: buildSafeSandboxEnv(root),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeProcesses.set(ownerUid, child);

    const finish = (exitCode: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (activeProcesses.get(ownerUid) === child) {
        activeProcesses.delete(ownerUid);
      }
      resolve({
        command,
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut,
        killed,
        truncated,
        passed: exitCode === 0 && !timedOut && !killed,
      });
    };

    const appendChunk = (target: 'out' | 'err', chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (target === 'out') {
        if (stdout.length + text.length > MAX_OUTPUT_BYTES) {
          stdout += text.slice(0, Math.max(0, MAX_OUTPUT_BYTES - stdout.length));
          truncated = true;
        } else {
          stdout += text;
        }
      } else {
        if (stderr.length + text.length > MAX_OUTPUT_BYTES) {
          stderr += text.slice(0, Math.max(0, MAX_OUTPUT_BYTES - stderr.length));
          truncated = true;
        } else {
          stderr += text;
        }
      }
    };

    child.stdout?.on('data', (c: Buffer) => appendChunk('out', c));
    child.stderr?.on('data', (c: Buffer) => appendChunk('err', c));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }, timeoutMs);

    const onAbort = () => {
      killed = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      stderr += `\nProcess error: ${err.message}`;
      finish(1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

export async function runSandboxTests(
  ownerUid: string,
  projectId: string,
  signal?: AbortSignal
): Promise<SandboxCommandResult> {
  const files = listSandboxFiles(ownerUid, projectId);
  const names = files.filter((f) => !f.isDirectory).map((f) => f.path);

  const hasPackageJson = names.includes('package.json');
  const hasJsTest = names.some((n) => /\.test\.(js|mjs|cjs|ts)$/i.test(n));
  const hasPyTest = names.some((n) => /^test_.*\.py$/i.test(path.basename(n)) || /_test\.py$/i.test(path.basename(n)));

  let cmd = '';
  if (hasPackageJson) {
    try {
      const pkgRaw = readSandboxFile(ownerUid, projectId, 'package.json').content;
      const pkg = JSON.parse(pkgRaw) as { scripts?: { test?: string } };
      if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
        cmd = 'npm test';
      }
    } catch {
      // Fallback below
    }
  }
  if (!cmd && hasJsTest) {
    cmd = 'node --test';
  }
  if (!cmd && hasPyTest) {
    cmd = 'python3 -m unittest discover -v';
  }
  if (!cmd) {
    return {
      command: 'auto-test',
      exitCode: 1,
      stdout: '',
      stderr: 'No automated test suite found. Add a *.test.js file, a test_*.py file, or a package.json "test" script.',
      durationMs: 0,
      timedOut: false,
      killed: false,
      truncated: false,
      passed: false,
    };
  }

  return runSandboxCommand(ownerUid, projectId, cmd, { signal, timeoutMs: 25_000 });
}
