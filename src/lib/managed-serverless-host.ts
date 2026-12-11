/**
 * Vercel and Netlify (and `netlify dev`) — not Docker/Amvera standalone images.
 */
export function isManagedServerlessHost(): boolean {
  if (process.env.VERCEL === "1") return true;
  if (process.env.NETLIFY === "true") return true;
  if (process.env.NETLIFY_DEV === "true") return true;
  return false;
}