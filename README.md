# Flint Sync

> [!WARNING]
> **This is an early version and comes without any guarantee.** It may contain mistakes that damage or delete notes. You use it at your own risk.
>
> - Keep a separate backup of your vault, and try the plugin on a copy first.
> - The encryption uses well-known methods (AES-256-GCM and Argon2id), but no independent expert has reviewed this plugin.
> - The server runs in your own Cloudflare account. You are responsible for that account and for any costs there.
> - Flint Sync is not made or endorsed by Obsidian or Cloudflare.

Keeps an Obsidian vault the same on all your devices, through a server of your own. Notes and files are encrypted on your device before they are sent, so nobody else can read them, including Cloudflare, where the server runs.

- **Your own server.** The plugin creates it in your Cloudflare account in a few minutes. The free plan is enough.
- **Fast.** Changes reach your other open devices within seconds.
- **Careful.** Nothing is written to your vault before it has arrived whole and passed its check. Versions that were replaced or deleted stay in a recovery folder for 30 days.
- **Also in a browser.** Your server has a website, [Flint](https://github.com/teimuri/flint-notes), where you can read and edit the same notes.

## Install

Flint Sync is not in Obsidian's plugin store yet. The plugin BRAT installs it and keeps it up to date:

1. In Obsidian, open **Settings > Community plugins > Browse**. Install and enable **BRAT**.
2. In the settings of BRAT, press **Add beta plugin** and enter `teimuri/flint-sync`.
3. Under **Community plugins**, enable **Flint Sync**.

## Set it up

Turn off Obsidian Sync, iCloud and any other sync for the vault first. Two at the same time get in each other's way.

**On your first device,** a computer is easiest:

1. Open the settings of Flint Sync and press **Create my server**.
2. Make a free Cloudflare account if you have none. Flint uses all 10 databases of the free plan, so use an account that has none yet.
3. Choose whether to store files in R2. It is faster and has room for 9.5 GB, but Cloudflare asks for a payment card. Without it, there is room for about 4 GB.
4. Press **Open the key page**. On Cloudflare, press **Continue to summary**, **Create Token** and **Copy**. Paste the key into the plugin.
5. Choose a Master Password and **download the recovery key**. If you lose both, nobody can open your notes on the server.

**On your other devices,** install the plugin and connect with the address of your server and your Master Password. **Show address** in the settings shows the address and a code to scan with a phone.

## Good to know

- If a note was changed on two devices, the newer version is used. The other one goes to the recovery folder, where the settings list it.
- If a file gets damaged on the server, your vault keeps its good copy. A device that still has exactly the same version repairs the server by itself. Otherwise the plugin asks you after a minute.
- When many files disappear at once, the plugin asks before it deletes them elsewhere.
- It does not sync `.obsidian` (settings, themes and plugins), other hidden files, and files over 100 MB.
- The settings say when a newer version of your server is ready. **Update** installs it, and your notes are not touched.
- The address of your server has a random code in it, so nobody finds it by guessing. **Get a new address** in the settings replaces it. Your notes stay where they are, and your other devices only need the new address.
- **Storage** in the settings shows what takes up space on your server and in your vault, finds the largest files, equal files and files that no note uses, and empties the Trash. Nothing is deleted before you say so.
- On a computer, everything goes through the proxy of your system if there is one. A proxy that asks for a password does not work.

## What it connects to

| Service | When | Why |
| --- | --- | --- |
| Your own server, `…workers.dev` | While syncing | To send and receive your encrypted notes and files |
| `api.cloudflare.com` | When you create or update your server | To build it in your account |
| `raw.githubusercontent.com` | When you create a server, and while the settings of the plugin are open | To get the newest version of the server. Its signature is checked |

You need a Cloudflare account. The Cloudflare key goes only to Cloudflare and is forgotten afterwards, unless you turn on **Remember this key**. There is no telemetry and there are no ads. Like any web server, Cloudflare sees your IP address, and when and how much you sync.

## Build it yourself

```bash
npm install
npm run build
```

This makes `main.js`. `plugin` holds the plugin. `src` and `shared` hold the parts it has in common with [Flint](https://github.com/teimuri/flint-notes), where the server and the tests are.

## License

MIT. `main.js` contains [fflate](https://github.com/101arrowz/fflate) and [hash-wasm](https://github.com/Daninet/hash-wasm), see [THIRD-PARTY.md](THIRD-PARTY.md).
