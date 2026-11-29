# Baresip UI

Baresipui is a containerized broserbased UI for the baresip codec it is primary for controlling multiple accounts on one instance.

See details here: [Readme Docker](https://github.com/andyweiss/baresipui/new/main?filename=README.md#:~:text=README.-,docker,-.md)

## Screenshots

### Accounts Dashboard
![Accounts](https://github.com/andyweiss/baresipui/blob/main/screenshots/Dashboard_v1.4.jpg)

### Talktome Bridge

The Talktome Bridge is a SIP-to-Talktome gateway that enables bidirectional SIP calls to be connected directly to the [Talktome](https://github.com/thepoison606/talktome) intercom.

Each exposed SIP account appears in Talktome Admin as a bridge device with channel 1 and 2. Which Talktome user or feed uses which channel, its talk mode (audio level, always on, external), talk targets, levels and test tone are set in Talktome Admin, like for the official Bridge client. Two users on Ch 1 and Ch 2 split a stereo SIP call into two conferences. baresipui keeps only the external trigger (GPI → talk) and tally (GPO) mapping and the local mix.

**[Talktome Bridge user guide](docs/talktome-bridge-guide.md)** — setup, talk modes, GPIO triggers, tally and constraints. Technical reference: [docs/mediasoup-bridge.md](docs/mediasoup-bridge.md).

![Talktome Bridge](screenshots/talktome-bridge-account.png)


### Contacts
![Contacts](https://github.com/andyweiss/baresipui/blob/main/screenshots/BaresipUI%20Contacts.png)


### Logs
![Logs](https://github.com/andyweiss/baresipui/blob/main/screenshots/BaresipUI%20Logs_2.jpg)
