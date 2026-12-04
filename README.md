# The Big Chug

Pari-mutuel betting board for The Big Chug, hosted on Cloudflare (Worker with static assets).

- `public/` is the website: `index.html` plus the centaur pictures in `public/faces/`.
- `functions/api/[[path]].js` is the betting server. It stores bets and the race in a Cloudflare D1 database.
- `src/index.js` is the Worker entry: `/api/*` goes to the betting server, everything else to `public/`.
- `wrangler.jsonc` is the Cloudflare settings file: Worker name, the `public` folder, and the D1 database (`DB`).

## Cloudflare setup

- `wrangler.jsonc` must hold the real `database_id` of the `big-chug` D1 database.
- Add a **Secret** named `BOOKIE_PASSWORD` under the Worker's Settings → Variables and secrets.

The database tables and the starting field of racers are created automatically on the first visit.
Every change committed to GitHub redeploys the site automatically.
