import { nowISO, randomToken, sha256Hex, uid } from './utils.js';

const COOKIE_NAME = 'msc_session';
const SESSION_DAYS = 14;

export function cookieHeader(token, maxAge = SESSION_DAYS * 86400) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Secure; Max-Age=${maxAge}`;
}

export function clearCookieHeader() {
  return `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Secure; Max-Age=0`;
}

function parseCookies(request) {
  const raw = request.headers.get('Cookie') || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export async function createSession(db, user, request) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const userAgent = (request.headers.get('User-Agent') || '').slice(0, 240);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)')
    .bind(tokenHash, user.id, nowISO(), expiresAt, userAgent).run();
  return token;
}

export async function getCurrentUser(request, env) {
  const cookies = parseCookies(request);
  const auth = request.headers.get('Authorization') || '';
  const token = cookies[COOKIE_NAME] || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(`
    SELECT u.id, u.name, u.email, u.role, u.region, u.phone, u.status, u.created_at, s.expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).bind(tokenHash).first();
  if (!row) return null;
  if (row.status !== 'active' || new Date(row.expires_at).getTime() < Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  const { expires_at, ...user } = row;
  return user;
}

export async function destroySession(request, env) {
  const cookies = parseCookies(request);
  const auth = request.headers.get('Authorization') || '';
  const token = cookies[COOKIE_NAME] || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : '');
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  }
}

export function isAdmin(user) {
  return user?.role === 'admin';
}

export function canOperate(user) {
  return user?.role === 'admin' || user?.role === 'operator';
}
