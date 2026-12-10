# Secret Santa box

One shared link. Everyone drops their name into the box from their own phone, the host shuffles and opens the box, and each person unfolds their own chit and burns it.

- `index.html`: the whole frontend (no build step)
- `api/game.js`: one Vercel serverless function, state in Upstash Redis

## Deploy on Vercel
1. Import this repo on vercel.com (framework preset: Other, no build settings needed).
2. In the project, open **Storage** and connect **Upstash Redis** (free tier). It adds the `KV_REST_API_URL` / `KV_REST_API_TOKEN` env vars.
3. Redeploy, open the link, and tap **I'm the host** before sharing it.

## Privacy
Each phone keeps a random secret token. The server stores only a hash of it, shuffles server-side (nobody draws themselves), and returns a chit only to the token that owns it. Burning deletes the chit from Redis.
