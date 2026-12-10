# Drop Tray

Browser-based, peer-to-peer transfer of text, images and files between your own devices (for example, your PC and a remote desktop). Content goes directly from browser to browser over WebRTC data channels. Cloudflare Workers handle only sessions and the connection handshake, so content never reaches Cloudflare.

## How it's built

- **Pages** (`public/`) are served as Workers static assets.
- **Worker** (`src/worker.js`) handles `/api/*`: issuing passphrases, starting and joining sessions, and handing each device's WebSocket to its session.
- **Room** (`src/room.js`) is one Durable Object per session, addressed by a SHA-256 hash of the passphrase. It holds the session's sign-in tokens and relays WebRTC handshake messages between its devices over hibernatable WebSockets, so idle sessions cost nothing. It deletes itself 24 hours after the last device disconnects. Some company networks open a WebSocket but hold back its messages, or block it; a page that gets no greeting within 10 seconds (or whose WebSocket fails twice) switches to HTTP long-polling (`/api/poll`), and devices on either kind of connection see each other.
- **Registry** (`src/registry.js`) is one global Durable Object (SQLite). It tracks passphrases issued for new sessions and counts wrong-passphrase attempts per client IP.

## Run locally

Requires Node 22.12 or later.

```powershell
npm install
npm run dev
```

Open http://localhost:8787. `wrangler dev` runs the Worker and both Durable Objects locally.

## Deploy to Cloudflare

```powershell
npx wrangler login
npm run deploy
```

That deploys the Worker, the static pages and both Durable Objects, and prints the `*.workers.dev` URL. To use your own domain, add a custom domain to the `simple-file-transfer` Worker in the Cloudflare dashboard (Workers & Pages → simple-file-transfer → Settings → Domains & Routes).

If the repository is connected to Cloudflare Workers Builds, every push to `main` deploys automatically. The `name` in `wrangler.jsonc` must match the Worker's name in the dashboard.

Durable Objects with SQLite storage are available on the Workers Free plan.

### Optional: TURN for strict networks

Devices connect directly whenever they can, using Cloudflare's STUN server. Devices behind strict NATs or corporate firewalls may need a TURN relay to reach each other. To use Cloudflare Realtime TURN, create a TURN key in the dashboard (Realtime → TURN Server), then:

```powershell
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

Each device then gets short-lived TURN credentials when it opens the app. Alternatively, set a fixed list as a variable: `ICE_SERVERS = '[{"urls":"stun:stun.example.com:3478"}]'`.

## Sessions

1. On the first device, choose **Start a new session**. The session starts right away, and its random 3-word passphrase (for example `maple river otter`) pops up for 8 seconds, with a bar counting down. Close it early with **Got it**, Escape, or a click outside it.
2. On the other device, choose **Join a session** and type the same three words. Case and separators don't matter: `Maple-River-Otter` works.
3. The passphrase stays in the header, with a copy icon, so more devices can join later. **Leave session** returns to the start screen.

Security details:

- Each session is isolated: devices only see and connect to devices in the same session.
- New sessions can only use a passphrase the server generated within the last hour, so nobody can create a session with a guessable phrase of their own.
- Wrong passphrases are limited to 10 per client IP (`CF-Connecting-IP`) per 15 minutes.
- Passphrases are 3 words from a list of 886 (about 29 bits). That's fine for short-lived sessions with rate limiting. For more, raise `PASSPHRASE_WORDS` in `src/registry.js` to 4.
- The sign-in cookie is HttpOnly, SameSite=Strict, and Secure over HTTPS. Sign-in lasts 7 days, or until the session is deleted.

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

## Files

- `wrangler.jsonc`: Worker, static assets and Durable Object configuration.
- `src/worker.js`: API routes, cookies, ICE/TURN configuration.
- `src/room.js`: the per-session Durable Object (tokens, WebSocket signaling, idle cleanup).
- `src/registry.js`: the global Durable Object (issued passphrases, rate limits).
- `src/words.js`: the passphrase word list.
- `src/util.js`: shared helpers.
- `public/`: the pages (`index.html`, `style.css`, `app.js`) and `_headers` for security headers.
