# Ink Brawl

Cyberpunk free-for-all ink arena, up to 8 players per room. No dependencies: Node 18+ only.

## Run it on your computer
    node server.js
Open http://localhost:3000. Other devices on your Wi-Fi can use http://YOUR-COMPUTER-IP:3000.

## Put it online (gives you a link to send)
**Render (free):**
1. Put this folder in a new GitHub repo.
2. On render.com choose New > Blueprint (or New > Web Service), pick the repo. The included `render.yaml` sets everything up.
3. When it finishes you get a URL like https://ink-brawl.onrender.com. Send that to friends.
   Free services sleep after ~15 minutes idle, so the first load can take about 30 seconds.

**Railway / Fly.io / any Node host:** deploy this folder, start command `node server.js`. It reads the `PORT` environment variable.

## Playing
- Everyone who opens the same link joins the same lobby ("main").
- Private lobbies: add `?room=friday` to the link, e.g. https://your-site/?room=friday. Max 8 players per room.
- Press Ready. The round starts (3 second countdown) when everyone in the room is ready.
- "Copy invite link" in the top bar copies the current room's link.

## Files
- `server.js` serves the page and relays player state over WebSocket (`/ws`). Rooms live in memory, nothing is stored.
- `public/index.html` is the whole game.
