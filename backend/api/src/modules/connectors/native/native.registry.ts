import { AppError } from "../../../shared/errors.js";
import { githubProvider } from "./github.provider.js";
import { gmailProvider } from "./gmail.provider.js";
import { googleCalendarProvider } from "./google-calendar.provider.js";
import { googleDriveProvider } from "./google-drive.provider.js";
import {
  NATIVE_CONNECTOR_KEYS,
  type NativeConnectorKey,
  type NativeConnectorProvider,
} from "./native-provider.interface.js";
import { notionProvider } from "./notion.provider.js";
import { slackProvider } from "./slack.provider.js";

export const NATIVE_PROVIDERS: Readonly<
  Record<NativeConnectorKey, NativeConnectorProvider>
> = Object.freeze({
  github: githubProvider,
  gmail: gmailProvider,
  google_calendar: googleCalendarProvider,
  google_drive: googleDriveProvider,
  notion: notionProvider,
  slack: slackProvider,
});

const NATIVE_PROVIDER_MAP = new Map<string, NativeConnectorProvider>(
  NATIVE_CONNECTOR_KEYS.map((key) => [key, NATIVE_PROVIDERS[key]])
);

export function hasNativeProvider(key: string): key is NativeConnectorKey {
  return NATIVE_PROVIDER_MAP.has(key);
}

export function getNativeProvider(key: NativeConnectorKey): NativeConnectorProvider;
export function getNativeProvider(
  key: string
): NativeConnectorProvider | undefined;
export function getNativeProvider(
  key: string
): NativeConnectorProvider | undefined {
  return NATIVE_PROVIDER_MAP.get(key);
}

export function requireNativeProvider(key: string): NativeConnectorProvider {
  const provider = NATIVE_PROVIDER_MAP.get(key);
  if (!provider) {
    throw new AppError(
      404,
      "native_provider_not_found",
      `Native connector provider '${key}' is not registered.`
    );
  }
  return provider;
}

export function listNativeProviders(): NativeConnectorProvider[] {
  return NATIVE_CONNECTOR_KEYS.map((key) => NATIVE_PROVIDERS[key]);
}
