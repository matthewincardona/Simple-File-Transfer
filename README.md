# Drop Tray

Browser-based, peer-to-peer transfer of text, images and files between your own devices (for example, your PC and a remote desktop). Content goes directly from browser to browser over WebRTC data channels. The Node server handles only the passphrase sign-in and the connection handshake. It never sees, stores or relays the content.

## Run it

Requires Node 18 or later. There are no dependencies to install.

```powershell
$env:PASSPHRASE = "choose-something-long"; node server.js
```

The server prints its local and network URLs, for example `http://192.168.1.20:8080`. Open that URL on both machines and sign in with the passphrase. If `PASSPHRASE` is not set, a random one is generated and printed at startup.

| Variable      | Default                                 | Purpose                                      |
|---------------|-----------------------------------------|----------------------------------------------|
| `PASSPHRASE`  | random, printed at startup              | Shared passphrase required to sign in        |
| `PORT`        | `8080`                                  | HTTP port                                    |
| `HOST`        | `0.0.0.0`                               | Interface to listen on                       |
| `ICE_SERVERS` | `[{"urls":"stun:stun.l.google.com:19302"}]` | JSON list of WebRTC STUN/TURN servers    |

## Using it

- **Paste** (Ctrl+V) anywhere on the page: copied text becomes a text item, and a copied image or screenshot becomes an image item.
- **Drag and drop** one or more files anywhere on the window, or use **Choose files**.
- **Type** into the text box and press **Send text** (or Ctrl+Enter).
- Each item shows who sent it, its size and the time left. Text has a Copy button. Images have a preview, Copy image and Download. Files have Download.
- **Delete** removes an item from every connected device.
- Name each device in the header ("This device") so you can tell them apart.

## How retention works (no server storage)

- Items exist only in the memory of the open browser tabs.
- When a device connects, it tells its peers which items it has, and they send it anything it is missing. If you reload the remote tab, it gets everything back from your PC tab, as long as at least one tab still holds a copy.
- Each item expires 24 hours after it was created and is then removed from every tab. Deletions are remembered for the same 24 hours so items don't come back on the next sync.
- **If every tab holding an item is closed, the item is gone.** The page warns you before you close a tab that has items and no connected peers.

## Network notes

- On the same LAN, devices connect directly. Across different networks, the default STUN server is usually enough. Strict NATs and corporate firewalls need a TURN server, for example:
  `$env:ICE_SERVERS='[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]'`
- Over plain `http://` on a LAN IP, browsers disable the async clipboard API. Copying text falls back to a legacy method, and "Copy image" is hidden. Serving over HTTPS (a reverse proxy, for example) enables both.
- Sign-in sessions and the device list are held in server memory, so restarting the server signs everyone out. Items in open tabs survive, because they never lived on the server.

## Files

- `server.js`: static file server, passphrase sign-in with an HttpOnly cookie and login rate limiting, and SSE plus POST signaling.
- `public/app.js`: WebRTC mesh, chunked transfer with backpressure, sync, expiry, and UI.
- `public/index.html`, `public/style.css`: the dashboard.
