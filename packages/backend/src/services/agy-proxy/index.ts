import { ConfigService } from '../configuration/config-service';
import { UsageStorageService } from '../observability/usage-storage';
import { AgyProxyService } from './proxy-service';
import { createInferenceRecorder } from './recorder';
import {
  AGY_PROXY_DEFAULT_SETTINGS,
  AGY_SETTING_KEYS,
  type AgyPricingRule,
  type AgyProxyServiceApi,
  type AgyProxySettings,
  type AgySettingsStore,
} from './types';

/** Settings store backed by the system settings table via ConfigService. */
export const configSettingsStore: AgySettingsStore = {
  get: <T>(key: string, defaultValue: T) =>
    ConfigService.getInstance().getSetting<T>(key, defaultValue),
  set: (key, value) => ConfigService.getInstance().setSetting(key, value),
};

let service: AgyProxyService | undefined;

/**
 * Process-wide proxy service. The first call builds it with the given usage
 * storage; later calls return the same instance and ignore the argument.
 */
export function getAgyProxyService(usageStorage: UsageStorageService): AgyProxyServiceApi {
  service ??= new AgyProxyService(
    configSettingsStore,
    createInferenceRecorder(usageStorage, () => readAgyPricingRules())
  );
  return service;
}

/** Reads the persisted pricing rules; the recorder calls this per request. */
export function readAgyPricingRules(
  store: AgySettingsStore = configSettingsStore
): Promise<AgyPricingRule[]> {
  return store.get<AgyPricingRule[]>(AGY_SETTING_KEYS.pricing, AGY_PROXY_DEFAULT_SETTINGS.pricing);
}

/** Reads the persisted proxy settings, falling back to defaults for unset keys. */
export async function readAgyProxySettings(
  store: AgySettingsStore = configSettingsStore
): Promise<AgyProxySettings> {
  const [enabled, host, port, passthroughEnabled, passthroughAllowedClients, pricing] =
    await Promise.all([
      store.get<boolean>(AGY_SETTING_KEYS.enabled, AGY_PROXY_DEFAULT_SETTINGS.enabled),
      store.get<string>(AGY_SETTING_KEYS.host, AGY_PROXY_DEFAULT_SETTINGS.host),
      store.get<number>(AGY_SETTING_KEYS.port, AGY_PROXY_DEFAULT_SETTINGS.port),
      store.get<boolean>(
        AGY_SETTING_KEYS.passthroughEnabled,
        AGY_PROXY_DEFAULT_SETTINGS.passthroughEnabled
      ),
      store.get<string[]>(AGY_SETTING_KEYS.passthroughAllowedClients, []),
      readAgyPricingRules(store),
    ]);
  return { enabled, host, port, passthroughEnabled, passthroughAllowedClients, pricing };
}

/** Persists the proxy settings keys (never the CA material). */
export async function writeAgyProxySettings(
  settings: AgyProxySettings,
  store: AgySettingsStore = configSettingsStore
): Promise<void> {
  await store.set(AGY_SETTING_KEYS.enabled, settings.enabled);
  await store.set(AGY_SETTING_KEYS.host, settings.host);
  await store.set(AGY_SETTING_KEYS.port, settings.port);
  await store.set(AGY_SETTING_KEYS.passthroughEnabled, settings.passthroughEnabled);
  await store.set(AGY_SETTING_KEYS.passthroughAllowedClients, settings.passthroughAllowedClients);
  await store.set(AGY_SETTING_KEYS.pricing, settings.pricing);
}

/** Stops the proxy on process shutdown. No-op if it was never started. */
export async function shutdownAgyProxy(): Promise<void> {
  if (service?.isRunning()) await service.stop();
}
