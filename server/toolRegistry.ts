import { Behavior, Type, type FunctionDeclaration, type GoogleGenAI, type Schema } from '@google/genai';
import { z } from 'zod';
import {
  browserClick,
  browserNavigate,
  browserPress,
  browserReadPage,
  browserScreenshot,
  browserScroll,
  browserType,
  hasActiveBrowserSession,
} from './browserAgent';
import {
  deleteSandboxFile,
  listSandboxFiles,
  readSandboxFile,
  runSandboxCommand,
  runSandboxTests,
  stopActiveSandboxProcess,
  writeSandboxFile,
} from './codingAgent';
import {
  dispatchCommandToCompanion,
  isCompanionConnected,
} from './companionRelay';
import { resolveAppOrWebsite, searchYouTubeVideos } from './mediaAndApps';
import { openExternalUrl, performWebSearch } from './searchService';
import { getConfirmationRequirement } from './security';
import type { ToolContext, ToolRunResult } from './types';

export interface ToolDeclaration {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const AGENT_FUNCTION_DECLARATIONS: ToolDeclaration[] = [
  {
    type: 'function',
    name: 'web_search',
    description:
      'Search the live internet using Google Search grounding for current information, news, prices, sports, official government pages, or recent events. Returns verified answer text and real source URLs.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Specific search query to verify live.' },
      },
      required: ['query'],
    },
  },
  {
    type: 'function',
    name: 'open_url',
    description:
      'Fetch and extract readable text from a public HTTP/HTTPS web page (official sources, articles, documentation) to inspect evidence directly.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http/https URL to open and read.' },
      },
      required: ['url'],
    },
  },
  {
    type: 'function',
    name: 'browser_navigate',
    description:
      'Launch or control the real headless Chromium browser and navigate to a public website (e.g., https://www.youtube.com, https://www.google.com, official docs). Returns real title, URL, text preview, and screenshot.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public URL to navigate to.' },
      },
      required: ['url'],
    },
  },
  {
    type: 'function',
    name: 'browser_click',
    description:
      'Click an element in the live Chromium browser by CSS selector, button label, link text, or placeholder. Sensitive actions (checkout, send, delete, publish) pause for owner confirmation.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector or visible button/link text.' },
      },
      required: ['selector'],
    },
  },
  {
    type: 'function',
    name: 'browser_type',
    description:
      'Type text into an input field, search box, or textarea in the live Chromium browser. Set submit=true to press Enter after typing (e.g. searching YouTube or Google).',
    parameters: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description:
            'CSS selector, placeholder, or aria-label of the input field (e.g. input[name="search_query"] on YouTube, textarea[name="q"] on Google, or "Search").',
        },
        text: { type: 'string', description: 'Text to type.' },
        submit: { type: 'boolean', description: 'Whether to press Enter after typing.' },
      },
      required: ['selector', 'text'],
    },
  },
  {
    type: 'function',
    name: 'browser_scroll',
    description: 'Scroll the active Chromium browser page up, down, top, or bottom.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] },
        amount: { type: 'number', description: 'Pixels to scroll (100-3000).' },
      },
      required: ['direction'],
    },
  },
  {
    type: 'function',
    name: 'browser_press',
    description: 'Press a keyboard key (e.g. Enter, Escape, Tab, ArrowDown) in the active browser page.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name to press.' },
      },
      required: ['key'],
    },
  },
  {
    type: 'function',
    name: 'browser_read_page',
    description: 'Extract structured text, links, and input fields from the currently open browser page.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function',
    name: 'browser_screenshot',
    description: 'Capture a fresh screenshot of the active Chromium browser page to visually verify page state.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function',
    name: 'list_files',
    description: 'List all files inside the isolated coding sandbox project.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
    },
  },
  {
    type: 'function',
    name: 'create_file',
    description: 'Create a new file inside the isolated coding sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the project (e.g. index.js, src/app.py).' },
        content: { type: 'string', description: 'Complete file content.' },
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    type: 'function',
    name: 'read_file',
    description: 'Read a file inside the isolated coding sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the project.' },
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
      required: ['path'],
    },
  },
  {
    type: 'function',
    name: 'edit_file',
    description: 'Overwrite/edit an existing file inside the isolated coding sandbox workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the project.' },
        content: { type: 'string', description: 'Updated complete file content.' },
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    type: 'function',
    name: 'delete_file',
    description: 'Delete a file in the coding sandbox. Always requires explicit owner confirmation.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to delete.' },
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
      required: ['path'],
    },
  },
  {
    type: 'function',
    name: 'run_command',
    description:
      'Execute a single safe command (node, npm, npx, python3, bun) inside the isolated coding sandbox. No shell operators or access to server secrets.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Single command, e.g. "node index.js" or "python3 main.py".' },
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
      required: ['command'],
    },
  },
  {
    type: 'function',
    name: 'run_tests',
    description: 'Run automated unit tests in the coding sandbox project (npm test, node --test, or python3 unittest).',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional sandbox project ID.' },
      },
    },
  },
  {
    type: 'function',
    name: 'play_youtube_song',
    description:
      'Search real YouTube for a requested song, singer, or movie track, extract playable videoIds, and load the real embedded YouTube IFrame player (plus YouTube Android app intent and full watch URL). Use for commands like "Fa Fa song play பண்ணு", "Play [song name]", or "Play [singer] song". Never claim playback started until the player confirms Playing.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Song title, artist, or movie song query (e.g. "Fa Fa song").' },
      },
      required: ['query'],
    },
  },
  {
    type: 'function',
    name: 'search_youtube',
    description:
      'Search real YouTube for videos or songs and return playable video links and real player options without auto-starting playback.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'YouTube search query.' },
      },
      required: ['query'],
    },
  },
  {
    type: 'function',
    name: 'control_media',
    description:
      'Control the active embedded YouTube music/video player: pause, resume, stop, or skip to the next song in queue. Use for "Pause the song", "Resume", "Stop music", "Next song", "பாட்டை நிறுத்து".',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['pause', 'resume', 'stop', 'next'] },
      },
      required: ['action'],
    },
  },
  {
    type: 'function',
    name: 'open_app',
    description:
      'Open a real installed Android app (via Android intent/package manager) or official website in a real browser tab (e.g. YouTube, Chrome, Google, Music, Camera, Maps, Gmail, Spotify, WhatsApp, GitHub, Wikipedia). Supports optional searchQuery for "Chrome open பண்ணி Google search பண்ணு" or "Google-ல search பண்ணு".',
    parameters: {
      type: 'object',
      properties: {
        appName: {
          type: 'string',
          description: 'App or site name (e.g. "YouTube", "Chrome", "Google", "Music", "Camera", "Spotify", "Maps").',
        },
        url: { type: 'string', description: 'Optional explicit HTTPS URL to open.' },
        searchQuery: { type: 'string', description: 'Optional search query to open inside Google, YouTube, or the app.' },
      },
      required: ['appName'],
    },
  },
  {
    type: 'function',
    name: 'windows_system_control',
    description:
      'Execute a real autonomous Windows 10/11 computer-use action on the user’s paired Windows Desktop Companion via the secure authenticated WebSocket relay (falls back to honest disconnected notice if offline). Actions: discover_apps, list_open_windows, open_app (verifies window opened), close_app (confirmed on PC), switch_window, window_action (minimize/maximize/restore/focus), get_screen_state (active window, UI Automation accessibility tree, optional screenshot if permitted), ui_click_element (click real Windows button/menu/input via UI Automation name & controlType instead of blind coordinates), mouse_action, keyboard_action (allowlisted shortcuts), type_text (Unicode Tamil/English safe), open_and_type (open app, wait, focus editor, type & verify), write_in_app, browser_navigate, browser_click (Playwright DOM selector/text), browser_fill (Playwright fill input & optional Enter), browser_read_page (read real DOM title, URL, text & interactive elements), browser_maps (open Google Maps, search place, optional satellite toggle), browser_maps_directions (calculate real route distance & duration), browser_youtube_play (search YouTube; pass authorized=true only when owner explicitly asked to play), manage_files (confined strictly to Desktop/Documents/Downloads; delete ALWAYS requires explicit confirmation), system_action (volume_up/volume_down/volume_mute/open_settings_page/lock_screen; lock_screen requires confirmation), compose_email (never sends without explicit confirmation). Never execute arbitrary shell commands and never claim success unless verified.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'discover_apps',
            'list_open_windows',
            'open_app',
            'close_app',
            'switch_window',
            'window_action',
            'mouse_action',
            'keyboard_action',
            'type_text',
            'open_and_type',
            'ui_click_element',
            'browser_navigate',
            'browser_click',
            'browser_fill',
            'browser_read_page',
            'browser_maps',
            'browser_maps_directions',
            'browser_youtube_play',
            'get_screen_state',
            'write_in_app',
            'manage_files',
            'system_action',
            'get_system_status',
            'compose_email',
          ],
        },
        appName: { type: 'string', description: 'Windows app or window name (e.g. Notepad, Chrome, Word, Settings Bluetooth).' },
        text: { type: 'string', description: 'Exact text to type or fill (Tamil or English Unicode).' },
        prompt: { type: 'string', description: 'Writing prompt to generate & type in Tamil or English.' },
        language: { type: 'string', description: 'Optional explicit language (ta or en).' },
        url: { type: 'string', description: 'Public HTTPS URL for browser_navigate.' },
        query: { type: 'string', description: 'Search query for Google Maps (e.g. "Chennai Airport") or YouTube song.' },
        origin: { type: 'string', description: 'Origin place for browser_maps_directions.' },
        destination: { type: 'string', description: 'Destination place for browser_maps_directions.' },
        satellite: { type: 'boolean', description: 'For browser_maps: switch Google Maps to satellite view.' },
        authorized: { type: 'boolean', description: 'True when owner explicitly authorized playback (e.g. Play song on YouTube).' },
        elementName: { type: 'string', description: 'Visible name/label of Windows UI element for ui_click_element.' },
        controlType: { type: 'string', description: 'Optional UI Automation control type (Button, Edit, MenuItem, TabItem, ListItem, CheckBox, Hyperlink).' },
        selector: { type: 'string', description: 'CSS selector or visible text label for Playwright browser_click / browser_fill.' },
        includeUiTree: { type: 'boolean', description: 'For get_screen_state: include UI Automation accessibility element tree.' },
        includeScreenshot: { type: 'boolean', description: 'For get_screen_state: request screenshot only if Screen Capture permission is enabled.' },
        fileOperation: { type: 'string', enum: ['list', 'create_folder', 'read_text', 'write_text', 'move', 'copy', 'delete'] },
        filePath: { type: 'string', description: 'Relative or authorized path inside Desktop, Documents, or Downloads.' },
        destinationPath: { type: 'string', description: 'Destination path inside authorized directories for move/copy.' },
        content: { type: 'string', description: 'Text content for write_text or write_in_app.' },
        systemAction: { type: 'string', enum: ['volume_up', 'volume_down', 'volume_mute', 'lock_screen', 'open_settings_page', 'list_open_windows'] },
        settingsPage: { type: 'string', description: 'Allowlisted ms-settings page (e.g. bluetooth, wifi, display, sound, battery, privacy).' },
        windowAction: { type: 'string', enum: ['minimize', 'maximize', 'restore', 'focus'] },
        mouseAction: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'scroll'] },
        x: { type: 'number' },
        y: { type: 'number' },
        scrollAmount: { type: 'number' },
        hotkey: { type: 'string', description: 'Safe shortcut like ctrl+c, ctrl+v, ctrl+a, alt+tab, enter.' },
        recipient: { type: 'string', description: 'Email recipient address.' },
        subject: { type: 'string', description: 'Email subject.' },
        body: { type: 'string', description: 'Email body text.' },
        pressEnter: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    type: 'function',
    name: 'open_android_app',
    description:
      'Generate a verified Android launch intent / deep link for an installed Android app package (e.g. com.google.android.youtube) with web fallback. Reports honestly when running in a standard desktop web browser.',
    parameters: {
      type: 'object',
      properties: {
        packageName: { type: 'string', description: 'Android package name, e.g. com.google.android.youtube.' },
        actionUri: { type: 'string', description: 'Optional deep-link HTTPS URI.' },
      },
      required: ['packageName'],
    },
  },
  {
    type: 'function',
    name: 'get_screen_state',
    description: 'Inspect the current active browser state and report whether live desktop/screen capture is connected.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    type: 'function',
    name: 'stop_current_task',
    description: 'Immediately abort any running sandbox command or active autonomous task step.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
];

function toLiveSchema(raw: Record<string, unknown>): Schema {
  const typeStr = String(raw.type || 'object').toUpperCase();
  const typeMap: Record<string, Type> = {
    OBJECT: Type.OBJECT,
    STRING: Type.STRING,
    NUMBER: Type.NUMBER,
    INTEGER: Type.INTEGER,
    BOOLEAN: Type.BOOLEAN,
    ARRAY: Type.ARRAY,
  };
  const schema: Schema = { type: typeMap[typeStr] || Type.OBJECT };
  if (typeof raw.description === 'string') schema.description = raw.description;
  if (Array.isArray(raw.enum)) schema.enum = raw.enum.map(String);
  if (Array.isArray(raw.required)) schema.required = raw.required.map(String);
  if (raw.properties && typeof raw.properties === 'object') {
    const props: Record<string, Schema> = {};
    for (const [key, val] of Object.entries(raw.properties as Record<string, unknown>)) {
      if (val && typeof val === 'object') {
        props[key] = toLiveSchema(val as Record<string, unknown>);
      }
    }
    schema.properties = props;
  }
  return schema;
}

export function getLiveFunctionDeclarations(): FunctionDeclaration[] {
  return AGENT_FUNCTION_DECLARATIONS.map((decl) => ({
    name: decl.name,
    description: decl.description,
    behavior: Behavior.NON_BLOCKING,
    parameters: toLiveSchema(decl.parameters),
  }));
}

const strArg = z.string().min(1).max(4000);
const optionalProject = z.string().max(64).optional();

export async function executeRegisteredTool(
  ai: GoogleGenAI,
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolContext,
  options: { bypassConfirmation?: boolean } = {}
): Promise<ToolRunResult> {
  if (ctx.signal?.aborted) {
    return {
      ok: false,
      status: 'Failed',
      summary: 'Task stopped by owner.',
      data: { stopped: true },
      verified: false,
      error: 'Stopped by owner.',
    };
  }

  // Permission / confirmation gate for sensitive actions
  if (!options.bypassConfirmation) {
    const req = getConfirmationRequirement(toolName, rawArgs);
    if (req) {
      return {
        ok: false,
        status: 'Needs user confirmation',
        summary: req.reason,
        data: { confirmationRequired: true, reason: req.reason, riskLevel: req.riskLevel, toolName, args: rawArgs },
        verified: false,
      };
    }
  }

  try {
    switch (toolName) {
      case 'web_search': {
        const { query } = z.object({ query: strArg.max(400) }).parse(rawArgs);
        const result = await performWebSearch(ai, query, { language: ctx.language, signal: ctx.signal });
        if (!result.liveVerified && result.error) {
          return {
            ok: false,
            status: 'Failed',
            summary: result.error,
            data: result,
            verified: false,
            error: result.error,
          };
        }
        return {
          ok: true,
          status: result.liveVerified ? 'Completed and verified' : 'Failed',
          summary: result.liveVerified
            ? `Found ${result.sources.length} live verified source${result.sources.length === 1 ? '' : 's'} for "${query}".`
            : `No verified live sources returned for "${query}".`,
          data: result,
          verified: result.liveVerified,
          sources: result.sources,
        };
      }

      case 'open_url': {
        const { url } = z.object({ url: strArg.max(1000) }).parse(rawArgs);
        const result = await openExternalUrl(url);
        if (result.error) {
          return {
            ok: false,
            status: 'Failed',
            summary: result.error,
            data: result,
            verified: false,
            error: result.error,
          };
        }
        return {
          ok: result.statusCode >= 200 && result.statusCode < 400,
          status: result.statusCode >= 200 && result.statusCode < 400 ? 'Completed and verified' : 'Failed',
          summary: `Opened "${result.title || result.finalUrl}" (HTTP ${result.statusCode}, ${result.text.length} chars).`,
          data: result,
          verified: result.statusCode >= 200 && result.statusCode < 400,
          sources: [
            {
              title: result.title || result.finalUrl,
              url: result.finalUrl,
              snippet: result.text.slice(0, 200),
              sourceType: 'web',
              verified: result.statusCode >= 200 && result.statusCode < 400,
            },
          ],
        };
      }

      case 'browser_navigate': {
        const { url } = z.object({ url: strArg.max(1000) }).parse(rawArgs);
        const snap = await browserNavigate(ctx.ownerUid, url);
        const launch = resolveAppOrWebsite({ appName: snap.title || snap.url, url: snap.url });
        const status = snap.captchaDetected
          ? 'Needs user confirmation'
          : snap.loginWallDetected
            ? 'Waiting for permission'
            : 'Completed and verified';
        return {
          ok: true,
          status,
          summary: snap.captchaDetected
            ? `Navigated to ${snap.url}, but a CAPTCHA challenge was detected. Open the page directly in your browser to continue.`
            : snap.loginWallDetected
              ? `Navigated to ${snap.url}, which shows a sign-in wall. Owner authentication required.`
              : `Verified ${snap.title || snap.url} (${snap.url}) in Chromium. Direct browser link ready.`,
          data: { ...snap, screenshotDataUrl: undefined, openUrl: snap.url },
          verified: !snap.captchaDetected && !snap.loginWallDetected,
          browserSnapshot: snap,
          appLaunch: launch,
        };
      }

      case 'browser_click': {
        const { selector } = z.object({ selector: strArg.max(300) }).parse(rawArgs);
        const snap = await browserClick(ctx.ownerUid, selector);
        return {
          ok: true,
          status: snap.captchaDetected ? 'Needs user confirmation' : 'Completed and verified',
          summary: `Clicked "${selector}". Current page: ${snap.title || snap.url}.`,
          data: { ...snap, screenshotDataUrl: undefined },
          verified: !snap.captchaDetected,
          browserSnapshot: snap,
        };
      }

      case 'browser_type': {
        const { selector, text, submit } = z
          .object({ selector: strArg.max(300), text: z.string().max(2000), submit: z.boolean().optional() })
          .parse(rawArgs);
        const snap = await browserType(ctx.ownerUid, selector, text, Boolean(submit));
        return {
          ok: true,
          status: snap.captchaDetected ? 'Needs user confirmation' : 'Completed and verified',
          summary: `Typed into "${selector}"${submit ? ' and pressed Enter' : ''}. Current page: ${snap.title || snap.url}.`,
          data: { ...snap, screenshotDataUrl: undefined },
          verified: !snap.captchaDetected,
          browserSnapshot: snap,
        };
      }

      case 'browser_scroll': {
        const { direction, amount } = z
          .object({ direction: z.enum(['up', 'down', 'top', 'bottom']), amount: z.number().optional() })
          .parse(rawArgs);
        const snap = await browserScroll(ctx.ownerUid, direction, amount);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Scrolled ${direction} on ${snap.title || snap.url}.`,
          data: { ...snap, screenshotDataUrl: undefined },
          verified: true,
          browserSnapshot: snap,
        };
      }

      case 'browser_press': {
        const { key } = z.object({ key: strArg.max(40) }).parse(rawArgs);
        const snap = await browserPress(ctx.ownerUid, key);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Pressed "${key}" on ${snap.title || snap.url}.`,
          data: { ...snap, screenshotDataUrl: undefined },
          verified: true,
          browserSnapshot: snap,
        };
      }

      case 'browser_read_page': {
        const pageData = await browserReadPage(ctx.ownerUid);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Read page "${pageData.title || pageData.url}" (${pageData.links.length} links, ${pageData.inputs.length} inputs).`,
          data: pageData,
          verified: true,
        };
      }

      case 'browser_screenshot': {
        const snap = await browserScreenshot(ctx.ownerUid);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Captured screenshot of ${snap.title || snap.url}.`,
          data: { ...snap, screenshotDataUrl: undefined },
          verified: Boolean(snap.screenshotDataUrl),
          browserSnapshot: snap,
        };
      }

      case 'list_files': {
        const { projectId } = z.object({ projectId: optionalProject }).parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const files = listSandboxFiles(ctx.ownerUid, pid);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Listed ${files.length} item(s) in sandbox project "${pid}".`,
          data: { projectId: pid, files },
          verified: true,
        };
      }

      case 'create_file': {
        const { path: relPath, content, projectId } = z
          .object({ path: strArg.max(240), content: z.string().max(400_000), projectId: optionalProject })
          .parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const res = writeSandboxFile(ctx.ownerUid, pid, relPath, content);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `${res.created ? 'Created' : 'Updated'} "${res.path}" (${res.size} bytes) in "${pid}".`,
          data: { projectId: pid, ...res },
          verified: true,
          fileChanged: { projectId: pid, path: res.path, action: res.created ? 'create' : 'edit' },
        };
      }

      case 'edit_file': {
        const { path: relPath, content, projectId } = z
          .object({ path: strArg.max(240), content: z.string().max(400_000), projectId: optionalProject })
          .parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const res = writeSandboxFile(ctx.ownerUid, pid, relPath, content);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Edited "${res.path}" (${res.size} bytes) in "${pid}".`,
          data: { projectId: pid, ...res },
          verified: true,
          fileChanged: { projectId: pid, path: res.path, action: 'edit' },
        };
      }

      case 'read_file': {
        const { path: relPath, projectId } = z
          .object({ path: strArg.max(240), projectId: optionalProject })
          .parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const res = readSandboxFile(ctx.ownerUid, pid, relPath);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Read "${res.path}" (${res.size} bytes).`,
          data: { projectId: pid, ...res },
          verified: true,
        };
      }

      case 'delete_file': {
        const { path: relPath, projectId } = z
          .object({ path: strArg.max(240), projectId: optionalProject })
          .parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const res = deleteSandboxFile(ctx.ownerUid, pid, relPath);
        return {
          ok: res.deleted,
          status: res.deleted ? 'Completed and verified' : 'Failed',
          summary: res.deleted ? `Deleted "${res.path}" from "${pid}".` : `File "${relPath}" was not found.`,
          data: { projectId: pid, ...res },
          verified: res.deleted,
          fileChanged: res.deleted ? { projectId: pid, path: res.path, action: 'delete' } : undefined,
        };
      }

      case 'run_command': {
        const { command, projectId } = z
          .object({ command: strArg.max(500), projectId: optionalProject })
          .parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const res = await runSandboxCommand(ctx.ownerUid, pid, command, { signal: ctx.signal });
        return {
          ok: res.passed,
          status: res.passed ? 'Completed and verified' : 'Failed',
          summary: res.passed
            ? `Executed "${command}" (exit 0, ${res.durationMs} ms).`
            : `Command "${command}" failed (exit ${res.exitCode ?? 'null'}${res.timedOut ? ', timed out' : ''}).`,
          data: res,
          verified: true,
          terminalOutput: res,
          error: res.passed ? undefined : (res.stderr || res.stdout || `Exit code ${res.exitCode}`).slice(0, 400),
        };
      }

      case 'run_tests': {
        const { projectId } = z.object({ projectId: optionalProject }).parse(rawArgs);
        const pid = projectId || ctx.projectId;
        const res = await runSandboxTests(ctx.ownerUid, pid, ctx.signal);
        return {
          ok: res.passed,
          status: res.passed ? 'Completed and verified' : 'Failed',
          summary: res.passed
            ? `All sandbox tests passed via "${res.command}" (${res.durationMs} ms).`
            : `Tests failed via "${res.command}" (exit ${res.exitCode ?? 'null'}).`,
          data: res,
          verified: true,
          terminalOutput: res,
          error: res.passed ? undefined : (res.stderr || res.stdout).slice(0, 400),
        };
      }

      case 'play_youtube_song': {
        const { query } = z.object({ query: strArg.max(240) }).parse(rawArgs);
        const res = await searchYouTubeVideos(query, { limit: 6, signal: ctx.signal });
        if (res.tracks.length === 0) {
          return {
            ok: false,
            status: 'Failed',
            summary: res.error || `Could not find a playable YouTube video for "${query}".`,
            data: res,
            verified: false,
            error: res.error || 'No playable video found.',
          };
        }
        const top = res.tracks[0];
        const appLaunch = resolveAppOrWebsite({ appName: 'YouTube', url: top.url });
        return {
          ok: true,
          status: 'Loading media',
          summary: `Loaded "${top.title}" by ${top.channel}${top.duration ? ` (${top.duration})` : ''} into the real YouTube player. Playback status will update once the player confirms Playing or requests a tap.`,
          data: {
            query: res.query,
            selectedVideo: top,
            queueCount: res.tracks.length,
            playbackConfirmed: false,
            note: 'Playback is only confirmed after the YouTube IFrame Player emits PLAYING.',
          },
          verified: true,
          mediaAction: {
            action: 'play',
            query: res.query,
            tracks: res.tracks,
            activeIndex: 0,
            autoPlayRequested: true,
            retrievedAt: new Date().toISOString(),
          },
          appLaunch,
        };
      }

      case 'search_youtube': {
        const { query } = z.object({ query: strArg.max(240) }).parse(rawArgs);
        const res = await searchYouTubeVideos(query, { limit: 6, signal: ctx.signal });
        if (res.tracks.length === 0) {
          return {
            ok: false,
            status: 'Failed',
            summary: res.error || `No YouTube videos found for "${query}".`,
            data: res,
            verified: false,
            error: res.error || 'No YouTube results.',
          };
        }
        return {
          ok: true,
          status: 'Completed and verified',
          summary: `Found ${res.tracks.length} playable YouTube video(s) for "${query}".`,
          data: { query: res.query, tracks: res.tracks },
          verified: true,
          mediaAction: {
            action: 'search',
            query: res.query,
            tracks: res.tracks,
            activeIndex: 0,
            autoPlayRequested: false,
            retrievedAt: new Date().toISOString(),
          },
        };
      }

      case 'control_media': {
        const { action } = z.object({ action: z.enum(['pause', 'resume', 'stop', 'next']) }).parse(rawArgs);
        const statusMap = {
          pause: 'Paused',
          resume: 'Loading media',
          stop: 'Completed and verified',
          next: 'Loading media',
        } as const;
        const summaryMap = {
          pause: 'Sent pause command to the active YouTube player.',
          resume: 'Sent resume/play command to the active YouTube player.',
          stop: 'Sent stop command to the active YouTube player.',
          next: 'Sent next-song command to the active YouTube player queue.',
        } as const;
        return {
          ok: true,
          status: statusMap[action],
          summary: summaryMap[action],
          data: { action, note: 'Executed against the active embedded player if one is loaded.' },
          verified: true,
          mediaAction: {
            action,
            tracks: [],
            activeIndex: 0,
            retrievedAt: new Date().toISOString(),
          },
        };
      }

      case 'open_app': {
        const { appName, url, searchQuery } = z
          .object({
            appName: strArg.max(160),
            url: z.string().max(1000).optional(),
            searchQuery: z.string().max(400).optional(),
          })
          .parse(rawArgs);
        const launch = resolveAppOrWebsite({ appName, url, searchQuery });
        if (launch.nativeOnly && !launch.webUrl) {
          return {
            ok: true,
            status: 'Waiting for user interaction',
            summary: `${launch.appName} prepared as an Android native intent (${launch.androidIntentUri}). ${launch.note}`,
            data: launch,
            verified: false,
            appLaunch: launch,
          };
        }
        return {
          ok: true,
          status: 'Waiting for user interaction',
          summary: `Prepared real launch link for ${launch.appName}${launch.searchQuery ? ` ("${launch.searchQuery}")` : ''}. If the browser or OS blocks automatic launch, tap Open ${launch.appName}.`,
          data: launch,
          verified: true,
          appLaunch: launch,
        };
      }

      case 'windows_system_control': {
        const schema = z.object({
          action: z.enum([
            'discover_apps',
            'list_open_windows',
            'open_app',
            'close_app',
            'switch_window',
            'window_action',
            'mouse_action',
            'keyboard_action',
            'type_text',
            'open_and_type',
            'ui_click_element',
            'browser_navigate',
            'browser_click',
            'browser_fill',
            'browser_read_page',
            'browser_maps',
            'browser_maps_directions',
            'browser_youtube_play',
            'get_screen_state',
            'write_in_app',
            'manage_files',
            'system_action',
            'get_system_status',
            'compose_email',
          ]),
          appName: z.string().max(180).optional(),
          text: z.string().max(12000).optional(),
          prompt: z.string().max(4000).optional(),
          language: z.string().max(32).optional(),
          url: z.string().max(1000).optional(),
          query: z.string().max(500).optional(),
          origin: z.string().max(300).optional(),
          destination: z.string().max(300).optional(),
          satellite: z.boolean().optional(),
          authorized: z.boolean().optional(),
          elementName: z.string().max(240).optional(),
          controlType: z.string().max(80).optional(),
          selector: z.string().max(300).optional(),
          includeUiTree: z.boolean().optional(),
          includeScreenshot: z.boolean().optional(),
          fileOperation: z.enum(['list', 'create_folder', 'read_text', 'write_text', 'move', 'copy', 'delete']).optional(),
          filePath: z.string().max(500).optional(),
          destinationPath: z.string().max(500).optional(),
          content: z.string().max(20000).optional(),
          systemAction: z
            .enum(['volume_up', 'volume_down', 'volume_mute', 'lock_screen', 'open_settings_page', 'list_open_windows'])
            .optional(),
          settingsPage: z.string().max(80).optional(),
          windowAction: z.enum(['minimize', 'maximize', 'restore', 'focus']).optional(),
          mouseAction: z.enum(['move', 'click', 'double_click', 'right_click', 'scroll']).optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          scrollAmount: z.number().optional(),
          hotkey: z.string().max(64).optional(),
          recipient: z.string().max(240).optional(),
          subject: z.string().max(240).optional(),
          body: z.string().max(12000).optional(),
          pressEnter: z.boolean().optional(),
        });
        const parsed = schema.parse(rawArgs);
        const { action, ...params } = parsed;
        const description = `${action}${parsed.appName ? ` → ${parsed.appName}` : ''}${parsed.elementName ? ` "${parsed.elementName}"` : ''}${parsed.selector ? ` "${parsed.selector}"` : ''}${parsed.query ? ` "${parsed.query}"` : ''}${parsed.origin && parsed.destination ? ` ${parsed.origin} → ${parsed.destination}` : ''}${parsed.fileOperation ? ` (${parsed.fileOperation}${parsed.filePath ? `: ${parsed.filePath}` : ''})` : ''}${parsed.systemAction ? ` (${parsed.systemAction})` : ''}${parsed.hotkey ? ` (${parsed.hotkey})` : ''}${parsed.recipient ? ` → ${parsed.recipient}` : ''}`;

        // Require explicit owner approval before destructive / high-impact actions
        if (!options.bypassConfirmation) {
          if (action === 'manage_files' && parsed.fileOperation === 'delete') {
            return {
              ok: false,
              status: 'Needs user confirmation',
              summary: `Deleting "${parsed.filePath || 'file'}" on your Windows PC requires your explicit approval.`,
              data: { confirmationRequired: true, reason: `Confirm deleting "${parsed.filePath || 'file'}" on your Windows PC.`, riskLevel: 'high', toolName, args: rawArgs },
              verified: false,
            };
          }
          if (action === 'system_action' && parsed.systemAction === 'lock_screen') {
            return {
              ok: false,
              status: 'Needs user confirmation',
              summary: 'Locking your Windows PC screen requires your explicit confirmation.',
              data: { confirmationRequired: true, reason: 'Confirm locking your Windows PC screen now?', riskLevel: 'medium', toolName, args: rawArgs },
              verified: false,
            };
          }
        }

        const longActions = new Set([
          'browser_maps',
          'browser_maps_directions',
          'browser_youtube_play',
          'browser_click',
          'browser_fill',
          'browser_read_page',
          'open_and_type',
          'ui_click_element',
          'get_screen_state',
        ]);

        if (isCompanionConnected(ctx.ownerUid)) {
          const relayResp = await dispatchCommandToCompanion(ctx.ownerUid, action, params, {
            targetApp: parsed.appName,
            timeoutMs: longActions.has(action) ? 40_000 : 25_000,
          });
          const rawResult = (relayResp.result && typeof relayResp.result === 'object' ? relayResp.result : {}) as {
            pendingEmail?: {
              confirmationId: string;
              recipient: string;
              subject: string;
              bodyPreview: string;
              attachment?: string | null;
            };
            mailtoUrl?: string;
          };
          return {
            ok: relayResp.ok,
            status: relayResp.status,
            summary: relayResp.summary,
            data: {
              transport: 'relay',
              commandId: relayResp.commandId,
              deviceId: relayResp.deviceId,
              verificationStatus: relayResp.verificationStatus,
              result: relayResp.result,
              error: relayResp.error,
              durationMs: relayResp.durationMs,
            },
            verified: relayResp.verified,
            error: relayResp.error,
            windowsAction: {
              action,
              params,
              description,
              transport: 'relay',
              commandId: relayResp.commandId,
              executed: true,
              verified: relayResp.verified,
              verificationStatus: relayResp.verificationStatus,
              summary: relayResp.summary,
              error: relayResp.error,
              pendingEmail: rawResult.pendingEmail,
              mailtoUrl: rawResult.mailtoUrl,
              bridgeUrl: 'http://127.0.0.1:8765',
              createdAt: relayResp.executedAt,
            },
          };
        }

        return {
          ok: false,
          status: 'Waiting for permission',
          summary: `Windows Desktop Companion is disconnected, so desktop control for "${description}" could not be executed. Connect your Windows PC using the pairing code in the Windows PC status menu (or run the local companion bridge).`,
          data: {
            transport: 'relay',
            desktopCompanionConnected: false,
            action,
            params,
            bridgeUrl: 'http://127.0.0.1:8765',
          },
          verified: false,
          error: 'COMPANION_DISCONNECTED',
          windowsAction: {
            action,
            params,
            description,
            transport: 'relay',
            executed: false,
            verified: false,
            verificationStatus: 'disconnected',
            summary: 'Windows Desktop Companion is disconnected. Click the Windows PC badge at the top to pair and connect your computer.',
            bridgeUrl: 'http://127.0.0.1:8765',
            createdAt: new Date().toISOString(),
          },
        };
      }

      case 'open_android_app': {
        const { packageName, actionUri } = z
          .object({ packageName: strArg.max(160), actionUri: z.string().max(500).optional() })
          .parse(rawArgs);
        const launch = resolveAppOrWebsite({
          appName: packageName,
          packageName,
          url: actionUri,
        });
        return {
          ok: true,
          status: 'Waiting for user interaction',
          summary: `Prepared Android intent for "${launch.packageName || packageName}". Tap to launch in Android or open the web fallback.`,
          data: {
            ...launch,
            intentUri: launch.androidIntentUri,
            androidCompanionConnected: false,
          },
          verified: false,
          appLaunch: launch,
        };
      }

      case 'get_screen_state': {
        const browserActive = hasActiveBrowserSession(ctx.ownerUid);
        const snap = browserActive ? await browserScreenshot(ctx.ownerUid) : undefined;
        return {
          ok: true,
          status: 'Completed and verified',
          summary: browserActive
            ? `Active Playwright browser on "${snap?.title || snap?.url}". Native OS screen capture requires owner permission in Live Agent.`
            : 'No active headless browser page yet. Use browser_navigate to open a website, or switch to Live Agent to share your screen.',
          data: {
            browserActive,
            desktopCompanionConnected: isCompanionConnected(ctx.ownerUid),
            url: snap?.url || null,
            title: snap?.title || null,
          },
          verified: true,
          browserSnapshot: snap,
        };
      }

      case 'stop_current_task': {
        const killed = stopActiveSandboxProcess(ctx.ownerUid);
        return {
          ok: true,
          status: 'Completed and verified',
          summary: killed ? 'Stopped running sandbox process.' : 'No active background command was running.',
          data: { stoppedProcess: killed },
          verified: true,
        };
      }

      default:
        return {
          ok: false,
          status: 'Failed',
          summary: `Unknown tool "${toolName}".`,
          data: { error: `Unknown tool: ${toolName}` },
          verified: false,
          error: `Unknown tool: ${toolName}`,
        };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 'Failed',
      summary: `${toolName} failed: ${message.slice(0, 220)}`,
      data: { error: message },
      verified: false,
      error: message.slice(0, 400),
    };
  }
}
