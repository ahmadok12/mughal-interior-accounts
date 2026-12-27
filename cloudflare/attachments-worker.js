// Mughal Interior Accounts: saves and opens attachments in a PRIVATE Cloudflare R2 bucket.
//
// Paste this whole file into a Cloudflare Worker, then add an R2 bucket binding
// named ATTACHMENTS (the name MY_BUCKET from Cloudflare's sample also works).
// There are no secret keys in this file. Every request must carry the app user's sign-in, and
// Supabase is asked whether that user belongs to the business that owns the file.

const SUPABASE_URL = 'https://acjvusohdqkeuxtllgso.supabase.co';
const SUPABASE_KEY = 'sb_publishable_8Bmt7fllF6cVNrmt5iWtCg_l3vVNH05'; // public key, the same one the app uses
const ALLOWED_SITES = ['https://ahmadok12.github.io', 'https://mughal-interior-accounts.vercel.app'];
const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = { jpg: 'image/jpeg', pdf: 'application/pdf' };
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const FILE_PATH = new RegExp(`^/(${UUID})/${UUID}\\.(jpg|pdf)$`);

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_SITES.includes(origin) ? origin : ALLOWED_SITES[0],
      'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, apikey',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const reply = (status, message) => Response.json({ message }, { status, headers: cors });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const bucket = env.ATTACHMENTS || env.MY_BUCKET;
    const { pathname } = new URL(request.url);
    if (pathname === '/') return reply(200, bucket ? 'Attachments are connected to R2.' : 'The R2 bucket binding is missing.');
    if (!bucket) return reply(500, 'The R2 bucket binding is missing.');
    const match = FILE_PATH.exec(pathname);
    if (!match) return reply(404, 'File not found.');
    if (request.method !== 'GET' && request.method !== 'PUT') return reply(405, 'Not allowed.');

    const role = await memberRole(request.headers.get('Authorization'), match[1], env);
    if (role === undefined) return reply(503, 'Sign-in could not be checked. Please try again.');
    if (role === null) return reply(401, 'Please sign in again.');
    if (!role) return reply(403, 'This account cannot open this file.');
    const key = pathname.slice(1);

    if (request.method === 'GET') {
      const file = await bucket.get(key);
      if (!file) return reply(404, 'File not found.');
      return new Response(file.body, {
        headers: { ...cors, 'Content-Type': TYPES[match[2]], 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }

    if (!['owner', 'manager', 'staff'].includes(role)) return reply(403, 'This account cannot add files.');
    if (request.headers.get('Content-Type') !== TYPES[match[2]]) return reply(415, 'Attach a photo or a PDF file.');
    if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return reply(413, 'The file is too large. The limit is 10 MB.');
    const body = await request.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_BYTES) return reply(413, 'The file is too large. The limit is 10 MB.');
    // Saved files are never replaced. Sending the same file again after a weak connection is fine.
    if (!(await bucket.head(key)))
      await bucket.put(key, body, { httpMetadata: { contentType: TYPES[match[2]] } });
    return reply(200, 'Saved.');
  },
};

// The user's role in the business. '' = not a member, null = not signed in, undefined = could not check.
async function memberRole(authorization, businessId, env) {
  const token = /^Bearer (.+)$/.exec(authorization || '')?.[1];
  if (!token) return null;
  let userId;
  try {
    userId = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub;
  } catch {
    return null;
  }
  if (!new RegExp(`^${UUID}$`).test(userId || '')) return null;
  try {
    // Supabase checks the token itself and applies the database's own access rules.
    const response = await fetch(
      `${env.SUPABASE_URL || SUPABASE_URL}/rest/v1/business_members?select=role&business_id=eq.${businessId}&user_id=eq.${userId}&limit=1`,
      { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` } },
    );
    if (response.status === 401 || response.status === 403) return null;
    if (!response.ok) return undefined;
    return (await response.json())[0]?.role || '';
  } catch {
    return undefined;
  }
}
