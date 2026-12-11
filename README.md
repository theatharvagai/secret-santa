# Secret Santa box

One shared link. Everyone drops their name into the box from their own phone, the host shuffles and opens the box, and each person unfolds their own chit and burns it.

- `index.html`: the whole frontend (no build step)
- `api/game.js`: one Vercel serverless function, state in Upstash Redis

## Deploy on Vercel
1. Import this repo on vercel.com (framework preset: Other, no build step).
2. **Storage** → connect **Upstash Redis** (free). It adds `KV_REST_API_URL` / `KV_REST_API_TOKEN`.
3. Sign-in uses Firebase Auth from the `whats-her-mood` project (Google + email/password, same as that app).
   In Firebase console → Authentication → Settings → **Authorized domains**, add the Vercel domain.
4. Open the site, sign in, tap **I'm the host** before sharing. (Optional: set `HOST_EMAIL` to pin the host.)

## How it works
- `firebase.js` is a local bundle of the Firebase Auth SDK (v13.4.0), so there's no CDN dependency.
- Each request carries a Firebase ID token; `lib/auth.js` verifies it against Google's public keys.
- Google accounts are keyed by verified email (so the host can add people by email); unverified email/password accounts are keyed by uid, so nobody can claim someone else's email.
- The shuffle runs on the server (uniform derangement, nobody draws themselves) and a chit is only sent to its signed-in owner. Burning deletes it.
