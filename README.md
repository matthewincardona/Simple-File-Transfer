# Drop Tray

Browser-based, peer-to-peer transfer of text, images and files between your own devices (for example, your PC and a remote desktop). Content goes directly from browser to browser over WebRTC data channels. The Node server only creates sessions and relays the connection handshake. It never sees, stores or relays the content.

## Run it

Requires Node 18 or later. There are no dependencies to install.

```powershell
node server.js
```

Open the URL it prints on both devices.

| Variable       | Default                                     | Purpose                                                        |
|----------------|---------------------------------------------|----------------------------------------------------------------|
| `PORT`         | `8080`                                      | HTTP port                                                      |
| `HOST`         | `0.0.0.0`                                   | Interface to listen on                                         |
| `TRUST_PROXY`  | off                                         | Set to `1` behind a load balancer or reverse proxy (see below) |
| `ICE_SERVERS`  | `[{"urls":"stun:stun.l.google.com:19302"}]` | JSON list of WebRTC STUN/TURN servers                          |

## Sessions

1. On the first device, choose **Start a new session**. The server shows a random 3-word passphrase, for example `maple river otter`. Use the regenerate icon for a different one; reloading the page also gives a new one. Press **Start session**.
2. On the other device, choose **Join a session** and type the same three words. Case and separators don't matter: `Maple-River-Otter` works.
3. The passphrase stays visible in the header, with a copy icon, so more devices can join later. **Leave session** returns to the start screen.

How it works on the server:

- Each session is isolated: devices only see and connect to devices in the same session.
- New sessions can only use a passphrase the server generated and issued within the last hour, so nobody can create a session with a guessable phrase of their own.
- Wrong passphrases are rate limited to 10 attempts per IP address per 15 minutes.
- A session is removed 24 hours after the last device disconnects. Sessions live in server memory, so restarting the server ends all of them, but items already in open tabs are unaffected.
- Passphrases are 3 words from a list of 886 (about 29 bits). That's fine for short-lived sessions with rate limiting. For more strength, raise `PASSPHRASE_WORDS` in `server.js` to 4.

## Using it

- **Text** and **Files** start small, side by side. Whichever gets content expands, and the other becomes a slim bar below it; click the bar to switch.
- **Paste** (Ctrl+V) anywhere: text goes to the text box, and a copied image or screenshot is added to the files.
- **Drag and drop** files anywhere on the window, or use **Choose files**.
- One **Send** button sends everything; it stays grayed out until there's something to send. Ctrl+Enter in the text box also sends.
- The **Shared items** screen lists everything in the session. Text has Copy, images have a preview, Copy image and Download, and files have Download. **Delete** removes an item from every connected device.
- Name each device in the header ("This device") so you can tell them apart.

## How retention works (no server storage)

- Items exist only in the memory of the open browser tabs.
- When a device connects, its peers send it anything it's missing. If you reload a tab, it gets everything back as long as another tab in the session still holds a copy.
- Items are removed from every tab 24 hours after they were created.
- **If every tab holding an item is closed, the item is gone.** The page warns you before you close a tab that has items and no connected peers.

## Deploying to the cloud

- Put it behind HTTPS (most hosts' load balancers do this). Then set `TRUST_PROXY=1` so rate limiting uses the real client IP from `X-Forwarded-For`, and the session cookie is marked `Secure`.
- Only enable `TRUST_PROXY` when a proxy you control sits in front. Otherwise, clients can forge the header to dodge rate limiting.
- Run a single instance: sessions are held in memory, so multiple instances wouldn't share them.
- The proxy must not buffer Server-Sent Events (`/api/events`). The server sends `X-Accel-Buffering: no` for nginx.
- Devices on different networks may need a TURN server to connect, for example:
  `$env:ICE_SERVERS='[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]'`

## Files

- `server.js`: static files, session create/join with an HttpOnly cookie and rate limiting, and SSE plus POST signaling scoped to each session.
- `words.js`: the passphrase word list.
- `public/app.js`: start screen, WebRTC mesh, chunked transfer with backpressure, sync, expiry, and UI.
- `public/index.html`, `public/style.css`: the pages.
