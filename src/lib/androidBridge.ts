import type { AgentAppLaunch } from './agentApi';

export interface NovaAndroidBridge {
  openApp?: (packageName: string, intentUri: string, fallbackUrl: string) => boolean;
  openUrl?: (url: string) => boolean;
  isAppInstalled?: (packageName: string) => boolean;
}

declare global {
  interface Window {
    NovaAndroidBridge?: NovaAndroidBridge;
  }
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

export function hasNativeAndroidBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.NovaAndroidBridge?.openApp === 'function';
}

export interface LaunchAttemptResult {
  mode: 'native_bridge' | 'android_intent_ready' | 'web_link_ready' | 'unsupported';
  opened: boolean;
  installed?: boolean;
  message: string;
}

/**
 * Attempts real native launch when running inside an Android companion WebView bridge.
 * On standard mobile/desktop web browsers, reports honestly and lets the user trigger
 * the real intent:// deep link or official HTTPS browser link with one tap.
 */
export function attemptAppLaunch(launch: AgentAppLaunch): LaunchAttemptResult {
  if (hasNativeAndroidBridge() && window.NovaAndroidBridge) {
    const pkg = launch.packageName || '';
    if (pkg && typeof window.NovaAndroidBridge.isAppInstalled === 'function') {
      const installed = Boolean(window.NovaAndroidBridge.isAppInstalled(pkg));
      if (!installed && !launch.webUrl) {
        return {
          mode: 'native_bridge',
          opened: false,
          installed: false,
          message: `${launch.appName} is not installed on this Android device.`,
        };
      }
      if (!installed && launch.webUrl && window.NovaAndroidBridge.openUrl) {
        const openedWeb = Boolean(window.NovaAndroidBridge.openUrl(launch.webUrl));
        return {
          mode: 'native_bridge',
          opened: openedWeb,
          installed: false,
          message: openedWeb
            ? `${launch.appName} app is not installed — opened web version instead.`
            : `${launch.appName} app is not installed.`,
        };
      }
    }

    const launched = Boolean(
      window.NovaAndroidBridge.openApp?.(
        pkg,
        launch.androidIntentUri || '',
        launch.browserFallbackUrl || launch.webUrl
      )
    );
    return {
      mode: 'native_bridge',
      opened: launched,
      installed: launched ? true : undefined,
      message: launched
        ? `Opened ${launch.appName}.`
        : `Could not launch ${launch.appName} via Android bridge.`,
    };
  }

  if (isAndroidDevice() && launch.androidIntentUri) {
    return {
      mode: 'android_intent_ready',
      opened: false,
      message: launch.nativeOnly && !launch.webUrl
        ? `Tap "Open ${launch.appName} App" below to launch on Android.`
        : `Tap "Open ${launch.appName} App" or "Open in Browser" below.`,
    };
  }

  if (launch.webUrl) {
    return {
      mode: 'web_link_ready',
      opened: false,
      message: `Ready to open ${launch.appName} in a real browser tab — tap the button below.`,
    };
  }

  return {
    mode: 'unsupported',
    opened: false,
    message: `${launch.appName} requires a native Android device to launch directly.`,
  };
}
