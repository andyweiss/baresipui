# Talktome Bridge — User Guide

The Talktome Bridge connects SIP calls handled by baresip to the
[Talktome](https://github.com/thepoison606/talktome) intercom. A codec, a
phone or any SIP device that calls one of your baresip accounts becomes one or
two Talktome users: it talks into Talktome conferences and hears them back.

```text
 SIP device ──SIP/RTP──▶ baresip account ──▶ Bridge ──plain RTP──▶ Talktome
 (codec, phone)          "Studio codec"         Ch 1 ──▶ user "Studio L" ──▶ conference "Control room"
                                                Ch 2 ──▶ user "Studio R" ──▶ conference "Engineering"
```

This guide covers day-to-day setup and use. Network planning, environment
variables and the module protocol are in the
[technical reference](mediasoup-bridge.md).

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [1. Enable the bridge](#1-enable-the-bridge)
- [2. Expose a SIP account](#2-expose-a-sip-account)
- [3. Assign users and feeds in Talktome Admin](#3-assign-users-and-feeds-in-talktome-admin)
- [4. Talk modes](#4-talk-modes)
- [5. External triggers (GPIO)](#5-external-triggers-gpio)
- [6. Tally outputs](#6-tally-outputs)
- [7. Reading the status](#7-reading-the-status)
- [Constraints](#constraints)
- [When do changes take effect?](#when-do-changes-take-effect)
- [Upgrading from an earlier version](#upgrading-from-an-earlier-version)
- [Troubleshooting](#troubleshooting)

## How it works

**Talktome Admin decides the routing.** baresipui exposes each chosen SIP
account to Talktome as a bridge device with two channels:

| Device in Talktome | Direction |
|---|---|
| `<name> (SIP → Talktome)` | what the SIP caller sends, into Talktome |
| `<name> (Talktome → SIP)` | what Talktome sends back to the SIP caller |

In Talktome Admin you assign a Talktome **user** (talk and listen) or **feed**
(send only) to that device and pick **Ch 1**, **Ch 2** or **Ch 1/2 (stereo)**,
exactly as for the official Talktome Bridge app. The talk mode, talk targets,
levels and test tone are set there too.

What stays in baresipui is what Talktome cannot know:

- which SIP accounts are exposed,
- the **external triggers**: GPIs of the SIP device that make a port talk,
- the **tally**: GPOs that signal when someone talks to a port,
- the local mix when several SIP callers share one account.

The bridge never changes anything in Talktome. It announces its devices,
follows the Talktome configuration and reports the state of each port back to
Talktome Admin.

## Requirements

- Talktome **v1.6** or newer (tested with v1.6.14), reachable over HTTPS.
- A Talktome API (Companion) key for the bridge.
- One Talktome user or feed per SIP channel you want to use:
  - one user for a mono call,
  - two users for the two channels of a stereo codec.
- UDP connectivity between the Talktome server and the baresip host for the
  plain RTP ranges. See [Two independent UDP ranges](mediasoup-bridge.md#two-independent-udp-ranges).
- To split Ch 1 and Ch 2: Opus with `opus_stereo yes` in baresip and a remote
  device that really sends stereo. A mono call reaches both channels with the
  same audio.

## 1. Enable the bridge

Set these values for the `app` service, for example in `.env` next to the
compose file:

```dotenv
TALKTOME_BRIDGE_ENABLED=true
TALKTOME_BASE_URL=https://talktome.example.com
TALKTOME_BRIDGE_TOKEN=<Talktome API key>
TALKTOME_MEDIA_ANNOUNCE_IP=<address of the baresip host as seen by Talktome>
TALKTOME_BRIDGE_NAME=Studio bridge
```

Then recreate both containers:

```sh
docker compose up -d --force-recreate app baresip
```

Settings → **TalkToMe Bridge** now shows the bridge as *Connected*. In
Talktome Admin → Status the bridge appears under *Bridge Instances*.

## 2. Expose a SIP account

In baresipui → Settings → **TalkToMe Bridge** every SIP account is listed.

1. Tick **Expose to TalkToMe** on the account.
2. Open **Device and local mix** and give it a recognisable **device name**,
   for example the name of the codec. This is the name you will pick in
   Talktome Admin.
3. Click **Save**.

The account must have no active call while you expose it or stop exposing it.
No baresip restart is needed: the account's audio is switched to the bridge
on the fly.

![SIP account exposed to Talktome, with its Talktome ports, GPIO rules and tally](../screenshots/talktome-bridge-account.png)

## 3. Assign users and feeds in Talktome Admin

In Talktome Admin → **Users** (or **Feeds**) → **Bridge**, for each Talktome
user that should represent a SIP channel:

1. Select this bridge.
2. **Input device:** `<name> (SIP → Talktome)` and the channel:
   **Ch 1**, **Ch 2** or **Ch 1/2 (stereo)**.
3. **Output device:** `<name> (Talktome → SIP)` and the channel the caller
   should hear this user's conferences on. Normally this is the same channel
   as the input. Feeds have no output.
4. **Talk trigger, targets and threshold.** See [Talk modes](#4-talk-modes).
5. Optionally levels and a test tone.

Within two seconds the bridge picks up the change. The account card in
baresipui lists the port with its channels and trigger.

### Example: one stereo codec, two conferences

| Talktome user | Input | Output | Trigger | Targets |
|---|---|---|---|---|
| Studio L | Studio codec (SIP → Talktome) **Ch 1** | Studio codec (Talktome → SIP) **Ch 1** | Audio level | Control room |
| Studio R | Studio codec (SIP → Talktome) **Ch 2** | Studio codec (Talktome → SIP) **Ch 2** | External API / Companion | — (GPIO) |

The codec's left channel talks into *Control room* whenever there is audio
and hears *Control room* on the left. The right channel talks only when a GPI
is pressed and hears the conferences *Studio R* is a member of, on the right.
A port never hears the other channel of its own SIP account, so the codec
does not hear itself.

## 4. Talk modes

The talk mode is chosen per user in Talktome Admin. It decides what makes a
port talk:

| Talktome mode | Talks when | Talks to | GPIO rules |
|---|---|---|---|
| **Audio level** | the channel's level is above the Admin threshold; releases 300 ms after it drops | the targets set in Admin | ignored |
| **Always on** | always, while a call is up | the targets set in Admin | ignored |
| **External API / Companion** | a GPI, Companion or the Talktome remote panel presses | the target of the press | **active** |

The audio level is checked every 20 ms on the port's own channel, after the
input gain set in Admin. Ch 1 and Ch 2 of one call trigger independently.

### Pre-roll: keeping the first words

When the level crosses the threshold, Talktome still has to open the talk:
resume the port's producer, route it, and set up the stream at every
listener. Whatever is said during that time would be lost. To keep it, ports
in **Audio level** mode send their audio a little late: the trigger listens to
the live signal, while the audio goes out from a short buffer. When talk
opens, the first syllable is still in the buffer and reaches the listeners.

Set the buffer per SIP account under **Device and local mix → Audio-level
pre-roll** (default 100 ms, off to 500 ms):

- It has to cover the time Talktome needs to open the talk. Measured on a
  local network: from the second talk of a call on, nothing is lost even
  without pre-roll; the first talk of a call, when every listener sets up
  its stream, loses up to about 100 ms without pre-roll and up to about
  60 ms with 100 ms. 140–200 ms keeps the first talk complete too. Over a
  WAN or the internet, raise it if the first words are still clipped.
- It is also extra delay: listeners hear an Audio level port that much later
  for as long as it talks. Keep it as short as works.
- Talk stays open at least the pre-roll plus 150 ms after the level drops,
  so the end of a sentence is not cut either.
- Always on and External ports need no pre-roll and get none.

Companion and the Talktome remote panel can press, release and lock talk in
every mode. If the user has *Tap to lock* enabled in Talktome, a short
Companion press latches.

## 5. External triggers (GPIO)

Many codecs send their GPIs as DTMF over the SIP call. baresipui maps a GPI
to a Talktome port.

Under **GPIO inputs (external trigger)** on the account card:

1. Click **+ Add input**.
2. Pick the **GPI** (1–6) and the Talktome **port**.
3. Pick the **action**:

   | Action | Behaviour |
   |---|---|
   | Talk while held | talks while the GPI is closed |
   | Hold to talk, tap to lock | talks while held; a tap shorter than 0.4 s latches, the next press releases |
   | Toggle on each press | every press switches talk on or off |

4. Click the **talk to** field and choose the targets in the dialog:
   - type to search conferences and users;
   - select one or more targets, or **Reply to last caller**;
   - confirm with **Apply**.
5. Click **Save**.

![Target dialog with search, Reply and conferences and users](../screenshots/talktome-bridge-targets.png)

The dialog marks conferences the port is surely a member of. Read the
[constraints](#constraints) before relying on conference targets.

## 6. Tally outputs

Under **GPIO outputs (tally)** a GPO can follow a port: it is **on while
someone talks to the port**, either directly or through a conference it hears.
The GPO is sent to the SIP device as DTMF.

Add an output, pick the GPO (1–6) and the user port, and save. A new rule
takes the current state immediately.

## 7. Reading the status

Each port on the account card shows its state, as Talktome Admin shows it for
its own clients:

| Display | Meaning |
|---|---|
| **Connected** | session to Talktome is up, the SIP call is running |
| ● **Talking → Control room** (violet, pulsing) | the port talks to these targets; a lock icon means latched |
| **Streaming** | a feed sends to Talktome |
| **Receiving** | someone talks to the port |
| **Reply → Operator** | last caller of the port; what a Reply GPI talks to |
| Yellow text | a warning, for example *No talk target* |
| Red text | a configuration problem, for example a port using devices of two SIP accounts |

Talktome Admin shows the same port as *Connected*, *Waiting for SIP call* or
*Error*, with input and output meters.

## Constraints

### GPIO

- **External mode only.** A GPIO rule keys a port only while the port is set
  to *External API / Companion* in Talktome. In *Audio level* and *Always on*
  the audio triggers alone. The rule is then shown as **inactive**. Switching
  a port away from External ends any held or latched GPIO talk.
- **Conference targets need membership.** Talktome delivers talk to a
  conference only when the user is a member of it. A user in External mode is
  a member of no conference by itself, so **add the user to every conference
  its GPIOs should reach in the Talktome Matrix**. Conferences without
  membership are dropped silently by Talktome, also when several targets are
  selected; the bridge cannot detect this. Users as targets always work.
  The same membership also decides which conferences the port hears.
- **Reply needs a caller.** *Reply to last caller* talks to whoever last
  talked to the port. After a restart of the app the bridge knows no caller
  until someone talks to the port again; the port then shows *No talk target*.
- **Six GPIs and six GPOs per call**, carried as DTMF (GPIO *n* off/on =
  digit `2n−2` / `2n−1` of `0123456789*#`). The SIP device must use the same
  mapping and support telephone-events.
- **One rule per GPI.** A GPI keys one port. Two ports need two GPIs.
- A GPI pressed by one caller is released when that call ends.

### Channels and accounts

- One port uses one SIP account: input and output must be devices of the same
  account.
- A SIP account offers two channels. Ch 1/2 is one stereo port; Ch 1 and Ch 2
  can be two ports.
- Up to 8 Talktome ports per SIP account.
- Several SIP callers on one account share its channels. They hear each other
  unless *Concurrent SIP callers hear each other* is off.

### Talktome

- The bridge does not apply the input noise suppression option of the
  official bridge app.
- The device key that links an exposed account to its Talktome assignments is
  created when the account is first exposed and cannot be changed in the UI.

## When do changes take effect?

| Change | Where | Restart needed | Takes effect |
|---|---|---|---|
| Device or channel of a user/feed | Talktome Admin | no | within 2 s; the port's session is rebuilt |
| Talk mode, targets, threshold | Talktome Admin | no | live |
| Levels, test tone | Talktome Admin | no | live |
| GPIO rules, device name, local mix | baresipui | no | on Save |
| Expose / stop exposing an account | baresipui | no | on Save, account must be idle |
| Opus bitrate | baresipui | no | next call |
| Audio-level pre-roll | baresipui | no | on Save |

## Upgrading from an earlier version

Earlier versions chose the Talktome user, target and PTT mode in baresipui and
wrote them into Talktome, using one device called *Baresip SIP to TalkToMe*.
After upgrading:

- Your exposed accounts are kept. An external PTT GPI becomes a GPIO input rule
  for the same Talktome user; the "conference active" tally GPO becomes a tally
  output.
- In Talktome Admin, change the input and output of each bridge user from the
  old *Baresip SIP* devices to the new SIP account device and channel. Until
  then baresipui lists these ports with a warning.
- Check the talk mode in Talktome Admin. GPIO rules work only in External
  mode.

## Troubleshooting

**The port does not appear on the account card.**
In Talktome Admin, check that the user is assigned to this bridge and uses a
device of this account (`… (SIP → Talktome)` / `… (Talktome → SIP)`). Check
that the account is exposed.

**Talktome shows "Device missing".**
The user uses a device this bridge does not announce: the account is not
exposed, or it still uses the old *Baresip SIP* device.

**The GPI does nothing.**
- Is the port in External mode in Talktome? Otherwise the rule is shown as
  inactive.
- Do the targets include conferences the user is not a member of? Add it in
  the Matrix.
- Does the SIP device send the GPI as DTMF with the same digits?

**Only some of several targets are reached.**
Talktome drops conferences the user is not a member of. See
[Constraints](#gpio).

**The first words are cut off in Audio level mode.**
Raise the [pre-roll](#pre-roll-keeping-the-first-words) of the account. If
quiet first syllables do not trigger at all, lower the threshold in Talktome
Admin or raise the input gain of the port.

**Reply does nothing.**
The status shows no *Reply →* yet: nobody has talked to the port since the app
started.

**The caller hears the conference on the wrong channel.**
Check the output channel of the user in Talktome Admin and that the call is
negotiated in stereo.

More in the [technical reference](mediasoup-bridge.md#troubleshooting).
