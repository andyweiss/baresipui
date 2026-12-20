# talktome mediasoup bridge

> Setting it up for the first time? Start with the
> [user guide](talktome-bridge-guide.md). This page is the technical reference.

The optional `mediasoup_bridge` module connects SIP calls handled by baresip
to talktome through talktome's Bridge Plain-RTP API. The app is the control
plane; baresip and the C module are the audio/RTP data plane.

**talktome Admin is the place to configure routing.** baresipui exposes each
chosen SIP account to talktome as a two-channel input device (SIP caller →
talktome) and a two-channel output device (talktome → SIP caller). In talktome
Admin → Users / Feeds → Bridge, an administrator picks this bridge, the SIP
device and **Ch 1, Ch 2 or Ch 1/2** for each user or feed, plus the talk mode,
talk targets, levels and test tone — exactly as for the official Bridge
client. Two users on Ch 1 and Ch 2 of one account split a stereo SIP call
(for example a codec with two programme channels) into two independent
talktome users and conferences, in both directions. baresipui never writes
endpoint configuration back to talktome; it only announces its devices, reads
the config and reports port status.

What stays in baresipui is what talktome cannot know: which SIP accounts are
exposed, the **GPIO mapping** of external triggers (GPI → talk on a port) and
tally (GPO ← port state), and the local mix of concurrent SIP callers.

The feature is off by default. Both supported baresip Dockerfiles build the
patched baresip core and `mediasoup_bridge.so` together, but the static baresip
configuration never loads the module. When `TALKTOME_BRIDGE_ENABLED=true`, the
app plugin loads it at runtime with baresip's `insmod` command. On a false
startup the app does zero bridge configuration or network work, leaves exposed
accounts' audio-device settings unchanged, and does not load the module. A
module that was dynamically loaded before the flag changed remains in the old
baresip process until that process exits; follow
[Disabling and hard-off](#disabling-and-hard-off). Runtime `rmmod` is rejected
for this module; normal process shutdown removes it.

## Prerequisites

- A reachable talktome deployment with the Bridge Plain-RTP API enabled.
- talktome Admin access to assign users/feeds to this bridge, and an API key
  or bridge token for the app.
- A talktome user (bidirectional) or feed (send-only) per SIP channel that
  should appear in talktome: one per account for mono, two for the two
  channels of a stereo codec.
- Opus enabled on the SIP/baresip side; `opus_stereo yes` and a stereo remote
  device to use Ch 1 and Ch 2 separately (a mono call reaches both channels).
- Bidirectional UDP reachability between the talktome server and the Docker
  host.
- A firewall/NAT plan for both port ranges described below.

Plain RTP is not encrypted. Use a trusted network, private interconnect, or
VPN where appropriate. Use HTTPS for the Bridge API.

## Build and deploy

The two supported baresip image paths build the same patched core/module
compatibility unit:

- `baresip/Dockerfile` is the default patched source build.
- `baresip/Dockerfile.build-from-source` registers
  `mediasoup_bridge` through upstream baresip's `EXTRA_MODULES` mechanism and
  builds it together with the patched baresip core.

An upstream or packaged baresip binary with an externally compiled bridge
module is not supported. It lacks call-aware device identities and cannot
safely pair concurrent calls. The original public `audio_alloc` ABI remains
available for other modules, while baresip call control uses the patched
call-aware core path.

Use the published images:

```sh
docker compose pull
docker compose up -d
```

Or build baresip from source:

```sh
docker compose -f compose.build-from-source.yaml build
docker compose -f compose.build-from-source.yaml up -d
```

To confirm that an image contains the module without loading it:

```sh
docker compose exec baresip sh -c \
  'for f in /usr/lib/*/baresip/modules/mediasoup_bridge.so; do
     [ -s "$f" ] && echo "$f"
   done'
```

Do not add `module mediasoup_bridge.so` or
`module_app mediasoup_bridge.so` to `baresip/config/config`. Static loading
would bypass the global feature gate. The app owns dynamic loading.

## App environment

Only the `app` service receives talktome connection settings and secrets. The
`baresip` service receives the non-secret `TALKTOME_BRIDGE_ENABLED` value only
as a Compose recreation marker; the baresip process does not consume it and
receives no API credentials.

| Variable | Default | Required when enabled | Purpose |
|---|---:|---:|---|
| `TALKTOME_BRIDGE_ENABLED` | `false` | Yes | Global hard gate. Set exactly `true` to enable. Compose also passes this non-secret value to baresip as a recreation marker. |
| `NUXT_PUBLIC_TALKTOME_BRIDGE_ENABLED` | server gate value | Yes | Browser runtime gate. Compose derives it from `TALKTOME_BRIDGE_ENABLED`; it contains no secret. |
| `TALKTOME_BASE_URL` | empty | Yes | talktome origin/base URL. Prefer HTTPS and do not embed credentials in it. |
| `TALKTOME_BRIDGE_ID` | empty | No | Optional explicit bridge registration id. When unset, the app generates a UUID once and persists it beside the mapping config as `talktome-bridge.identity.json` (same idea as the official bridge-client storing `bridge.id` in localStorage). Set this only to pin/reuse a known id across hosts. |
| `TALKTOME_BRIDGE_TOKEN` | empty | Yes | Bridge bearer token or suitably scoped API credential. |
| `TALKTOME_MEDIA_ANNOUNCE_IP` | empty | Yes | Address through which talktome can reach the Docker host's published bridge RTP ports. |
| `TALKTOME_BRIDGE_CONFIG_PATH` | `/config/talktome-bridge.json` | No | Persistent per-account mapping file. Keep it on the mounted config volume. |
| `TALKTOME_BRIDGE_NAME` | `baresipui` | No | Human-readable bridge name sent during announcement. |
| `TALKTOME_BRIDGE_AUTH_MODE` | `bearer` | No | Authentication header mode: `bearer` or `api-key`. |
| `TALKTOME_BRIDGE_COMMAND_TIMEOUT_MS` | `5000` | No | ctrl_tcp module-command timeout in milliseconds; valid range is `100`–`120000`. |
| `TALKTOME_DEFAULT_AUDIO_SOURCE` | empty | No | Source restored if an account has no recorded previous non-bridge source. |
| `TALKTOME_DEFAULT_AUDIO_PLAYER` | empty | No | Player restored if an account has no recorded previous non-bridge player. |
| `TALKTOME_TESTED_VERSION` | `1.6.14` | No | Highest talktome server release this bridge build was verified against. Baked into the image at build time from the repo-root `TALKTOME_TESTED_VERSION` file (read by the release workflow and passed as a Docker build `ARG`); not listed in the shipped compose files. Power users can override it by adding `TALKTOME_TESTED_VERSION=<version>` back to a service's `environment:` (directly or via a compose override file). When the connected server reports a newer `appVersion`, the UI shows a warning. |
| `TALKTOME_SERVER_VERSION` | empty | No | Optional known server version used only when health/announce omit `appVersion` (as of talktome v1.1.3). Prefer leaving empty so the live probe wins when available. |

The compose files pass every connection setting and secret only to `app` and
explicitly default the global gate to `false`. They derive the browser-safe
`NUXT_PUBLIC_TALKTOME_BRIDGE_ENABLED` override from that same value and pass
only the non-secret gate to `baresip`, solely so Compose detects gate changes
and recreates the process that may contain a dynamically loaded module.
Configure the three required connection values (`TALKTOME_BASE_URL`,
`TALKTOME_BRIDGE_TOKEN`, `TALKTOME_MEDIA_ANNOUNCE_IP`) before setting the gate
to `true`. `TALKTOME_BRIDGE_ID` is optional (see Bridge ID below). A partially
configured enabled deployment fails the bridge plugin closed.

### Bridge ID (optional)

TalkToMe Admin does not surface an easy copy-paste bridge id for operators.
The official `bridge-client` therefore omits the id on first announce (the
server assigns a UUID) and persists `bridge.id` for later re-announces.

This app mirrors that UX without requiring Admin lookup:

1. If `TALKTOME_BRIDGE_ID` is set, that value is used and written to the
   identity file.
2. Else if `<config-basename>.identity.json` next to
   `TALKTOME_BRIDGE_CONFIG_PATH` already contains a `bridgeId`, that value is
   reused (default path: `/config/talktome-bridge.identity.json`).
3. Else the app generates a UUID, persists it, and announces with it.

Successful announce responses also refresh the persisted id from
`bridge.id`, matching the official client. Keep the identity file on the same
mounted config volume as the account mappings so the registration stays stable
across container recreations. The id is not a secret; the bridge token is.

### Compatibility and server version warning

This bridge is verified against **talktome v1.6.14** (`TALKTOME_TESTED_VERSION`)
and uses the Bridge API the way the official Bridge client does:

- `POST /api/v1/bridge/announce` with the device inventory, again whenever the
  exposed accounts change and whenever talktome answers 404/410;
- `GET /api/v1/bridge/:id/config` every 2 s (talktome pushes no config
  changes) — port devices, channels, trigger, targets, `audioLevels`,
  `testToneHz`;
- `POST /api/v1/bridge/:id/status` every 3 s with each port's state, error
  and input/output meters for Admin; talktome marks a bridge stale after 15 s
  without it;
- one control session per port (`POST /bridge/sessions {portId}`) with
  producer, consumers, talk-state, heartbeat and SSE/poll events;
- `POST /api/v1/bridge/:id/disconnect` on shutdown.

It never calls `PUT /api/v1/bridge/:id/ports/...`. Event types the bridge does
not know are ignored instead of breaking the event stream.

The release-note “version check” in talktome v1.1.3 is their packaging CI
(synchronizing Bridge client metadata and verifying macOS/Windows installer
versions). Separately, this app records `TALKTOME_TESTED_VERSION` and compares
it to the connected server:

1. Prefer `appVersion` / `serverVersion` / `version` on
   `POST /api/v1/bridge/announce` when present.
2. Otherwise read `appVersion` from `GET /api/v1/health` when present (same
   field name as `/admin/status`).
3. Otherwise use optional `TALKTOME_SERVER_VERSION` when an operator already
   knows the server build (for example from the talktome admin status page).

If the server is strictly newer than `TALKTOME_TESTED_VERSION`, Settings shows
a warning and the bridge logs a warn line. Equal or older versions do not warn.
As of talktome v1.1.3, `/api/v1/health` still returns only `{ ok, serverStartedAt }`
and announce does not include `appVersion` (version is on admin status only), so
auto-detection stays quiet until the server exposes one of those fields—or until
`TALKTOME_SERVER_VERSION` is set. Bumping the version in the repo-root
`TALKTOME_TESTED_VERSION` file after re-verifying a newer release (picked up by
the next image build) suppresses the warning again.

Nuxt public runtime configuration is separate from the server setting: a
runtime browser override must use the `NUXT_PUBLIC_*` name. Changing only a
built image's environment does not rewrite its client bundle, so the explicit
public override is required to keep the UI gate aligned. Environment values
are read at app startup. After changing the global gate, recreate both
containers with:

```sh
docker compose up -d --force-recreate app baresip
```

Use the corresponding `-f compose.build-from-source.yaml` option for the
source-build deployment. Never create a public runtime variable for the token.

Never commit a real token. Supply credentials from the deployment platform's
secret manager or another protected runtime environment. Docker Compose
environment values can be visible through container inspection, so use a
platform-supported secret injection mechanism for production where possible.
Do not place the token in the bridge JSON, the baresip config, UI fields, logs,
screenshots, or support bundles.

### Security boundaries

- The app's dashboard, Socket.IO connection, command endpoints, and bridge
  configuration endpoints have no built-in user authentication. Restrict
  port 3000 with firewall rules or an authenticated TLS reverse proxy.
- Baresip `ctrl_tcp` has no authentication. Compose no longer publishes port
  4444 on the host; the app reaches `baresip:4444` on the Docker network.
  Other containers on that network can still reach it.
- Plain RTP is not encrypted. Keep media on a trusted network, private
  interconnect, or VPN.
- The bridge token is server-only. A matching bridge bearer token can assign
  and update user/feed endpoints on its own bridge; it is not a global
  administrator token and cannot administer another bridge. `api-key` mode
  has only the permissions granted to that key.
- The mapping JSON contains identifiers and device settings, not the token,
  but it can still affect call routing and should retain restrictive
  permissions.

For a short local ctrl_tcp diagnostic, use a temporary Compose override with
`127.0.0.1:4444:4444/tcp`, as shown in `README.docker.md`. Never publish it on
`0.0.0.0` or a non-loopback host address, and remove the override afterward.

## Provision talktome

1. Configure the talktome mediasoup worker's RTC/plain RTP port range and
   announced media address. Open that UDP range on the talktome server.
2. Leave `TALKTOME_BRIDGE_ID` unset unless you need to pin a specific id. On
   first start the app generates a UUID and stores it in
   `talktome-bridge.identity.json` on the config volume.
3. Store a talktome API key (or a bridge token) securely for the app service.
4. In baresipui → Settings → TalkToMe Bridge, tick **Expose to TalkToMe** for
   each SIP account that should reach talktome, and give it a device name.
   The account's audio devices become `mediasoup,<key>`; the bridge announces
   `<name> (SIP → Talktome)` and `<name> (Talktome → SIP)`.
5. In talktome Admin → Users (or Feeds) → Bridge, for each talktome user or
   feed that a SIP channel should represent:
   - select this bridge;
   - input device `<name> (SIP → Talktome)` and **Ch 1**, **Ch 2** or
     **Ch 1/2 (stereo)**;
   - for users, output device `<name> (Talktome → SIP)` and the channel(s)
     the SIP caller should hear it on (normally the same as the input);
   - the talk trigger (`Audio level`, `Always on`, `External API /
     Companion`), its talk targets and threshold, levels and test tone.
6. Optionally map GPIOs in baresipui (see below).

Example — one stereo codec feeding two conferences:

| talktome user | Input | Output | Trigger | Targets |
|---|---|---|---|---|
| `SIP-Ch1` | Studio (SIP → Talktome) Ch 1 | Studio (Talktome → SIP) Ch 1 | Always on | Regie |
| `SIP-Ch2` | Studio (SIP → Talktome) Ch 2 | Studio (Talktome → SIP) Ch 2 | Audio level | Technik |

The codec's left channel then talks into *Regie* and hears *Regie* on the
left; its right channel talks into *Technik* and hears *Technik* on the right.
A port never plays another port of the same SIP account, so a codec whose two
channels share a conference does not hear itself.

### Migrating from baresipui configs before version 2

Older releases chose the talktome user, target and PTT mode in baresipui and
wrote them into talktome. On the first start the app converts
`/config/talktome-bridge.json` to version 2: the account stays exposed with
its key, mix and bitrate; an external PTT GPI becomes a GPIO input rule for
the same talktome user, the tally GPOs become GPIO output rules. The talktome
endpoints are not touched: in talktome Admin, change their input/output from
the old single device **Baresip SIP to TalkToMe / TalkToMe to Baresip SIP** to
the new SIP account device and channel. Until then baresipui logs a warning
and lists those ports under the account overview.

## Two independent UDP ranges

Do not use one range as the value for the other. They live on different hosts
and serve different sockets.

### talktome server: `RTC_PORT_RANGE`

This is the mediasoup worker's global `rtcMinPort` through `rtcMaxPort` range.
It is shared by browser clients, bridges, conferences, and other transports
on the talktome server. talktome's plain send and consumer transports listen
or originate there. Configure the server's public/routable `announcedIp` and
allow this range through the talktome host firewall.

The baresip module sends its producer RTP to ports from this server range. The
value is configured on the talktome host and is not inherited by baresipui.

### baresip side: bridge receive range

The module owns fixed local sockets from:

```text
mediasoup_bridge_rtp_ports    40000-40199
mediasoup_bridge_bind_addr    0.0.0.0
```

These values are present in `baresip/config/config`, but are inert until the
module is dynamically loaded. Both compose files publish the identical,
inclusive range:

```yaml
- "40000-40199:40000-40199/udp"
```

The range is separate from baresip's SIP media range
`10000-10500/udp`; both mappings are required.

The module allocates even receive ports. The default 40000-40199 range
therefore provides 100 receive socket slots. Each consumed remote audio
producer uses exactly one receive port/socket because RTCP is muxed; allocation
is per producer, not per account or SIP call. Account transmit sockets always
use kernel-assigned ephemeral ports and never consume this receive pool.
Estimate peak receive demand as:

```text
sum of remote producers consumed by all active bridged accounts
```

Leave headroom for conference joins and overlapping calls. If changing the
client range, change the module configuration and both sides of the compose
port mapping together. Publishing a larger range than the module uses does
not increase module capacity.

## NAT and comedia

Both plain-RTP directions use comedia and RTCP mux, but only incoming
conference audio needs a published fixed port:

1. For each remote producer, the module binds a fixed receive port from
   40000-40199.
2. It sends three RTCP receiver-report probes 15 ms apart from that same
   socket to the talktome consumer transport.
3. talktome learns the observed source address and port.
4. talktome sends return RTP to the latched address and port.

The account producer uses one kernel-assigned ephemeral UDP port. Its three
handshake probes and all subsequent RTP leave through that same socket. This
egress socket is reported in TX statistics but is not counted in the bridge
receive pool.

Docker publishes each host port to the same container port so that the
observed port and bound receive port remain aligned. The Docker host firewall
must permit UDP 40000-40199 from the talktome server. If the Docker host is
behind another NAT, create a matching one-to-one UDP forwarding rule and set
`TALKTOME_MEDIA_ANNOUNCE_IP` to an address reachable from talktome.

This is the address of **baresip** (where mediasoup_bridge listens for return
RTP), as seen from the talktome server — not talktome's own media/announced
IP. When both stacks share a Docker network, use the **baresip container IP**
(or a DNS name that resolves to it on that network). Do not use the `app`
container IP unless RTP is terminated there.

Do not set the media announce value to `0.0.0.0`, a Docker container address,
or an unroutable private address unless talktome is on that same routed
network. Carrier-grade NAT and symmetric NAT can rewrite the probe source
port and break the return path. Prefer a public/static address, routed private
link, or VPN. When both systems sit behind the same NAT, verify hairpin NAT or
route them directly over an internal network.

On the talktome side, `announcedIp` must likewise be reachable by the Docker
host. A correct baresip receive mapping does not fix an incorrect mediasoup
server announcement.

## Per-account configuration and UI

Per exposed SIP account baresipui keeps only:

- `enabled` — exposed to talktome; its audio devices are `mediasoup,<key>`;
- `key` — module context key and device id stem (`baresip:<key>:in|out`),
  generated from the SIP user when the account is first exposed. It is not
  editable in the UI: talktome Admin assignments refer to it;
- `label` — device name shown in talktome Admin;
- `mixLocalCallers` and `bitrateBps` (per channel; a stereo lane uses twice);
- `gpio.inputs` and `gpio.outputs` — external trigger and tally rules;
- the previous audio devices, restored when the account is no longer exposed.

The UI lists every SIP account with its exposure switch. For an exposed
account it shows the talktome ports using its devices (channels, trigger,
targets, test tone, live/receiving state and problems) read-only, and edits
the GPIO rules and the local mix. Exposing an account or changing its key
needs the account to be idle (HTTP 409 otherwise); GPIO rules, name and mix
apply immediately.

The file has this shape:

```json
{
  "version": 2,
  "accounts": {
    "sip:studio@example.invalid": {
      "enabled": true,
      "key": "studio",
      "label": "Studio codec",
      "mixLocalCallers": true,
      "bitrateBps": 64000,
      "gpio": {
        "inputs": [
          { "gpi": 1, "port": "user-41", "action": "ptt-tap-lock", "talkTo": { "kind": "reply" } },
          { "gpi": 2, "port": "user-42", "action": "ptt",
            "talkTo": { "kind": "targets", "targets": [{ "type": "conference", "id": 7 }] } }
        ],
        "outputs": [
          { "gpo": 1, "port": "user-41" }
        ]
      },
      "previousAudioSource": "alsa,default",
      "previousAudioPlayer": "alsa,default"
    }
  }
}
```

Prefer the UI/API over editing this file while the app is running. Writes are
validated, serialized, atomically replaced, and stored with restrictive file
permissions.

### Headless hosts without ALSA

The shared `baresip/config/config` keeps ALSA enabled for normal studio
deployments (`audio_*` defaults and `module alsa.so`). On a mediasoup-only
host with no sound card, leave mapped accounts on `mediasoup,<key>` and
**comment out the ALSA driver module** in the mounted baresip config so
incoming-call alert tones cannot open `alsa,default`:

```text
# Audio driver Modules
#module                  alsa.so
```

Restart baresip after changing the module line. Do not commit that change if
other deployments still need ALSA. With `alsa.so` loaded and no card present,
baresip logs errors such as `could not open auplay device 'default'` when the
menu tries to play ring/alert tones.

Inside the patched core, each source/player allocation appends a lowercase
64-character SHA-256 token derived from the complete SIP Call-ID. The raw
Call-ID is never embedded in a device string or passed to the module. The
module requires the exact `<key>|<hex-token>` form and rejects account-key-only,
malformed, or oversized identities, so valid long or hostile Call-IDs cannot
alter device parsing.

## Talk modes, GPIO, tally and multiple callers

Every talktome user port has its own producer, which starts paused. The
port's talk state is the union of its talk sources; each source names whom
it talks to:

- **Always on** (talktome trigger): talks to the port's talk group whenever
  its session is up.
- **Audio level** (talktome trigger): talks to the talk group while the
  port's channel level (after the Admin input gain) is at or above the Admin
  threshold; it releases 300 ms after the level drops. The module checks the
  threshold every 20 ms (`ms_lane_vad`, event `MS_TX_VAD`) so talk opens
  right as speech starts; with an older module the bridge falls back to the
  200 ms level telemetry. Producer resume and talk-state are sent together.
  The account's **pre-roll** (`prerollMs`, default 100, 0–500 in 20 ms
  steps) delays the lane's transmit audio (`ms_lane_preroll`) while the
  trigger sees the live signal, so the speech that happened while talktome
  opened the talk is still sent; the release then waits at least the
  pre-roll plus 150 ms. Only Audio level lanes get a pre-roll.
- **External API / Companion**: talktome's `api-talk-command` and the remote
  panel press, release and lock towards the target they name, or Reply. A
  Companion release that talktome marks `tapToLock` (the user's *Tap to lock*
  setting) latches instead of releasing.
- **GPIO input rules** (baresipui), only for ports in talktome's **External
  API / Companion** mode — in Audio level and Always on the audio triggers,
  and GPIO rules for such a port are inactive. A GPI of the SIP device, sent
  as DTMF, keys one port:
  - `ptt` — talk while held;
  - `ptt-tap-lock` — talk while held; a tap shorter than 400 ms latches,
    the next press releases;
  - `latch` — every press toggles;
  - talk to the selected users/conferences (`targets`, one or more, picked
    from the port's talktome target list in a searchable dialog) or answer
    the last caller (`reply`).
  A held GPI ends with the call that held it; switching the port away from
  External drops its GPIO talk and latches.

A GPIO rule always names its own targets or Reply; it does not use the
port's talk group from talktome Admin. **talktome delivers talk to a
conference only when the bridge user is a member of it** — through the talk
targets of an Audio level / Always on trigger in Admin, or in the talktome
Matrix — and silently drops the other conferences of a multi-target press
(users are always reached). The target dialog marks the conferences the port
is surely a member of; give the others a Matrix membership. The port status
shows the last caller (*Reply → …*) as talktome reported it; Reply has
nothing to talk to until someone has called the port.

Lock state is reported as `lockActive` in talk-state. If a producer remains
paused, SIP audio can be healthy while the conference hears nothing.

**GPIO output rules** (tally) send a GPO as DTMF into every call of the
account while someone talks to the port: talktome reports it addressed (the
user directly, or a conference it is in) or its return streams carry audio.
A new or changed rule gets the current state at once. GPO and GPI indices are
1 through 6; confirm that the SIP device uses the same DTMF GPIO mapping and
that telephone-event works.

With `mixLocalCallers=true`, concurrent SIP callers on one account form a
party line: they are mixed into the account's stereo frame (each port takes
its channel(s) from it) and hear the talktome return plus the other local
callers, minus themselves. With `false`, local callers still reach talktome
but hear only the talktome return.

## Module lanes

Per SIP account the module has one context (`key`); per talktome port one
**lane** inside it, named by the port id (`user-41`, `feed-3`). A lane takes
channel 1, channel 2 or both from the account's interleaved stereo frame and
encodes them with its own Opus encoder (mono or stereo) into its own
plain-RTP producer. Received streams are bound to a lane at reservation and
mixed onto its output channels; a mono output gets a downmix on that channel
and silence on the other. All lanes share the account's mixer clock.

```text
ms_ctx_open <key>
ms_ctx_config <key> party-line|isolated <defaultBitrate>
ms_lane_open <key> <lane> <inL> <inR> <outL> <outR> [bitrate]   # 0 0 = none
ms_lane_close <key> <lane>
ms_bridge_tx <key> <lane> <ip> <port> <pt> <ssrc>
ms_bridge_tx_mute <key> <lane> on|off
ms_lane_gain <key> <lane> <permille 0..100000>
ms_lane_tone <key> <lane> 0|400|1000
ms_lane_vad <key> <lane> <thresholdDb>|off       # 20 ms audio-level trigger
ms_lane_preroll <key> <lane> <ms 0..500>          # transmit delay (pre-roll)
ms_src_reserve <key> <lane> <sourceId>          # sourceId = <lane>/<producerId>
ms_bridge_addsrc <key> <sourceId> <ip> <port> <pt> [ssrc]
ms_src_gain <key> <sourceId> <permille>
ms_bridge_delsrc <key> <sourceId>
ms_bridge_stat <key>
```

Telemetry events carry the lane: `MS_TX_ACTIVE {key,lane,active,muted,dbfs}`,
`MS_RX_LEVEL {key,lane,producerId,…}`, `MS_RX_ACTIVE {key,lane,active}`.
A context holds at most 8 lanes. The module logs
`mediasoup_bridge: lanes supported` when it loads; an older module image
fails `ms_lane_open` and the port reports the error.

## Remote panel and receive levels

talktome's remote panel (Admin → Users → Panel, talktome v1.5.12 and newer)
controls a bridge user like any other user. The bridge applies and confirms
each change; an unanswered command fails in the panel after 5 s.

- **Target volume and mute:** the level of the bridge's conference, of a
  direct call from a user, or of a feed.
- **Conference members:** per-member level and listen on/off inside the
  conference. The panel lists members only when the talktome server includes
  them for bridge targets.
- **Talk:** press, lock and stop drive the same talk sources as Companion's
  `api-talk-command`, for the named target or Reply.
- Audio devices and the production are configured in talktome Admin, so the
  bridge rejects those panel changes.

Each received stream plays at the target volume times the speaker's member
level times the port's output gain, silent when any of them is muted; without
a saved state talktome's default of 0.9 applies. The app sets it with:

```text
ms_src_gain <key> <lane>/<producerId> <permille 0..100000>
```

The gain is set before a new consumer is resumed, so a muted member is never
heard. `ms_bridge_stat` reports `gainPermille` per source; `levelDbfs` is
measured before the gain, like talktome's incoming meters. With an older
baresip image that lacks `ms_src_gain`, the app logs the error and streams
keep playing at full level. Companion's `api-target-audio-command`
(`volume-up`, `volume-down`, `mute-toggle`) uses the same states.

### Port gain and mute

talktome Admin stores a gain (-40 to +40 dB) and mute per bridge port
(`audioLevels.input` and, for user ports, `audioLevels.output`) and a test
tone. The bridge applies them per lane: the input level scales the port's
channel(s) before Opus encoding (`ms_lane_gain`), the test tone (400 or
1000 Hz, about -18 dBFS) replaces the input (`ms_lane_tone`), the output level
is folded into each received stream's `ms_src_gain`. Gains saturate instead of
wrapping. Changes arrive with the next config poll (2 s). Input noise
suppression of the official client is not applied.

### Bridge version

The bridge also announces its own release (`APP_VERSION`, the image tag) as
`clientVersion`; talktome shows it on the Admin status page next to the bridge.

## Failure isolation

A talktome failure must not terminate or reject a SIP call:

- An unmapped or disabled account keeps its normal audio devices.
- API authentication, SSE/poll, provisioning, RTP handshake, and consumer
  errors are reported as bridge status/log errors.
- When TalkToMe loses a control session (for example after a container
  restart) and returns session-not-found / HTTP 404 on heartbeat or event
  traffic, the agent tears down the stale bridge resources and recreates a
  session while the SIP call stays up. Transient non-404 API errors stay
  `degraded` and keep the existing session for retry.
- On a mapped account, other failed bridge resources are torn down without
  ending the SIP call. Bridge audio may be silent; changing the account back
  to a normal audio device requires disabling/removing its mapping and
  restarting baresip.
- Port exhaustion rejects only the new bridge source and emits
  `MS_CTX_ERROR` with `port-range-exhausted`.

Choose valid previous/default audio devices for bridged accounts so a fallback
does not produce unexpected dead air.

## Disabling and hard-off

The global flag is a startup hard gate, not an account migration. A false
startup performs zero bridge configuration or network work and deliberately
does not restore `audio_source` or `audio_player` for mapped accounts.

If previous audio devices must be restored during a planned disable:

1. Hang up calls on mapped accounts.
2. While the global bridge is still enabled, soft-disable or remove every
   mapping in the UI. This operation writes each recorded previous audio
   device, or the configured `TALKTOME_DEFAULT_AUDIO_SOURCE` /
   `TALKTOME_DEFAULT_AUDIO_PLAYER`, back to the account file. If the UI reports
   an HTTP 409 active-call conflict, hang up the remaining calls and retry.
3. Set `TALKTOME_BRIDGE_ENABLED=false`; Compose derives the public UI gate from
   it.
4. Recreate both services:

   ```sh
   docker compose up -d --force-recreate app baresip
   ```

   For the source-build deployment, include
   `-f compose.build-from-source.yaml`.

The non-secret flag on the baresip service exists only to make Compose detect
the change. Baresip does not load the module from that environment value, and
the module remains absent from its static configuration. Recreating baresip
ends the old process and removes any dynamically loaded module; the restarted
process plus the false app startup is therefore hard-off.

For an immediate hard-off, the mapping soft-disable step may be skipped before
setting the flag false and recreating both services. In that case the bridge is
still fully off after the baresip restart, but mapped audio-device values are
not restored. Do not use `rmmod` as a shortcut; the patched core rejects
`rmmod mediasoup_bridge[.so]` as restart-required.

## Verification checklist

Before carrying production traffic:

1. Confirm the image contains `mediasoup_bridge.so`.
2. Confirm `TALKTOME_BRIDGE_ENABLED` resolves to `false` in the ordinary
   deployment.
3. Enable the feature with all required app environment values and confirm
   the app dynamically loads the module.
4. Confirm no `mediasoup_bridge.so` module line exists in the baresip config.
5. Confirm both UDP ranges are allowed on their respective hosts.
6. Confirm the account is exposed and talktome Admin shows its ports on this
   bridge without *Device missing*, in state *Waiting for SIP call*.
7. Establish a SIP call and verify caller-to-conference audio per port (the
   port's input meter in talktome Admin follows its channel), or
   caller-to-feed audio immediately for feeds.
8. For user ports, verify conference-to-caller audio on the configured
   output channel and increasing RX packet counters.
9. Verify each talk mode in use, GPIO rules (hold, tap to lock, latch) and
   the tally outputs.
10. Test an unexposed SIP account and an unreachable talktome server to
    confirm SIP failure isolation.
11. Run a multi-caller party-line test if an account permits concurrent calls.

The module command `ms_bridge_stat <key>` reports `mixMode`,
`mixLocalCallers`, the lanes with their channels, transmit counters and
levels, the pre-roll, receive sources with their lane, levels,
`activeFrames` (decoded frames above -60 dBFS: audio actually heard),
jitter-buffer information, and receive-port usage. While an account has a
call, the app returns the same statistics at
`GET /api/talktome-bridge/stats?account=<sip uri>`. `ports.inUse` and
`ports.capacity` cover remote receive sockets only; `ports.txConsumesPool` is
`false`. Use the app's existing correlated ctrl_tcp command path or bridge
diagnostics rather than opening ctrl_tcp to an untrusted network.

## Troubleshooting

### The bridge UI is absent or no API calls occur

- Check both `TALKTOME_BRIDGE_ENABLED` and
  `NUXT_PUBLIC_TALKTOME_BRIDGE_ENABLED`; Compose should derive both from the
  same value and the default is deliberately `false`.
- The accepted enable value is `true`; avoid ambiguous values such as `1`.
- After changing the global flag, run
  `docker compose up -d --force-recreate app baresip`.
- Confirm all connection values and secrets exist only on `app`. The non-secret
  global gate also appears on `baresip` only as its Compose recreation marker.

### Dynamic module loading fails

- Confirm the running image contains `mediasoup_bridge.so`; an older published
  image may predate the module.
- Confirm the image was built from one of the patched source Dockerfiles.
  Building only the module against an upstream/package core is unsupported.
- Confirm there is no stale static module line.
- Confirm both module parameters are present and the range is valid.
- Check that another process has not bound the even ports in 40000-40199.
- Inspect the module with `ldd` inside the container and verify that its Opus
  dependency resolves.

### Announce, config, or endpoint provisioning fails

- HTTP 401/403 usually means a missing, expired, or insufficiently scoped
  credential. Rotate it without writing it to logs.
- Confirm `TALKTOME_BASE_URL` is the service base, uses HTTP(S), and contains
  no credentials, query, or fragment.
- Admin Status shows **Bridge Instances → Stale** when talktome has not
  received `/status` (or announce) within 15 s. This agent reports every 3 s;
  check app logs for HTTP failures and that only one process owns the bridge
  ID.
- **Device missing** means a user/feed uses a device id this bridge does not
  announce: the account is not exposed (or its key changed), or the endpoint
  still uses the old single `baresip-sip-tx`/`baresip-sip-rx` device. Select
  the SIP account device in talktome Admin.
- A port listed with *Input and output must use the same SIP account* mixes
  devices of two accounts; one port serves one SIP account.

### Conference hears no caller audio

- For user mappings, confirm PTT is live; user producers begin paused. Feed
  mappings stream continuously while the SIP call is up.
- Check TX packet/error counters with `ms_bridge_stat`.
- Verify the talktome server's `RTC_PORT_RANGE`, host firewall, mediasoup
  `announcedIp`, and Docker-host route to that address. Hostnames that do not
  resolve from the baresip container previously failed as
  `module: invalid-tx-endpoint`; the agent now resolves them first and reports
  a clearer DNS error.
- Confirm the payload type and SSRC come from the server response rather than
  a hardcoded value.

### Caller hears no conference audio

- Confirm UDP 40000-40199 is published and allowed on the Docker host.
- Verify the module range exactly matches the compose container range.
- Check `TALKTOME_MEDIA_ANNOUNCE_IP`, upstream NAT forwarding, hairpin routing,
  and source-port preservation.
- Check RX packet/invalid/decode counters. No packets indicates routing or
  handshake trouble; rising invalid counts suggests wrong source, payload
  type, or SSRC.
- Confirm the consumer is resumed only after the module reserves its port and
  sends the comedia probe.

### Incoming calls try to open `alsa,default`

On hosts without a sound card, an incoming SIP call can log:

```text
alsa: could not open auplay device 'default'
play: could not start auplay alsa/default
```

That path is the menu ringtone / alert tone using the global `audio_alert`
device, not mediasoup call media. Comment out the ALSA module in the mounted
baresip config (see [Headless hosts without ALSA](#headless-hosts-without-alsa)):

```text
# Audio driver Modules
#module                  alsa.so
```

Then restart baresip. If ALSA errors continue **after** the call is accepted,
the account is not on a mediasoup device yet — enable the mapping in the UI so
`audio_source` / `audio_player` become `mediasoup,<key>`.

### Sources fail as conferences grow

- Look for `port-range-exhausted`.
- Compare `ports.inUse` and `ports.capacity` in `ms_bridge_stat`.
- Count remote producers across every active mapped account. Transmit sockets
  are ephemeral and do not consume these slots.
- Enlarge the module range and compose mapping together, restart baresip, and
  adjust the host firewall.

### PTT or tally does not change

- For Audio level, compare the port's input meter in talktome Admin with its
  threshold; the meter follows the port's channel, not the whole call.
- For GPIO rules and tally, verify SIP telephone-event/DTMF and the 1-6
  indices, and that the rule names the port id talktome uses (`user-<id>`).
- A Reply rule does nothing until someone has called the port; the port then
  shows *No talk target*.
- Check event transport status. SSE may fall back to polling; neither path
  should remain disconnected.

### Emergency disable

Set the global gate to false and force-recreate both `app` and `baresip` as
shown in [Disabling and hard-off](#disabling-and-hard-off). That restart removes
the dynamically loaded module and establishes hard-off. If previous audio
devices must be restored, soft-disable the mappings while the bridge is still
enabled before changing the global gate; false startup does not restore them.
