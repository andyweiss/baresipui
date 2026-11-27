<template>
  <section
    v-if="featureEnabled === true || (featureEnabled === null && fetchError)"
    class="space-y-5 border-b border-gray-700 pb-6"
    aria-labelledby="talktome-bridge-heading"
  >
    <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div>
        <h3 id="talktome-bridge-heading" class="text-lg font-semibold text-white">TalkToMe Bridge</h3>
        <p class="mt-1 text-sm text-gray-400">
          Expose SIP accounts to TalkToMe and map external triggers to GPIOs.
        </p>
      </div>
      <button
        type="button"
        :disabled="loading"
        class="inline-flex items-center justify-center rounded bg-gray-700 px-3 py-2 text-sm font-medium text-gray-200 transition hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
        @click="loadConfig"
      >
        <svg class="mr-2 h-4 w-4" :class="{ 'animate-spin': loading }" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v6h6M20 20v-6h-6M5.1 15a7 7 0 0011.8 2M18.9 9A7 7 0 007.1 7" />
        </svg>
        {{ loading ? 'Refreshing…' : 'Refresh' }}
      </button>
    </div>

    <div v-if="featureEnabled === true" class="grid grid-cols-1 gap-3 sm:grid-cols-3" aria-live="polite">
      <div class="rounded-lg border border-gray-700 bg-gray-800/70 p-4">
        <p class="text-xs font-medium uppercase tracking-wide text-gray-500">Phase</p>
        <div class="mt-2 flex items-center gap-2">
          <span class="h-2.5 w-2.5 rounded-full" :class="phaseDotClass(currentGlobalStatus?.phase)" />
          <span class="text-sm font-semibold text-white">{{ formatPhase(currentGlobalStatus?.phase) }}</span>
        </div>
        <p v-if="currentGlobalStatus?.bridgeId" class="mt-1 truncate text-xs text-gray-500" :title="currentGlobalStatus.bridgeId">
          {{ currentGlobalStatus.bridgeId }}
        </p>
      </div>
      <div class="rounded-lg border border-gray-700 bg-gray-800/70 p-4">
        <p class="text-xs font-medium uppercase tracking-wide text-gray-500">Baresip</p>
        <p class="mt-2 text-sm font-semibold" :class="currentGlobalStatus?.baresipConnected ? 'text-green-400' : 'text-red-400'">
          {{ currentGlobalStatus?.baresipConnected ? 'Reachable' : 'Unavailable' }}
        </p>
      </div>
      <div class="rounded-lg border border-gray-700 bg-gray-800/70 p-4">
        <p class="text-xs font-medium uppercase tracking-wide text-gray-500">TalkToMe server</p>
        <p class="mt-2 text-sm font-semibold" :class="currentGlobalStatus?.serverReachable ? 'text-green-400' : 'text-red-400'">
          {{ currentGlobalStatus?.serverReachable ? 'Reachable' : 'Unavailable' }}
        </p>
        <p v-if="currentGlobalStatus?.serverVersion || currentGlobalStatus?.testedVersion" class="mt-1 text-xs text-gray-400">
          <span v-if="currentGlobalStatus?.serverVersion">v{{ currentGlobalStatus.serverVersion }}</span>
          <span v-if="currentGlobalStatus?.testedVersion">
            <span v-if="currentGlobalStatus?.serverVersion"> · </span>tested {{ currentGlobalStatus.testedVersion }}
          </span>
        </p>
      </div>
    </div>

    <div v-if="fetchError" role="alert" class="rounded-lg border border-red-700 bg-red-900/30 px-4 py-3 text-sm text-red-200">
      <p class="font-medium">Could not load the TalkToMe bridge.</p>
      <p class="mt-1 break-words">{{ fetchError }}</p>
    </div>
    <div v-if="currentGlobalStatus?.lastError" role="alert" class="rounded-lg border border-red-700 bg-red-900/30 px-4 py-3 text-sm text-red-200">
      <p class="font-medium">Bridge error</p>
      <p class="mt-1 break-words">{{ currentGlobalStatus.lastError }}</p>
    </div>
    <div v-if="currentGlobalStatus?.serverNewerThanTested" role="alert" class="rounded-lg border border-amber-700/70 bg-amber-900/30 px-4 py-3 text-sm text-amber-100">
      TalkToMe reports {{ currentGlobalStatus.serverVersion }}; this bridge was tested against {{ currentGlobalStatus.testedVersion }}.
    </div>
    <div v-if="actionError" role="alert" class="rounded-lg border border-red-700 bg-red-900/30 px-4 py-3 text-sm text-red-200">{{ actionError }}</div>
    <div v-if="actionMessage" role="status" class="rounded-lg border border-green-700 bg-green-900/30 px-4 py-3 text-sm text-green-200">{{ actionMessage }}</div>

    <div v-if="featureEnabled === true" class="rounded-lg border border-blue-800/70 bg-blue-950/40 px-4 py-3 text-sm text-blue-100">
      <p class="font-medium">Routing is configured in TalkToMe Admin.</p>
      <p class="mt-1 text-blue-200/80">
        Each exposed SIP account appears as an input and an output device with channel 1 and 2. In
        TalkToMe Admin → Users / Feeds → Bridge, pick this bridge, the SIP device and Ch 1, Ch 2 or
        Ch 1/2 for each user or feed, plus its talk mode, targets and levels. Two users on Ch 1 and
        Ch 2 split a stereo SIP call into two conferences.
      </p>
    </div>

    <div v-if="featureEnabled === true" class="space-y-4">
      <p v-if="!configuredAccounts.length" class="text-sm text-gray-400">No SIP accounts configured.</p>

      <article
        v-for="account in configuredAccounts"
        :key="account.uri"
        class="rounded-lg border border-gray-700 bg-gray-800/60"
      >
        <header class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="h-2.5 w-2.5 shrink-0 rounded-full" :class="phaseDotClass(statusFor(account.uri)?.phase)" />
              <h4 class="truncate text-sm font-semibold text-white">{{ account.displayName || account.uri }}</h4>
            </div>
            <p class="mt-0.5 truncate text-xs text-gray-400">{{ account.uri }}</p>
            <p v-if="mappingFor(account.uri)?.enabled" class="mt-0.5 text-xs text-gray-400">
              {{ formatPhase(statusFor(account.uri)?.phase) }}
              · {{ statusFor(account.uri)?.activeCallIds.length ?? 0 }} call(s)
            </p>
          </div>
          <label class="inline-flex cursor-pointer items-center gap-2 text-sm text-gray-200">
            <input
              type="checkbox"
              class="h-4 w-4 rounded border-gray-600 bg-gray-700 text-blue-500"
              :checked="Boolean(mappingFor(account.uri)?.enabled)"
              :disabled="busyAccount === account.uri"
              @change="toggleExposure(account.uri, ($event.target as HTMLInputElement).checked)"
            >
            Expose to TalkToMe
          </label>
        </header>

        <div v-if="mappingFor(account.uri)?.enabled && drafts[account.uri]" class="space-y-4 border-t border-gray-700 p-4">
          <!-- Ports assigned in TalkToMe -->
          <div>
            <h5 class="text-xs font-semibold uppercase tracking-wide text-gray-400">TalkToMe ports on this account</h5>
            <p v-if="!portsFor(account.uri).length" class="mt-2 text-sm text-gray-400">
              No user or feed uses “{{ mappingFor(account.uri)?.label }}” yet. Assign one in TalkToMe Admin.
            </p>
            <div v-else class="mt-2 overflow-x-auto">
              <table class="min-w-full text-left text-sm">
                <thead class="text-xs uppercase text-gray-500">
                  <tr>
                    <th class="py-1 pr-4 font-medium">Port</th>
                    <th class="py-1 pr-4 font-medium">SIP → TTM</th>
                    <th class="py-1 pr-4 font-medium">TTM → SIP</th>
                    <th class="py-1 pr-4 font-medium">Trigger</th>
                    <th class="py-1 pr-4 font-medium">State</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-700/70">
                  <tr v-for="port in portsFor(account.uri)" :key="port.id" class="align-top">
                    <td class="py-2 pr-4">
                      <span class="font-medium text-white">{{ port.label }}</span>
                      <span class="ml-1 text-xs text-gray-500">{{ port.kind === 'feed' ? 'feed' : 'user' }}</span>
                    </td>
                    <td class="py-2 pr-4 text-gray-300">{{ channelLabel(port.input) }}</td>
                    <td class="py-2 pr-4 text-gray-300">{{ port.kind === 'feed' ? '—' : channelLabel(port.output) }}</td>
                    <td class="py-2 pr-4 text-gray-300">
                      <template v-if="port.trigger">
                        {{ modeLabel(port.trigger.mode) }}
                        <span v-if="port.trigger.mode === 'audio-level'" class="text-xs text-gray-500">({{ port.trigger.thresholdDb }} dB)</span>
                        <div v-if="port.trigger.targets.length" class="text-xs text-gray-400">→ {{ targetNames(port, port.trigger.targets) }}</div>
                        <div v-else-if="port.trigger.mode === 'external'" class="text-xs text-gray-500">targets from Companion or GPIO rules</div>
                      </template>
                      <template v-else>Streams while called</template>
                      <div v-if="port.testToneHz" class="text-xs text-amber-300">Test tone {{ port.testToneHz }} Hz</div>
                    </td>
                    <td class="py-2 pr-4">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="rounded px-1.5 py-0.5 text-xs" :class="phaseBadgeClass(portStatus(account.uri, port.id)?.phase)">
                          {{ formatPhase(portStatus(account.uri, port.id)?.phase ?? 'idle') }}
                        </span>
                        <span v-if="portStatus(account.uri, port.id)?.pttLive" class="rounded bg-red-600 px-1.5 py-0.5 text-xs font-semibold text-white">
                          {{ port.kind === 'feed' ? 'Streaming' : portStatus(account.uri, port.id)?.pttLocked ? 'Live · locked' : 'Live' }}
                        </span>
                        <span v-if="portStatus(account.uri, port.id)?.receiving" class="rounded bg-green-700 px-1.5 py-0.5 text-xs text-white">Receiving</span>
                      </div>
                      <p v-for="issue in port.issues" :key="issue" class="mt-1 text-xs text-red-300">{{ issue }}</p>
                      <p v-if="portStatus(account.uri, port.id)?.lastError" class="mt-1 break-words text-xs text-amber-300">
                        {{ portStatus(account.uri, port.id)?.lastError }}
                      </p>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- GPIO inputs -->
          <div>
            <div class="flex items-center justify-between">
              <h5 class="text-xs font-semibold uppercase tracking-wide text-gray-400">GPIO inputs (external trigger)</h5>
              <button type="button" class="text-xs text-blue-300 hover:text-blue-200 disabled:opacity-40" :disabled="!userPortsFor(account.uri).length || drafts[account.uri].inputs.length >= 6" @click="addInput(account.uri)">
                + Add input
              </button>
            </div>
            <p v-if="!drafts[account.uri].inputs.length" class="mt-1 text-xs text-gray-500">
              A GPI of the SIP device (sent as DTMF) can key a TalkToMe user port.
            </p>
            <div v-for="(rule, index) in drafts[account.uri].inputs" :key="`in-${index}`" class="mt-2 grid grid-cols-1 gap-2 rounded border border-gray-700 p-2 sm:grid-cols-12">
              <select v-model.number="rule.gpi" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-2" aria-label="GPI">
                <option v-for="n in gpioOptions" :key="n" :value="n">GPI {{ n }}</option>
              </select>
              <select v-model="rule.port" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-3" aria-label="Port">
                <option v-for="port in userPortsFor(account.uri)" :key="port.id" :value="port.id">{{ port.label }}</option>
                <option v-if="rule.port && !userPortsFor(account.uri).some(port => port.id === rule.port)" :value="rule.port">{{ rule.port }} (not assigned)</option>
              </select>
              <select v-model="rule.action" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-3" aria-label="Action">
                <option value="ptt">Talk while held</option>
                <option value="ptt-tap-lock">Hold to talk, tap to lock</option>
                <option value="latch">Toggle on each press</option>
              </select>
              <select v-model="rule.talkTo" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-3" aria-label="Talk to">
                <option value="port">Port talk group (Admin)</option>
                <option value="reply">Reply to last caller</option>
                <option value="targets">Selected targets…</option>
              </select>
              <button type="button" class="text-xs text-red-300 hover:text-red-200 sm:col-span-1" @click="drafts[account.uri].inputs.splice(index, 1)">Remove</button>
              <div v-if="rule.talkTo === 'targets'" class="flex flex-wrap gap-x-4 gap-y-1 sm:col-span-12">
                <label v-for="target in catalogFor(account.uri, rule.port)" :key="`${target.type}:${target.id}`" class="inline-flex items-center gap-1.5 text-xs text-gray-300">
                  <input v-model="rule.targets" type="checkbox" :value="`${target.type}:${target.id}`" class="h-3.5 w-3.5 rounded border-gray-600 bg-gray-700">
                  {{ target.name }}
                </label>
              </div>
              <p v-if="rule.talkTo === 'port' && portMode(account.uri, rule.port) === 'external'" class="text-xs text-amber-300 sm:col-span-12">
                This port is in External mode: TalkToMe keeps no talk group for it. Select targets, and add
                the user to its conferences in the Matrix to hear them.
              </p>
            </div>
          </div>

          <!-- GPIO outputs -->
          <div>
            <div class="flex items-center justify-between">
              <h5 class="text-xs font-semibold uppercase tracking-wide text-gray-400">GPIO outputs (tally)</h5>
              <button type="button" class="text-xs text-blue-300 hover:text-blue-200 disabled:opacity-40" :disabled="!portsFor(account.uri).length || drafts[account.uri].outputs.length >= 6" @click="addOutput(account.uri)">
                + Add output
              </button>
            </div>
            <div v-for="(rule, index) in drafts[account.uri].outputs" :key="`out-${index}`" class="mt-2 grid grid-cols-1 gap-2 rounded border border-gray-700 p-2 sm:grid-cols-12">
              <select v-model.number="rule.gpo" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-2" aria-label="GPO">
                <option v-for="n in gpioOptions" :key="n" :value="n">GPO {{ n }}</option>
              </select>
              <select v-model="rule.port" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-5" aria-label="Port">
                <option v-for="port in portsFor(account.uri)" :key="port.id" :value="port.id">{{ port.label }}</option>
                <option v-if="rule.port && !portsFor(account.uri).some(port => port.id === rule.port)" :value="rule.port">{{ rule.port }} (not assigned)</option>
              </select>
              <select v-model="rule.signal" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none sm:col-span-4" aria-label="Signal">
                <option value="live">On while this port talks</option>
                <option value="active">On while someone talks to it</option>
              </select>
              <button type="button" class="text-xs text-red-300 hover:text-red-200 sm:col-span-1" @click="drafts[account.uri].outputs.splice(index, 1)">Remove</button>
            </div>
          </div>

          <!-- Device and mix -->
          <details class="rounded border border-gray-700 p-3">
            <summary class="cursor-pointer text-xs font-semibold uppercase tracking-wide text-gray-400">Device and local mix</summary>
            <div class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label class="text-xs text-gray-400">Device name in TalkToMe
                <input v-model.trim="drafts[account.uri].label" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none mt-1 w-full" maxlength="80">
              </label>
              <label class="text-xs text-gray-400">Device key (changes need idle calls)
                <input v-model.trim="drafts[account.uri].key" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none mt-1 w-full" maxlength="48">
              </label>
              <label class="text-xs text-gray-400">Opus bitrate per channel
                <select v-model.number="drafts[account.uri].bitrateBps" class="rounded border border-gray-600 bg-gray-700 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none mt-1 w-full">
                  <option v-for="rate in [24000, 32000, 48000, 64000, 96000, 128000]" :key="rate" :value="rate">{{ rate / 1000 }} kbit/s</option>
                </select>
              </label>
              <label class="mt-5 inline-flex items-center gap-2 text-sm text-gray-200">
                <input v-model="drafts[account.uri].mixLocalCallers" type="checkbox" class="h-4 w-4 rounded border-gray-600 bg-gray-700">
                Concurrent SIP callers hear each other
              </label>
            </div>
          </details>

          <div class="flex justify-end gap-2">
            <button type="button" class="rounded bg-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-600" @click="resetDraft(account.uri)">Reset</button>
            <button type="button" class="rounded bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50" :disabled="busyAccount === account.uri" @click="saveAccount(account.uri)">
              {{ busyAccount === account.uri ? 'Saving…' : 'Save' }}
            </button>
          </div>
        </div>
      </article>

      <div v-if="orphanPorts.length" class="rounded-lg border border-amber-700/70 bg-amber-900/20 px-4 py-3 text-sm text-amber-100">
        <p class="font-medium">TalkToMe ports on this bridge that use no exposed SIP account</p>
        <ul class="mt-1 list-disc pl-5 text-amber-200/90">
          <li v-for="port in orphanPorts" :key="port.id">{{ port.label }}: {{ port.issues.join('; ') }}</li>
        </ul>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import type {
  Account,
  TalktomeAccountMapping,
  TalktomeAccountMappingInput,
  TalktomeBridgeConfigResponse,
  TalktomeBridgeGlobalStatus,
  TalktomeBridgePortStatus,
  TalktomeBridgeServerPort,
  TalktomeBridgeStatus,
  TalktomeGpioAction,
  TalktomeGpioSignal,
  TalktomePttMode,
  TalktomeTarget,
} from '~/types';

const props = defineProps<{
  accounts: Account[];
  globalStatus: TalktomeBridgeGlobalStatus | null;
  statuses: TalktomeBridgeStatus[];
}>();

interface InputDraft {
  gpi: number;
  port: string;
  action: TalktomeGpioAction;
  talkTo: 'port' | 'reply' | 'targets';
  /** `type:id` of each selected target. */
  targets: string[];
}

interface OutputDraft {
  gpo: number;
  port: string;
  signal: TalktomeGpioSignal;
}

interface AccountDraft {
  label: string;
  key: string;
  mixLocalCallers: boolean;
  bitrateBps: number;
  inputs: InputDraft[];
  outputs: OutputDraft[];
}

const gpioOptions = [1, 2, 3, 4, 5, 6] as const;
const featureEnabled = ref<boolean | null>(null);
const mappings = ref<Record<string, TalktomeAccountMapping>>({});
const server = ref<TalktomeBridgeConfigResponse['server']>(null);
const apiGlobalStatus = ref<TalktomeBridgeGlobalStatus | null>(null);
const apiStatuses = ref<TalktomeBridgeStatus[]>([]);
const drafts = reactive<Record<string, AccountDraft>>({});
const loading = ref(false);
const fetchError = ref('');
const actionError = ref('');
const actionMessage = ref('');
const busyAccount = ref<string | null>(null);
let refreshTimer: ReturnType<typeof setInterval> | undefined;

const currentGlobalStatus = computed(() => props.globalStatus ?? apiGlobalStatus.value);
const currentStatuses = computed(() => (props.statuses.length ? props.statuses : apiStatuses.value));

const configuredAccounts = computed(() =>
  props.accounts
    .filter(account => account.configured !== false && Boolean(account.uri))
    .slice()
    .sort((left, right) => (left.displayName || left.uri).localeCompare(right.displayName || right.uri)),
);

const orphanPorts = computed(() =>
  (server.value?.ports ?? []).filter(port => !port.accountUri && port.issues.length),
);

function normalizeUri(uri: string): string {
  const wrapped = uri.match(/<\s*(sip:[^>]*)\s*>/i);
  const value = (wrapped ? wrapped[1] : uri).trim().toLowerCase();
  return value.startsWith('sip:') ? value : `sip:${value}`;
}

function mappingFor(uri: string): TalktomeAccountMapping | undefined {
  const key = normalizeUri(uri);
  return Object.entries(mappings.value).find(([candidate]) => normalizeUri(candidate) === key)?.[1];
}

function statusFor(uri: string): TalktomeBridgeStatus | undefined {
  const key = normalizeUri(uri);
  return currentStatuses.value.find(status => normalizeUri(status.accountUri) === key);
}

function portStatus(uri: string, portId: string): TalktomeBridgePortStatus | undefined {
  return statusFor(uri)?.ports.find(port => port.portId === portId);
}

function portsFor(uri: string): TalktomeBridgeServerPort[] {
  const key = normalizeUri(uri);
  return (server.value?.ports ?? []).filter(port => port.accountUri && normalizeUri(port.accountUri) === key);
}

function userPortsFor(uri: string): TalktomeBridgeServerPort[] {
  return portsFor(uri).filter(port => port.kind === 'user');
}

function catalogFor(uri: string, portId: string) {
  return portsFor(uri).find(port => port.id === portId)?.triggerTargets ?? [];
}

function portMode(uri: string, portId: string): TalktomePttMode | undefined {
  return portsFor(uri).find(port => port.id === portId)?.trigger?.mode;
}

function channelLabel(selection: TalktomeBridgeServerPort['input']): string {
  if (!selection || !selection.deviceId || selection.deviceId === 'bridge:none') return 'none';
  if (!selection.deviceId.startsWith('baresip:')) return selection.deviceId;
  return selection.leftChannel === selection.rightChannel
    ? `Ch ${selection.leftChannel}`
    : `Ch ${selection.leftChannel}/${selection.rightChannel}`;
}

function modeLabel(mode: TalktomePttMode): string {
  return mode === 'audio-level' ? 'Audio level' : mode === 'always-on' ? 'Always on' : 'External';
}

function targetNames(port: TalktomeBridgeServerPort, targets: TalktomeTarget[]): string {
  return targets
    .map(target => port.triggerTargets.find(entry => entry.type === target.type && entry.id === target.id)?.name
      ?? `${target.type} ${target.id}`)
    .join(', ');
}

function draftFrom(mapping: TalktomeAccountMapping): AccountDraft {
  return {
    label: mapping.label,
    key: mapping.key,
    mixLocalCallers: mapping.mixLocalCallers,
    bitrateBps: mapping.bitrateBps,
    inputs: mapping.gpio.inputs.map(rule => ({
      gpi: rule.gpi,
      port: rule.port,
      action: rule.action,
      talkTo: rule.talkTo.kind,
      targets: rule.talkTo.kind === 'targets' ? rule.talkTo.targets.map(target => `${target.type}:${target.id}`) : [],
    })),
    outputs: mapping.gpio.outputs.map(rule => ({ ...rule })),
  };
}

function resetDraft(uri: string) {
  const mapping = mappingFor(uri);
  if (mapping) drafts[uri] = draftFrom(mapping);
}

function syncDrafts() {
  for (const account of configuredAccounts.value) {
    const mapping = mappingFor(account.uri);
    if (mapping && !drafts[account.uri]) drafts[account.uri] = draftFrom(mapping);
  }
}

function freeIndex(used: number[]): number {
  return gpioOptions.find(n => !used.includes(n)) ?? 1;
}

function addInput(uri: string) {
  const draft = drafts[uri];
  draft.inputs.push({
    gpi: freeIndex(draft.inputs.map(rule => rule.gpi)),
    port: userPortsFor(uri)[0]?.id ?? '',
    action: 'ptt',
    talkTo: 'port',
    targets: [],
  });
}

function addOutput(uri: string) {
  const draft = drafts[uri];
  draft.outputs.push({
    gpo: freeIndex(draft.outputs.map(rule => rule.gpo)),
    port: portsFor(uri)[0]?.id ?? '',
    signal: 'live',
  });
}

function payloadFrom(uri: string, enabled: boolean): TalktomeAccountMappingInput {
  const draft = drafts[uri];
  const mapping = mappingFor(uri);
  if (!draft) {
    return mapping
      ? { enabled, label: mapping.label, key: mapping.key, mixLocalCallers: mapping.mixLocalCallers, bitrateBps: mapping.bitrateBps, gpio: mapping.gpio }
      : { enabled };
  }
  return {
    enabled,
    label: draft.label,
    key: draft.key,
    mixLocalCallers: draft.mixLocalCallers,
    bitrateBps: draft.bitrateBps,
    gpio: {
      inputs: draft.inputs.map(rule => ({
        gpi: rule.gpi,
        port: rule.port,
        action: rule.action,
        talkTo: rule.talkTo === 'targets'
          ? {
              kind: 'targets',
              targets: rule.targets.map((value) => {
                const [type, id] = value.split(':');
                return { type: type as TalktomeTarget['type'], id: Number(id) };
              }),
            }
          : { kind: rule.talkTo },
      })),
      outputs: draft.outputs.map(rule => ({ ...rule })),
    },
  };
}

async function putAccount(uri: string, body: TalktomeAccountMappingInput) {
  busyAccount.value = uri;
  actionError.value = '';
  actionMessage.value = '';
  try {
    const result = await $fetch<{ runtimeError?: string; requiresRestart?: boolean }>(
      `/api/talktome-bridge/accounts/${encodeURIComponent(uri)}`,
      { method: 'PUT', body },
    );
    actionMessage.value = result.runtimeError
      ? `Saved; the bridge reported: ${result.runtimeError}`
      : result.requiresRestart
        ? 'Saved. The account audio devices changed; restart baresip if calls do not use the bridge.'
        : 'Saved.';
    delete drafts[uri];
    await loadConfig();
  } catch (error) {
    actionError.value = apiErrorMessage(error, 'Saving failed');
  } finally {
    busyAccount.value = null;
  }
}

function toggleExposure(uri: string, enabled: boolean) {
  return putAccount(uri, payloadFrom(uri, enabled));
}

function saveAccount(uri: string) {
  return putAccount(uri, payloadFrom(uri, true));
}

async function loadConfig() {
  loading.value = true;
  fetchError.value = '';
  try {
    const data = await $fetch<TalktomeBridgeConfigResponse>('/api/talktome-bridge/config');
    featureEnabled.value = data.enabled;
    mappings.value = data.mappings;
    server.value = data.server;
    apiGlobalStatus.value = data.globalStatus;
    apiStatuses.value = data.statuses;
    syncDrafts();
  } catch (error) {
    fetchError.value = apiErrorMessage(error, 'Unable to load bridge configuration');
  } finally {
    loading.value = false;
  }
}

function apiErrorMessage(error: unknown, fallback: string): string {
  const data = (error as { data?: { message?: string; data?: { issues?: string[] } } })?.data;
  const issues = data?.data?.issues;
  if (issues?.length) return `${data?.message ?? fallback}: ${issues.join('; ')}`;
  return data?.message || (error instanceof Error ? error.message : fallback);
}

function formatPhase(phase?: string): string {
  if (!phase) return 'Unknown';
  return phase.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

function phaseDotClass(phase?: string): string {
  switch (phase) {
    case 'connected': return 'bg-green-400';
    case 'starting':
    case 'stopping':
    case 'waiting-baresip': return 'bg-yellow-400';
    case 'degraded': return 'bg-amber-500';
    case 'failed': return 'bg-red-500';
    default: return 'bg-gray-500';
  }
}

function phaseBadgeClass(phase?: string): string {
  switch (phase) {
    case 'connected': return 'bg-green-900/60 text-green-200';
    case 'starting':
    case 'stopping': return 'bg-yellow-900/60 text-yellow-200';
    case 'degraded': return 'bg-amber-900/60 text-amber-200';
    case 'failed': return 'bg-red-900/60 text-red-200';
    default: return 'bg-gray-700 text-gray-300';
  }
}

watch(configuredAccounts, syncDrafts);

onMounted(() => {
  void loadConfig();
  // TalkToMe config changes arrive by polling; refresh the port overview.
  refreshTimer = setInterval(() => {
    if (!busyAccount.value) void refreshServer();
  }, 5_000);
});

onBeforeUnmount(() => {
  if (refreshTimer) clearInterval(refreshTimer);
});

async function refreshServer() {
  try {
    const data = await $fetch<TalktomeBridgeConfigResponse>('/api/talktome-bridge/config');
    server.value = data.server;
    apiStatuses.value = data.statuses;
    apiGlobalStatus.value = data.globalStatus;
  } catch {
    // The next manual refresh shows the error.
  }
}
</script>
