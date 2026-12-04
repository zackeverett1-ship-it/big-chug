# The Big Chug

Pari-mutuel betting board for The Big Chug, hosted on Cloudflare Pages.

- `public/` is the website: `index.html` plus the centaur pictures in `public/faces/`.
- `functions/api/[[path]].js` is the server piece. It stores bets and the race in a Cloudflare D1 database.

## Cloudflare settings

| Setting | Value |
|---|---|
| Framework preset | None |
| Build command | *(empty)* |
| Build output directory | `public` |
| D1 database binding | Variable name `DB`, pointing at the `big-chug` D1 database |
| Secret | `BOOKIE_PASSWORD` = the bookie password |

The database tables and the starting field of racers are created automatically on the first visit.

## Changing things

- **Racers:** sign in as the bookie on the site and use Bookie controls (add, scratch, remove).
- **Pictures:** add `public/faces/<id>-full.jpg` and list the id in `PICS` in `public/index.html`.
- **Password:** change `BOOKIE_PASSWORD` in Cloudflare, then redeploy.

Every change committed to GitHub redeploys the site automatically.
