import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createHash } from 'node:crypto';

// Same Firebase project as the What's Her Mood app. The project id is public config.
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'whats-her-mood';
const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'));

const h20 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 20);

// Verified emails (Google sign-in) map to one id per email, so the host can add someone by email.
// Unverified email/password accounts are keyed by their Firebase uid, so nobody can claim another person's email.
export const idForEmail = (email) => h20('g:' + String(email).trim().toLowerCase());

export async function getUser(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m) return null;
  try {
    const { payload } = await jwtVerify(m[1], JWKS, { issuer: `https://securetoken.google.com/${PROJECT_ID}`, audience: PROJECT_ID });
    if (!payload.sub) return null;
    const email = String(payload.email || '').toLowerCase();
    const verified = !!(email && payload.email_verified);
    return { id: verified ? idForEmail(email) : h20('u:' + payload.sub), email, verified, name: payload.name || '' };
  } catch {
    return null;
  }
}
