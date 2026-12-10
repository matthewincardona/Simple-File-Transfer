# Drop Tray (storage version)

Share text, images and files between your own devices (for example, your PC and a remote desktop). Everything goes through one always-available shared space: items are uploaded to Cloudflare R2, show up on every open page within a second, and are deleted 24 hours after they were added. Cloudflare Access controls who can get in.

This is the `r2-storage` branch. The `main` branch has the peer-to-peer (WebRTC) version, which stores nothing but needs a direct connection between devices.

## How it's built

- **Pages** (`public/`) are served as Workers static assets.
- **Worker** (`src/worker.js`) handles `/api/*`: listing, uploading, downloading and deleting items. It checks the Cloudflare Access token on every API request (`src/access.js`).
- **R2 bucket** `drop-tray-items` holds each item's content under `items/<id>`.
- **Hub** (`src/hub.js`) is one Durable Object (SQLite) holding the item list. Open pages ask it for changes with HTTP long-polling: a request waits up to 25 seconds and returns as soon as something changes. That works on networks that hold back WebSocket traffic. It sets an alarm for when the oldest item turns 24 hours old and then deletes expired items from R2 and the list, along with any stray content in the bucket older than 24 hours.

## Run locally

Requires Node 22.12 or later.

```powershell
npm install
npm run dev
```

Open http://localhost:8787. `wrangler dev` simulates R2 and the Durable Object locally, and skips the Access check on localhost.

## Deploy to Cloudflare

1. Sign in and create the bucket (once):

   ```powershell
   npx wrangler login
   ```

   ```powershell
   npx wrangler r2 bucket create drop-tray-items
   ```

2. Deploy. This creates a Worker named `simple-file-transfer-r2`, separate from the peer-to-peer one, and prints its `*.workers.dev` URL:

   ```powershell
   npm run deploy
   ```

3. Set up Cloudflare Access (Zero Trust → Access → Applications → Add a self-hosted application) for the hostname you'll use, with a policy allowing only you. Then turn on Access for the `workers.dev` address too, or turn that address off (Workers & Pages → simple-file-transfer-r2 → Settings → Domains & Routes), so it can't be used to get around Access.

4. Tell the Worker how to check Access tokens. From the Access application's overview, copy the **Application Audience (AUD) tag**; your team domain is shown under Zero Trust → Settings (for example `yourteam.cloudflareaccess.com`). Then:

   ```powershell
   npx wrangler secret put ACCESS_TEAM_DOMAIN
   ```

   ```powershell
   npx wrangler secret put ACCESS_AUD
   ```

Until both are set, the deployed API refuses every request ("This site is not set up yet"), so nothing is exposed while you set up Access.

Optionally, add a lifecycle rule to the bucket that deletes objects after 1 day (R2 → drop-tray-items → Settings → Object lifecycle rules) as a second safety net. The Hub already deletes items on time.

## Using it

- **Text** and **Files** start small, side by side. Whichever gets content expands, and the other becomes a slim bar below it; click the bar to switch.
- **Paste** (Ctrl+V) anywhere: text goes to the text box, and a copied image or screenshot is added to the files.
- **Drag and drop** files anywhere on the window, or use **Choose files**.
- One **Send** button uploads everything; it stays grayed out until there's something to send. Ctrl+Enter in the text box also sends. Uploads show progress in **Shared items**.
- **Shared items** lists everything shared in the last 24 hours, from any device. Text has Copy, images have a preview and Copy image, and everything has Download. **Delete** removes an item for everyone.
- Name each device in the header ("This device"); items show which device they came from.

## Limits

- Files up to 100 MB each (Cloudflare's request size limit on the Free and Pro plans). Text up to 1 MB.
- Items are deleted 24 hours after they were added. Anyone who gets past Access can see, download and delete everything in the space.
- R2 bills for storage and operations beyond its free tier; with items deleted after a day, storage stays small.

## Files

- `wrangler.jsonc`: Worker, static assets, R2 bucket and Durable Object configuration.
- `src/worker.js`: API routes and the Access requirement.
- `src/access.js`: Cloudflare Access token check.
- `src/hub.js`: the Durable Object holding the item list, change notifications and 24-hour cleanup.
- `src/util.js`: shared helpers.
- `public/`: the pages (`index.html`, `style.css`, `app.js`) and `_headers` for security headers.
