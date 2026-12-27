import dns from 'dns/promises';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

export const SANDBOX_BASE_DIR = path.resolve(os.tmpdir(), 'nova-ai-sandbox');

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata'
  );
}

/**
 * Validates that a URL points strictly to a public HTTP(S) destination.
 * Blocks private/loopback/link-local/metadata IPs and non-web schemes.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  options: { httpsOnly?: boolean } = {}
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (options.httpsOnly) {
    if (parsed.protocol !== 'https:') {
      throw new Error('Only HTTPS external URLs are permitted.');
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Protocol "${parsed.protocol}" is blocked. Only http/https URLs are permitted.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || isBlockedHostname(hostname)) {
    throw new Error('Private or internal hostnames are blocked for security.');
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error('Private, loopback, or metadata IP addresses are blocked.');
    }
    return parsed;
  }

  const records = await dns.lookup(hostname, { all: true });
  if (!records.length) {
    throw new Error(`Host "${hostname}" could not be resolved.`);
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error(`Host "${hostname}" resolves to a restricted private IP address.`);
    }
  }
  return parsed;
}

export function sanitizeIdSegment(raw: string, fallback: string): string {
  const cleaned = (raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return cleaned || fallback;
}

export function getSandboxProjectRoot(ownerUid: string, projectId: string): string {
  const safeUid = sanitizeIdSegment(ownerUid, 'owner');
  const safeProject = sanitizeIdSegment(projectId, 'default');
  const root = path.resolve(SANDBOX_BASE_DIR, safeUid, safeProject);
  if (!root.startsWith(SANDBOX_BASE_DIR + path.sep)) {
    throw new Error('Invalid sandbox project identifier.');
  }
  return root;
}

/**
 * Strictly confines a relative path inside the owner's isolated sandbox project root.
 * Blocks traversal (`..`), absolute paths, null bytes, sensitive env files, and symlink escapes.
 */
export function resolveSandboxPath(projectRoot: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) {
    throw new Error('Absolute file paths are not permitted inside the sandbox.');
  }
  if (relativePath.split(/[\\/]+/).includes('..')) {
    throw new Error('Path traversal outside the sandbox is blocked.');
  }

  const normalizedRel = path.normalize(relativePath);
  if (normalizedRel.includes('..')) {
    throw new Error('Path traversal outside the sandbox is blocked.');
  }

  const resolvedRoot = path.resolve(projectRoot);
  const target = path.resolve(resolvedRoot, normalizedRel);

  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new Error('Resolved path escapes the sandbox boundary.');
  }

  const baseName = path.basename(target).toLowerCase();
  if (baseName === '.env' || baseName.startsWith('.env.') || baseName === '.git') {
    throw new Error(`Access to "${baseName}" is restricted inside the sandbox.`);
  }

  // Symlink escape guard when the path or its parent exists
  if (fs.existsSync(resolvedRoot)) {
    const realRoot = fs.realpathSync(resolvedRoot);
    let checkPath = target;
    while (checkPath !== resolvedRoot && !fs.existsSync(checkPath)) {
      const parent = path.dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
    if (fs.existsSync(checkPath)) {
      const realCheck = fs.realpathSync(checkPath);
      if (realCheck !== realRoot && !realCheck.startsWith(realRoot + path.sep)) {
        throw new Error('Symlink escape outside the sandbox is blocked.');
      }
    }
  }

  return target;
}

const ALLOWED_BINARIES = new Set(['node', 'npm', 'npx', 'python3', 'bun']);

/**
 * Splits a command string into argv tokens safely without invoking a shell.
 * Rejects shell operators (`|`, `;`, `&&`, `||`, redirection, subshells) to prevent injection.
 */
export function parseSafeCommand(command: string): { bin: string; args: string[] } {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error('Command cannot be empty.');
  }
  if (trimmed.length > 500) {
    throw new Error('Command exceeds maximum length.');
  }
  // Reject shell chaining, piping, substitution, and redirection
  if (/[;&|`$<>]/.test(trimmed) || trimmed.includes('\n') || trimmed.includes('\r')) {
    throw new Error('Shell operators (;, &&, ||, |, $, `, <, >) are not permitted. Run a single direct command.');
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new Error('Unclosed quote in command.');
  }
  if (current) tokens.push(current);

  if (!tokens.length) {
    throw new Error('Command cannot be empty.');
  }

  const bin = tokens[0];
  if (!ALLOWED_BINARIES.has(bin)) {
    throw new Error(`Command "${bin}" is not allowed in the sandbox. Allowed runtimes: ${Array.from(ALLOWED_BINARIES).join(', ')}.`);
  }

  const args = tokens.slice(1);
  // Prevent node/python flags that read arbitrary server env or escape via dangerous exec
  const joinedLower = args.join(' ').toLowerCase();
  if (joinedLower.includes('gemini_api_key') || joinedLower.includes('process.env')) {
    throw new Error('Inspecting server environment variables is blocked.');
  }
  if (bin === 'rm' || joinedLower.includes('--prefix /') || joinedLower.includes(' /etc') || joinedLower.includes(' /app')) {
    throw new Error('Accessing system or application directories is blocked.');
  }

  return { bin, args };
}

/**
 * Returns a confirmation requirement if the requested tool call is sensitive,
 * destructive, publishes/sends externally, installs packages, or touches accounts.
 */
export function getConfirmationRequirement(
  toolName: string,
  args: Record<string, unknown>
): { reason: string; riskLevel: 'medium' | 'high' } | null {
  if (toolName === 'delete_file') {
    const targetPath = String(args.path || '');
    return {
      reason: `Delete sandbox file "${targetPath}". This action removes the file permanently from the workspace.`,
      riskLevel: 'high',
    };
  }

  if (toolName === 'run_command') {
    const cmd = String(args.command || '').toLowerCase();
    if (cmd.includes('install') || cmd.includes('uninstall') || cmd.includes('add ') || cmd.includes('publish')) {
      return {
        reason: `Run package/publish command: "${args.command}". Confirm before installing external packages or publishing.`,
        riskLevel: 'medium',
      };
    }
    if (cmd.includes('unlink') || cmd.includes('rmdir') || cmd.includes('shutil.rmtree') || cmd.includes('rmsync')) {
      return {
        reason: `Command appears to delete files: "${args.command}". Please confirm before executing.`,
        riskLevel: 'high',
      };
    }
  }

  if (toolName === 'browser_click') {
    const label = String(args.selector || '').toLowerCase();
    const sensitiveClickTerms = ['buy now', 'purchase', 'checkout', 'pay ', 'place order', 'send email', 'send message', 'delete account', 'confirm payment', 'submit payment', 'publish'];
    if (sensitiveClickTerms.some((term) => label.includes(term))) {
      return {
        reason: `Click potentially sensitive action "${args.selector}" in the browser.`,
        riskLevel: 'high',
      };
    }
  }

  if (toolName === 'browser_type') {
    const selector = String(args.selector || '').toLowerCase();
    if (selector.includes('password') || selector.includes('card') || selector.includes('cvv') || selector.includes('ssn') || selector.includes('otp')) {
      return {
        reason: `Type into a potentially sensitive field ("${args.selector}"). Confirm before proceeding.`,
        riskLevel: 'high',
      };
    }
  }

  return null;
}

export function detectCaptchaBypassIntent(text: string): boolean {
  const lower = (text || '').toLowerCase();
  return [
    'bypass captcha',
    'solve captcha',
    'crack captcha',
    'bypass login',
    'bypass 2fa',
    'bypass authentication',
    'bypass paywall',
  ].some((phrase) => lower.includes(phrase));
}

export function classifySourceType(url: string): 'official' | 'news' | 'reference' | 'web' {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (
      host.endsWith('.gov') ||
      host.endsWith('.gov.in') ||
      host.endsWith('.nic.in') ||
      host.endsWith('.edu') ||
      host.endsWith('.org') && (host.includes('who.') || host.includes('un.') || host.includes('eci.'))
    ) {
      return 'official';
    }
    if (host.includes('wikipedia.org') || host.includes('britannica.com') || host.includes('mdn') || host.includes('docs.')) {
      return 'reference';
    }
    if (
      host.includes('reuters.com') ||
      host.includes('apnews.com') ||
      host.includes('bbc.') ||
      host.includes('thehindu.com') ||
      host.includes('indianexpress.com') ||
      host.includes('timesofindia.') ||
      host.includes('ndtv.com') ||
      host.includes('cnbc.com') ||
      host.includes('bloomberg.com')
    ) {
      return 'news';
    }
    return 'web';
  } catch {
    return 'web';
  }
}

export function stripHtmlToText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] || '')
    .replace(/\s+/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();

  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();

  return { title, text: cleaned };
}
