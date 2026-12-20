import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  TalktomeAccountMapping,
  TalktomeAccountMappingInput,
  TalktomeBridgeConfig,
  TalktomeGpioConfig,
  TalktomeGpioInputRule,
  TalktomeGpioOutputRule,
  TalktomeGpioTalkTo,
  TalktomeTarget,
} from '~/types';
import { TALKTOME_GPIO_COUNT, TALKTOME_MAX_TALK_GROUP, sameTalktomeTarget } from '~/types';

export type {
  TalktomeAccountMapping,
  TalktomeAccountMappingInput,
  TalktomeBridgeConfig,
  TalktomeGpioConfig,
  TalktomeGpioInputRule,
  TalktomeGpioOutputRule,
  TalktomeGpioTalkTo,
  TalktomePttMode,
  TalktomeTarget,
  TalktomeTargetType,
} from '~/types';

export const TALKTOME_ACCOUNT_DEFAULTS = Object.freeze({
  enabled: false,
  mixLocalCallers: true,
  bitrateBps: 64_000,
  prerollMs: 100,
  previousAudioSource: '',
  previousAudioPlayer: '',
});

const DEFAULT_CONFIG_PATH = '/config/talktome-bridge.json';
const MAX_DEVICE_VALUE_LENGTH = 512;
const MAX_CONTEXT_KEY_LENGTH = 48;
const MAX_LABEL_LENGTH = 80;
/** Longest module pre-roll: 25 frames of 20 ms. */
const MAX_PREROLL_MS = 500;
const PORT_ID = /^(user|feed)-[1-9][0-9]{0,9}$/;
const CONTEXT_KEY = /^[A-Za-z0-9_.-]+$/;

export class TalktomeConfigValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: string[]) {
    super(`Invalid talktome bridge config: ${issues.join('; ')}`);
    this.name = 'TalktomeConfigValidationError';
    this.issues = issues;
  }
}
/**
 * Canonicalizes the account keys used by baresip's state and accounts file.
 * Display-name wrappers are accepted, while URI headers and non-SIP schemes
 * are rejected because they do not identify a configured account.
 */
export function normalizeAccountUri(value: string): string {
  if (typeof value !== 'string') {
    throw new TypeError('Account URI must be a string');
  }

  let candidate = value.trim();
  const wrapped = candidate.match(/<\s*(sip:[^>]*)\s*>/i);
  if (wrapped) candidate = wrapped[1].trim();
  if (!candidate) throw new Error('Account URI is required');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = `sip:${candidate}`;
  if (!candidate.toLowerCase().startsWith('sip:')) {
    throw new Error('Account URI must use the sip scheme');
  }
  if (candidate.includes('?')) {
    throw new Error('Account URI headers are not supported');
  }

  const rest = candidate.slice(candidate.indexOf(':') + 1);
  const [address, ...rawParameters] = rest.split(';');
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) {
    throw new Error('Account URI must contain user and host parts');
  }

  const user = address.slice(0, at).trim();
  const host = address.slice(at + 1).trim();
  if (
    !user ||
    !host ||
    /[\s<>"\\]/.test(user) ||
    /[\s<>"\\/@]/.test(host) ||
    !validSipHost(host)
  ) {
    throw new Error('Account URI contains invalid characters');
  }

  const parameters = rawParameters
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf('=');
      if (separator < 0) return entry.toLowerCase();
      const key = entry.slice(0, separator).trim().toLowerCase();
      const parameterValue = entry.slice(separator + 1).trim();
      if (!key || !parameterValue || /[\s;]/.test(key + parameterValue)) {
        throw new Error('Account URI contains an invalid parameter');
      }
      return `${key}=${parameterValue.toLowerCase()}`;
    })
    .sort();

  return `sip:${user.toLowerCase()}@${host.toLowerCase()}${
    parameters.length ? `;${parameters.join(';')}` : ''
  }`;
}

export function emptyTalktomeBridgeConfig(): TalktomeBridgeConfig {
  return { version: 2, accounts: {} };
}

/**
 * Validates a stored config. A version 1 file (per-account talktome user,
 * target and PTT mode chosen in baresipui) is converted: the talktome-side
 * settings now live in talktome Admin, while the GPIO PTT input and the
 * tally outputs carry over as GPIO rules for the same talktome port.
 */
export function validateTalktomeBridgeConfig(value: unknown): TalktomeBridgeConfig {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new TalktomeConfigValidationError(['root must be an object']);
  }
  const legacy = value.version === undefined;
  if (!legacy && value.version !== 2) {
    throw new TalktomeConfigValidationError(['version must be 2']);
  }
  rejectUnknownKeys(value, legacy ? ['accounts'] : ['version', 'accounts'], 'root', issues);
  if (!isRecord(value.accounts)) {
    throw new TalktomeConfigValidationError([...issues, 'accounts must be an object']);
  }

  const accounts: Record<string, TalktomeAccountMapping> = {};
  const contextKeys = new Map<string, string>();
  // Saved keys win; generated defaults step around them and each other, so
  // sip:100@a and sip:100@b get "100" and "100-2".
  const usedKeys = new Set(
    Object.values(value.accounts)
      .map((mapping) => (isRecord(mapping) ? mapping.key : undefined))
      .filter((key): key is string => typeof key === 'string' && key !== ''),
  );
  for (const [rawUri, rawMapping] of Object.entries(value.accounts)) {
    let accountUri: string;
    try {
      accountUri = normalizeAccountUri(rawUri);
    } catch (error) {
      issues.push(`accounts.${rawUri}: ${errorMessage(error)}`);
      continue;
    }
    if (accounts[accountUri]) {
      issues.push(`accounts contains duplicate normalized URI ${accountUri}`);
      continue;
    }

    const location = `accounts.${rawUri}`;
    const mapping = legacy || isLegacyMapping(rawMapping)
      ? migrateLegacyMapping(rawMapping, accountUri, location, issues, usedKeys)
      : normalizeMapping(rawMapping, accountUri, location, issues, usedKeys);
    if (!mapping) continue;
    const keyOwner = contextKeys.get(mapping.key);
    if (keyOwner) {
      issues.push(`${location}.key duplicates context key ${mapping.key} used by ${keyOwner}`);
    } else {
      contextKeys.set(mapping.key, accountUri);
    }
    accounts[accountUri] = mapping;
  }

  if (issues.length) throw new TalktomeConfigValidationError(issues);
  return { version: 2, accounts };
}

/**
 * Persisted config manager with validated reads and serialized, same-directory
 * atomic replacement. Getters return copies so callers cannot mutate state
 * without validation and persistence.
 */
export class TalktomeBridgeConfigManager {
  private config: TalktomeBridgeConfig = emptyTalktomeBridgeConfig();
  private loaded = false;
  private operation: Promise<void> = Promise.resolve();

  constructor(
    readonly configPath: string =
      process.env.TALKTOME_BRIDGE_CONFIG_PATH?.trim() || DEFAULT_CONFIG_PATH,
  ) {
    if (!path.isAbsolute(configPath)) {
      throw new Error('Talktome bridge config path must be absolute');
    }
  }

  async load(): Promise<TalktomeBridgeConfig> {
    return this.serialized(async () => {
      if (this.loaded) return cloneConfig(this.config);
      try {
        const contents = await fs.readFile(this.configPath, 'utf8');
        const parsed = JSON.parse(contents) as unknown;
        this.config = validateTalktomeBridgeConfig(parsed);
        // Persist a converted version 1 file so it is migrated only once.
        if (isRecord(parsed) && parsed.version !== 2) await this.writeAtomic(this.config);
      } catch (error) {
        if (isNodeError(error, 'ENOENT')) {
          this.config = emptyTalktomeBridgeConfig();
          await this.writeAtomic(this.config);
        } else if (error instanceof SyntaxError) {
          throw new TalktomeConfigValidationError([
            `file is not valid JSON: ${error.message}`,
          ]);
        } else {
          throw error;
        }
      }
      this.loaded = true;
      return cloneConfig(this.config);
    });
  }

  /**
   * Reads an existing config without creating a default file. This is used by
   * the global-disable recovery path, where absence must remain a hard no-op.
   */
  async loadIfExists(): Promise<TalktomeBridgeConfig | undefined> {
    return this.serialized(async () => {
      if (this.loaded) return cloneConfig(this.config);
      let contents: string;
      try {
        contents = await fs.readFile(this.configPath, 'utf8');
      } catch (error) {
        if (isNodeError(error, 'ENOENT')) return undefined;
        throw error;
      }
      try {
        this.config = validateTalktomeBridgeConfig(
          JSON.parse(contents) as unknown,
        );
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new TalktomeConfigValidationError([
            `file is not valid JSON: ${error.message}`,
          ]);
        }
        throw error;
      }
      this.loaded = true;
      return cloneConfig(this.config);
    });
  }

  async reload(): Promise<TalktomeBridgeConfig> {
    return this.serialized(async () => {
      const contents = await fs.readFile(this.configPath, 'utf8');
      this.config = validateTalktomeBridgeConfig(JSON.parse(contents) as unknown);
      this.loaded = true;
      return cloneConfig(this.config);
    });
  }

  getConfig(): TalktomeBridgeConfig {
    return cloneConfig(this.config);
  }

  getAccount(accountUri: string): TalktomeAccountMapping | undefined {
    const mapping = this.config.accounts[normalizeAccountUri(accountUri)];
    return mapping ? cloneMapping(mapping) : undefined;
  }

  getEnabledAccounts(): Array<[string, TalktomeAccountMapping]> {
    return Object.entries(this.config.accounts)
      .filter(([, mapping]) => mapping.enabled)
      .map(([uri, mapping]) => [uri, cloneMapping(mapping)]);
  }

  async setAccount(
    accountUri: string,
    input: TalktomeAccountMappingInput,
  ): Promise<TalktomeAccountMapping> {
    return this.serialized(async () => {
      this.assertLoaded();
      const uri = normalizeAccountUri(accountUri);
      const mapping = validateInputMapping(input, uri);
      const next = cloneConfig(this.config);
      next.accounts[uri] = mapping;
      const validated = validateTalktomeBridgeConfig(next);
      await this.writeAtomic(validated);
      this.config = validated;
      return cloneMapping(validated.accounts[uri]);
    });
  }

  async setAccountEnabled(accountUri: string, enabled: boolean): Promise<void> {
    return this.serialized(async () => {
      this.assertLoaded();
      const uri = normalizeAccountUri(accountUri);
      const current = this.config.accounts[uri];
      if (!current) throw new Error(`No talktome mapping exists for ${uri}`);
      const next = cloneConfig(this.config);
      next.accounts[uri] = { ...cloneMapping(current), enabled };
      const validated = validateTalktomeBridgeConfig(next);
      await this.writeAtomic(validated);
      this.config = validated;
    });
  }

  async setPreviousAudioDevices(
    accountUri: string,
    previousAudioSource: string,
    previousAudioPlayer: string,
  ): Promise<void> {
    return this.serialized(async () => {
      this.assertLoaded();
      const uri = normalizeAccountUri(accountUri);
      const current = this.config.accounts[uri];
      if (!current) throw new Error(`No talktome mapping exists for ${uri}`);
      const next = cloneConfig(this.config);
      next.accounts[uri] = {
        ...cloneMapping(current),
        previousAudioSource: validateDeviceValue(previousAudioSource, 'previousAudioSource'),
        previousAudioPlayer: validateDeviceValue(previousAudioPlayer, 'previousAudioPlayer'),
      };
      const validated = validateTalktomeBridgeConfig(next);
      await this.writeAtomic(validated);
      this.config = validated;
    });
  }

  async removeAccount(accountUri: string): Promise<boolean> {
    return this.serialized(async () => {
      this.assertLoaded();
      const uri = normalizeAccountUri(accountUri);
      if (!this.config.accounts[uri]) return false;
      const next = cloneConfig(this.config);
      delete next.accounts[uri];
      await this.writeAtomic(next);
      this.config = next;
      return true;
    });
  }

  /**
   * Journal recovery primitive. Unlike the ordinary CRUD methods this always
   * rewrites the snapshot, even when in-memory state already matches, because
   * a prior atomic rename may have succeeded before its durability step failed.
   */
  async restoreAccountSnapshot(
    accountUri: string,
    mapping: TalktomeAccountMapping | undefined,
  ): Promise<void> {
    return this.serialized(async () => {
      this.assertLoaded();
      const uri = normalizeAccountUri(accountUri);
      const next = cloneConfig(this.config);
      if (mapping) next.accounts[uri] = cloneMapping(mapping);
      else delete next.accounts[uri];
      const validated = validateTalktomeBridgeConfig(next);
      await this.writeAtomic(validated);
      this.config = validated;
    });
  }

  async replace(value: unknown): Promise<TalktomeBridgeConfig> {
    return this.serialized(async () => {
      const next = validateTalktomeBridgeConfig(value);
      await this.writeAtomic(next);
      this.config = next;
      this.loaded = true;
      return cloneConfig(next);
    });
  }

  async save(): Promise<void> {
    return this.serialized(async () => {
      this.assertLoaded();
      await this.writeAtomic(this.config);
    });
  }

  private assertLoaded(): void {
    if (!this.loaded) {
      throw new Error('Talktome bridge config must be loaded before it is modified');
    }
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation, operation);
    this.operation = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async writeAtomic(config: TalktomeBridgeConfig): Promise<void> {
    const directory = path.dirname(this.configPath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = path.join(
      directory,
      `.${path.basename(this.configPath)}.${process.pid}.${Date.now()}.${
        Math.random().toString(16).slice(2)
      }.tmp`,
    );

    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(temporaryPath, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporaryPath, this.configPath);
      await fs.chmod(this.configPath, 0o600);
      await syncDirectory(directory);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

let singleton: TalktomeBridgeConfigManager | undefined;

export function getTalktomeBridgeConfigManager(
  configPath?: string,
): TalktomeBridgeConfigManager {
  const requestedPath =
    configPath?.trim() ||
    process.env.TALKTOME_BRIDGE_CONFIG_PATH?.trim() ||
    DEFAULT_CONFIG_PATH;
  if (singleton && singleton.configPath !== requestedPath) {
    throw new Error(
      `Talktome bridge config manager is already using ${singleton.configPath}`,
    );
  }
  singleton ??= new TalktomeBridgeConfigManager(requestedPath);
  return singleton;
}


function isLegacyMapping(value: unknown): boolean {
  return isRecord(value) && ('endpointKind' in value || 'talktomeUserId' in value ||
    'talktomeFeedId' in value || 'ptt' in value || 'tally' in value || 'target' in value);
}

function defaultLabel(accountUri: string): string {
  return accountUri.slice(4, accountUri.indexOf('@')).slice(0, MAX_LABEL_LENGTH) || 'SIP';
}

/** Key generated from the SIP user, unique among `used`, which it joins. */
function defaultKey(accountUri: string, used: Set<string>): string {
  const user = accountUri.slice(4, accountUri.indexOf('@')).replace(/[^A-Za-z0-9_.-]/g, '-');
  const base = (user || 'sip').slice(0, MAX_CONTEXT_KEY_LENGTH - 4);
  let key = base;
  for (let suffix = 2; used.has(key); suffix += 1) key = `${base}-${suffix}`;
  used.add(key);
  return key;
}

function normalizeMapping(
  value: unknown,
  accountUri: string,
  location: string,
  issues: string[],
  usedKeys: Set<string> = new Set(),
): TalktomeAccountMapping | undefined {
  if (!isRecord(value)) {
    issues.push(`${location} must be an object`);
    return undefined;
  }
  rejectUnknownKeys(
    value,
    ['enabled', 'key', 'label', 'mixLocalCallers', 'bitrateBps', 'prerollMs', 'gpio',
      'previousAudioSource', 'previousAudioPlayer'],
    location,
    issues,
  );
  return buildMapping(value, accountUri, location, issues, usedKeys);
}

function buildMapping(
  value: Record<string, unknown>,
  accountUri: string,
  location: string,
  issues: string[],
  usedKeys: Set<string> = new Set(),
): TalktomeAccountMapping | undefined {
  const before = issues.length;
  const enabled = value.enabled ?? TALKTOME_ACCOUNT_DEFAULTS.enabled;
  if (typeof enabled !== 'boolean') issues.push(`${location}.enabled must be a boolean`);

  const key = value.key === undefined || value.key === '' ? defaultKey(accountUri, usedKeys) : value.key;
  if (
    typeof key !== 'string' ||
    key.length > MAX_CONTEXT_KEY_LENGTH ||
    !CONTEXT_KEY.test(key)
  ) {
    issues.push(
      `${location}.key must be 1-${MAX_CONTEXT_KEY_LENGTH} letters, digits, dot, dash or underscore`,
    );
  }

  const rawLabel = value.label === undefined || value.label === '' ? defaultLabel(accountUri) : value.label;
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (!label || label.length > MAX_LABEL_LENGTH || /[\r\n\0]/.test(label)) {
    issues.push(`${location}.label must be 1-${MAX_LABEL_LENGTH} characters`);
  }

  const mixLocalCallers = value.mixLocalCallers ?? TALKTOME_ACCOUNT_DEFAULTS.mixLocalCallers;
  if (typeof mixLocalCallers !== 'boolean') {
    issues.push(`${location}.mixLocalCallers must be a boolean`);
  }
  const bitrateBps = value.bitrateBps ?? TALKTOME_ACCOUNT_DEFAULTS.bitrateBps;
  if (
    typeof bitrateBps !== 'number' ||
    !Number.isSafeInteger(bitrateBps) ||
    bitrateBps < 6_000 ||
    bitrateBps > 510_000
  ) {
    issues.push(`${location}.bitrateBps must be an integer from 6000 to 510000`);
  }

  const prerollMs = value.prerollMs ?? TALKTOME_ACCOUNT_DEFAULTS.prerollMs;
  if (
    typeof prerollMs !== 'number' ||
    !Number.isSafeInteger(prerollMs) ||
    prerollMs < 0 ||
    prerollMs > MAX_PREROLL_MS ||
    prerollMs % 20 !== 0
  ) {
    issues.push(`${location}.prerollMs must be 0 to ${MAX_PREROLL_MS} ms in steps of 20`);
  }

  const gpio = normalizeGpio(value.gpio, `${location}.gpio`, issues);

  let previousAudioSource: string = TALKTOME_ACCOUNT_DEFAULTS.previousAudioSource;
  let previousAudioPlayer: string = TALKTOME_ACCOUNT_DEFAULTS.previousAudioPlayer;
  try {
    previousAudioSource = validateDeviceValue(
      value.previousAudioSource ?? '',
      `${location}.previousAudioSource`,
    );
    previousAudioPlayer = validateDeviceValue(
      value.previousAudioPlayer ?? '',
      `${location}.previousAudioPlayer`,
    );
  } catch (error) {
    issues.push(errorMessage(error));
  }

  if (issues.length !== before) return undefined;
  return {
    enabled: enabled as boolean,
    key: key as string,
    label,
    mixLocalCallers: mixLocalCallers as boolean,
    bitrateBps: bitrateBps as number,
    prerollMs: prerollMs as number,
    gpio,
    previousAudioSource,
    previousAudioPlayer,
  };
}

function normalizeGpio(value: unknown, location: string, issues: string[]): TalktomeGpioConfig {
  if (value === undefined || value === null) return { inputs: [], outputs: [] };
  if (!isRecord(value)) {
    issues.push(`${location} must be an object`);
    return { inputs: [], outputs: [] };
  }
  rejectUnknownKeys(value, ['inputs', 'outputs'], location, issues);
  const inputs: TalktomeGpioInputRule[] = [];
  const outputs: TalktomeGpioOutputRule[] = [];

  const rawInputs = value.inputs ?? [];
  if (!Array.isArray(rawInputs)) issues.push(`${location}.inputs must be an array`);
  else {
    rawInputs.forEach((raw, index) => {
      const rule = normalizeInputRule(raw, `${location}.inputs[${index}]`, issues);
      if (!rule) return;
      if (inputs.some((existing) => existing.gpi === rule.gpi)) {
        issues.push(`${location}.inputs[${index}].gpi ${rule.gpi} is already mapped`);
        return;
      }
      inputs.push(rule);
    });
  }

  const rawOutputs = value.outputs ?? [];
  if (!Array.isArray(rawOutputs)) issues.push(`${location}.outputs must be an array`);
  else {
    rawOutputs.forEach((raw, index) => {
      const at = `${location}.outputs[${index}]`;
      if (!isRecord(raw)) {
        issues.push(`${at} must be an object`);
        return;
      }
      rejectUnknownKeys(raw, ['gpo', 'port', 'signal'], at, issues);
      const gpo = gpioIndex(raw.gpo);
      if (gpo === undefined) issues.push(`${at}.gpo must be an integer from 1 to ${TALKTOME_GPIO_COUNT}`);
      if (typeof raw.port !== 'string' || !PORT_ID.test(raw.port)) {
        issues.push(`${at}.port must be a talktome port id such as user-12`);
      }
      if (gpo === undefined || typeof raw.port !== 'string' || !PORT_ID.test(raw.port)) return;
      // Earlier builds also had a "port talks" signal; that tally is gone.
      if (raw.signal === 'live') return;
      if (raw.signal !== undefined && raw.signal !== 'active') {
        issues.push(`${at}.signal is not supported`);
        return;
      }
      if (outputs.some((existing) => existing.gpo === gpo)) {
        issues.push(`${at}.gpo ${gpo} is already mapped`);
        return;
      }
      outputs.push({ gpo, port: raw.port });
    });
  }
  return { inputs, outputs };
}

function normalizeInputRule(
  raw: unknown,
  at: string,
  issues: string[],
): TalktomeGpioInputRule | undefined {
  if (!isRecord(raw)) {
    issues.push(`${at} must be an object`);
    return undefined;
  }
  rejectUnknownKeys(raw, ['gpi', 'port', 'action', 'talkTo'], at, issues);
  const before = issues.length;
  const gpi = gpioIndex(raw.gpi);
  if (gpi === undefined) issues.push(`${at}.gpi must be an integer from 1 to ${TALKTOME_GPIO_COUNT}`);
  if (typeof raw.port !== 'string' || !PORT_ID.test(raw.port)) {
    issues.push(`${at}.port must be a talktome port id such as user-12`);
  } else if (!raw.port.startsWith('user-')) {
    issues.push(`${at}.port must be a user port; feeds have no talk trigger`);
  }
  const action = raw.action ?? 'ptt';
  if (action !== 'ptt' && action !== 'latch' && action !== 'ptt-tap-lock') {
    issues.push(`${at}.action must be ptt, latch or ptt-tap-lock`);
  }
  const talkTo = normalizeTalkTo(raw.talkTo, `${at}.talkTo`, issues);
  if (issues.length !== before || gpi === undefined || !talkTo) return undefined;
  return {
    gpi,
    port: raw.port as string,
    action: action as TalktomeGpioInputRule['action'],
    talkTo,
  };
}

function normalizeTalkTo(
  value: unknown,
  at: string,
  issues: string[],
): TalktomeGpioTalkTo | undefined {
  if (!isRecord(value)) {
    issues.push(`${at} must name targets or reply`);
    return undefined;
  }
  if (value.kind === 'reply') {
    rejectUnknownKeys(value, ['kind'], at, issues);
    return { kind: value.kind };
  }
  if (value.kind !== 'targets') {
    issues.push(`${at}.kind must be reply or targets`);
    return undefined;
  }
  rejectUnknownKeys(value, ['kind', 'targets'], at, issues);
  const targets = normalizeTargets(value.targets, `${at}.targets`, issues);
  if (!targets) return undefined;
  if (!targets.length) {
    issues.push(`${at}.targets must name at least one user or conference`);
    return undefined;
  }
  return { kind: 'targets', targets };
}

function normalizeTargets(
  value: unknown,
  at: string,
  issues: string[],
): TalktomeTarget[] | undefined {
  if (!Array.isArray(value)) {
    issues.push(`${at} must be an array`);
    return undefined;
  }
  if (value.length > TALKTOME_MAX_TALK_GROUP) {
    issues.push(`${at} may hold at most ${TALKTOME_MAX_TALK_GROUP} targets`);
    return undefined;
  }
  const targets: TalktomeTarget[] = [];
  for (const [index, raw] of value.entries()) {
    const target = normalizeTarget(raw);
    if (!target) {
      issues.push(`${at}[${index}] must be { type: user|conference, id: positive integer }`);
      return undefined;
    }
    if (!targets.some((existing) => sameTalktomeTarget(existing, target))) targets.push(target);
  }
  return targets;
}

function normalizeTarget(value: unknown): TalktomeTarget | undefined {
  if (!isRecord(value)) return undefined;
  const id = value.id;
  if (
    (value.type !== 'user' && value.type !== 'conference') ||
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1
  ) {
    return undefined;
  }
  return { type: value.type, id };
}

/**
 * Version 1 stored the talktome endpoint, target and PTT mode per account.
 * Only the bridge-local parts survive; talktome Admin now owns the rest.
 */
function migrateLegacyMapping(
  value: unknown,
  accountUri: string,
  location: string,
  issues: string[],
  usedKeys: Set<string> = new Set(),
): TalktomeAccountMapping | undefined {
  if (!isRecord(value)) {
    issues.push(`${location} must be an object`);
    return undefined;
  }
  const userId = positiveInteger(value.talktomeUserId);
  const feedId = positiveInteger(value.talktomeFeedId);
  const port = userId ? `user-${userId}` : feedId ? `feed-${feedId}` : undefined;
  const inputs: TalktomeGpioInputRule[] = [];
  const outputs: TalktomeGpioOutputRule[] = [];
  const ptt = isRecord(value.ptt) ? value.ptt : {};
  const tally = isRecord(value.tally) ? value.tally : {};
  if (port?.startsWith('user-') && ptt.mode === 'external') {
    // A version 1 user mapping always had a target; without one, no rule.
    const gpi = gpioIndex(ptt.gpi) ?? 1;
    const group = Array.isArray(value.targets) && value.targets.length
      ? value.targets
      : value.target ? [value.target] : [];
    const targets = group.map(normalizeTarget).filter((t): t is TalktomeTarget => Boolean(t));
    if (targets.length) inputs.push({ gpi, port, action: 'ptt', talkTo: { kind: 'targets', targets } });
  }
  if (port?.startsWith('user-')) {
    const activeGpo = gpioIndex(tally.activeGpo);
    if (activeGpo !== undefined) outputs.push({ gpo: activeGpo, port });
  }
  const key = typeof value.key === 'string' && CONTEXT_KEY.test(value.key) &&
    value.key.length <= MAX_CONTEXT_KEY_LENGTH ? value.key : undefined;
  return buildMapping(
    {
      enabled: value.enabled,
      ...(key ? { key } : {}),
      mixLocalCallers: value.mixLocalCallers,
      bitrateBps: value.bitrateBps,
      gpio: { inputs, outputs },
      previousAudioSource: value.previousAudioSource,
      previousAudioPlayer: value.previousAudioPlayer,
    },
    accountUri,
    location,
    issues,
    usedKeys,
  );
}

function validateInputMapping(
  input: TalktomeAccountMappingInput,
  accountUri: string,
): TalktomeAccountMapping {
  const issues: string[] = [];
  const mapping = normalizeMapping(input, accountUri, 'mapping', issues);
  if (!mapping || issues.length) throw new TalktomeConfigValidationError(issues);
  return mapping;
}

function gpioIndex(value: unknown): number | undefined {
  const number = finiteInteger(value);
  return number !== undefined && number >= 1 && number <= TALKTOME_GPIO_COUNT ? number : undefined;
}

function validateDeviceValue(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  if (value.length > MAX_DEVICE_VALUE_LENGTH || /[;\r\n\0]/.test(value)) {
    throw new Error(`${label} is too long or contains control characters`);
  }
  return value;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  location: string,
  issues: string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) issues.push(`${location}.${key} is not supported`);
  }
}

function validSipHost(value: string): boolean {
  const ipv6 = value.match(/^\[([0-9a-f:.]+)\](?::(\d+))?$/i);
  if (ipv6) return validOptionalPort(ipv6[2]);
  const hostname = value.match(/^([^:]+)(?::(\d+))?$/);
  if (!hostname || !/^[a-z0-9._-]+$/i.test(hostname[1])) return false;
  return validOptionalPort(hostname[2]);
}

function validOptionalPort(value: string | undefined): boolean {
  if (value === undefined) return true;
  const port = Number(value);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535;
}

function finiteInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  const number = finiteInteger(value);
  return number !== undefined && number > 0 ? number : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneMapping(mapping: TalktomeAccountMapping): TalktomeAccountMapping {
  return JSON.parse(JSON.stringify(mapping)) as TalktomeAccountMapping;
}

function cloneConfig(config: TalktomeBridgeConfig): TalktomeBridgeConfig {
  return {
    version: 2,
    accounts: Object.fromEntries(
      Object.entries(config.accounts).map(([uri, mapping]) => [uri, cloneMapping(mapping)]),
    ),
  };
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (
      !isNodeError(error, 'EINVAL') &&
      !isNodeError(error, 'ENOTSUP') &&
      !isNodeError(error, 'EPERM')
    ) {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
