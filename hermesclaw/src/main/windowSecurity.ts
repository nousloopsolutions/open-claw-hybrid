import type { WebPreferences } from 'electron';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

export interface FrameLike {
  url: string;
}

export interface WebContentsLike {
  mainFrame: FrameLike | null | undefined;
  isDestroyed?: () => boolean;
}

export interface IpcEventLike {
  sender: WebContentsLike | null | undefined;
  senderFrame: FrameLike | null | undefined;
}

export interface NavigationEventLike {
  preventDefault: () => void;
  url?: string;
}

export const HARDENED_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
} as const satisfies Pick<WebPreferences, 'contextIsolation' | 'nodeIntegration' | 'sandbox'>;

export function buildWebPreferences(preloadPath: string): WebPreferences {
  return {
    preload: preloadPath,
    ...HARDENED_WEB_PREFERENCES,
  };
}

export function getAppEntryUrl(appEntryPath: string): string {
  return pathToFileURL(path.resolve(appEntryPath)).href;
}

function hasAuthorityUserinfo(rawUrl: string): boolean {
  const sanitized = rawUrl
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  const match = /^https?:[/\\]*(.*)$/i.exec(sanitized);
  if (!match) return false;
  const rest = match[1];
  const authorityEnd = rest.search(/[/?#\\]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes('@');
}

export function isAllowedNavigationUrl(
  targetUrl: string,
  appEntryUrl: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!targetUrl || !appEntryUrl) return false;

  let targetParsed: URL;
  let appParsed: URL;
  try {
    targetParsed = new URL(targetUrl);
    appParsed = new URL(appEntryUrl);
  } catch {
    return false;
  }

  if (appParsed.protocol === 'file:') {
    if (targetParsed.protocol !== 'file:') return false;
    if (targetParsed.hostname !== '' || appParsed.hostname !== '') return false;
    if (targetParsed.pathname.endsWith('/') && !appParsed.pathname.endsWith('/')) {
      return false;
    }
    try {
      const targetPath = path.resolve(fileURLToPath(targetParsed));
      const appPath = path.resolve(fileURLToPath(appParsed));
      if (platform === 'win32') {
        return targetPath.toLowerCase() === appPath.toLowerCase();
      }
      return targetPath === appPath;
    } catch {
      return false;
    }
  }

  if (appParsed.protocol === 'http:' || appParsed.protocol === 'https:') {
    if (targetParsed.protocol !== appParsed.protocol) return false;
    if (
      targetParsed.username !== '' ||
      targetParsed.password !== '' ||
      appParsed.username !== '' ||
      appParsed.password !== '' ||
      hasAuthorityUserinfo(targetUrl) ||
      hasAuthorityUserinfo(appEntryUrl)
    ) {
      return false;
    }
    if (appParsed.origin === 'null' || targetParsed.origin === 'null') return false;
    return targetParsed.origin === appParsed.origin;
  }

  return false;
}

export function handleWindowOpen(_details?: unknown): { action: 'deny' } {
  return { action: 'deny' };
}

export function createWillNavigateHandler(appEntryUrl: string) {
  return (event: NavigationEventLike, urlOrDetails?: string | { url?: string }): void => {
    const targetUrl =
      typeof urlOrDetails === 'string'
        ? urlOrDetails
        : urlOrDetails && typeof urlOrDetails.url === 'string'
          ? urlOrDetails.url
          : typeof event?.url === 'string'
            ? event.url
            : '';
    if (!isAllowedNavigationUrl(targetUrl, appEntryUrl)) {
      event.preventDefault();
    }
  };
}

export function isTrustedIpcSenderFrame(
  event: IpcEventLike | null | undefined,
  appEntryUrl?: string,
  getExpectedWebContents?: () => WebContentsLike | null | undefined
): boolean {
  if (!event || !event.sender || !event.senderFrame || !event.sender.mainFrame) {
    return false;
  }
  if (event.senderFrame !== event.sender.mainFrame) {
    return false;
  }
  if (getExpectedWebContents) {
    const expected = getExpectedWebContents();
    if (!expected || expected.isDestroyed?.() || event.sender !== expected) {
      return false;
    }
  }
  if (appEntryUrl !== undefined) {
    if (typeof event.senderFrame.url !== 'string') return false;
    if (!isAllowedNavigationUrl(event.senderFrame.url, appEntryUrl)) {
      return false;
    }
  }
  return true;
}

export function guardIpcHandle<TEvent extends IpcEventLike, TArgs extends unknown[], TResult>(
  handler: (event: TEvent, ...args: TArgs) => TResult | Promise<TResult>,
  appEntryUrl?: string,
  getExpectedWebContents?: () => WebContentsLike | null | undefined
): (event: TEvent, ...args: TArgs) => TResult | Promise<TResult> {
  return (event: TEvent, ...args: TArgs) => {
    if (!isTrustedIpcSenderFrame(event, appEntryUrl, getExpectedWebContents)) {
      throw new Error('Blocked IPC invocation from untrusted frame');
    }
    return handler(event, ...args);
  };
}

export function guardIpcOn<TEvent extends IpcEventLike, TArgs extends unknown[]>(
  handler: (event: TEvent, ...args: TArgs) => void,
  appEntryUrl?: string,
  getExpectedWebContents?: () => WebContentsLike | null | undefined
): (event: TEvent, ...args: TArgs) => void {
  return (event: TEvent, ...args: TArgs) => {
    if (!isTrustedIpcSenderFrame(event, appEntryUrl, getExpectedWebContents)) {
      return;
    }
    handler(event, ...args);
  };
}
