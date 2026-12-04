import { AppError } from "../../../shared/errors.js";
import type { ManagedConnectorProviderAdapter } from "./managed-provider.interface.js";

const MANAGED_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export interface RegisterManagedProviderOptions {
  replace?: boolean;
}

export class ManagedProviderRegistry {
  private readonly providers = new Map<string, ManagedConnectorProviderAdapter>();

  constructor(initialProviders: readonly ManagedConnectorProviderAdapter[] = []) {
    for (const provider of initialProviders) {
      this.register(provider);
    }
  }

  register(
    adapter: ManagedConnectorProviderAdapter,
    options: RegisterManagedProviderOptions = {}
  ): void {
    const key = adapter.key?.trim();
    if (!key || !MANAGED_KEY_RE.test(key)) {
      throw new AppError(
        400,
        "invalid_managed_provider_key",
        `Managed provider key '${adapter.key}' must match ^[a-z0-9][a-z0-9_-]{0,79}$.`
      );
    }
    if (this.providers.has(key) && !options.replace) {
      throw new AppError(
        409,
        "managed_provider_already_registered",
        `Managed provider '${key}' is already registered.`
      );
    }
    this.providers.set(key, adapter);
  }

  unregister(key: string): boolean {
    return this.providers.delete(key);
  }

  has(key: string): boolean {
    return this.providers.has(key);
  }

  get(key: string): ManagedConnectorProviderAdapter | undefined {
    return this.providers.get(key);
  }

  require(key: string): ManagedConnectorProviderAdapter {
    const adapter = this.providers.get(key);
    if (!adapter) {
      throw new AppError(
        404,
        "managed_provider_not_found",
        `Managed connector provider '${key}' is not registered.`
      );
    }
    return adapter;
  }

  requireConfigured(key: string): ManagedConnectorProviderAdapter {
    const adapter = this.require(key);
    if (!adapter.isConfigured()) {
      throw new AppError(
        503,
        "managed_provider_not_configured",
        `Managed connector provider '${key}' is registered but not configured.`
      );
    }
    return adapter;
  }

  list(): ManagedConnectorProviderAdapter[] {
    return Array.from(this.providers.values());
  }

  listConfigured(): ManagedConnectorProviderAdapter[] {
    return this.list().filter((adapter) => adapter.isConfigured());
  }

  clear(): void {
    this.providers.clear();
  }
}

export function createManagedProviderRegistry(
  initialProviders: readonly ManagedConnectorProviderAdapter[] = []
): ManagedProviderRegistry {
  return new ManagedProviderRegistry(initialProviders);
}

// Empty by default: third-party managed providers (e.g. Composio/Nango) are strictly optional.
export const managedProviderRegistry = new ManagedProviderRegistry();

export function registerManagedProvider(
  adapter: ManagedConnectorProviderAdapter,
  options?: RegisterManagedProviderOptions
): void {
  managedProviderRegistry.register(adapter, options);
}

export function getManagedProvider(
  key: string
): ManagedConnectorProviderAdapter | undefined {
  return managedProviderRegistry.get(key);
}

export function listManagedProviders(): ManagedConnectorProviderAdapter[] {
  return managedProviderRegistry.list();
}
