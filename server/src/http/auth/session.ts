// Sessions of the operator (spec RNF1; plan 006, RQ-3, D-3). The session id is 32 random bytes,
// sent only in an HttpOnly, SameSite=Strict cookie; the database keeps its SHA-256. A session ends
// after 12 hours without use, 7 days after the login, on logout, or when FACTORY_OWNER changes.

import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from '../../db/pool.ts';

export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** last_seen_at is written at most this often (one write per minute, not per request). */
const TOUCH_MS = 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface Operator {
  githubId: number;
  login: string;
  expiresAt: Date;
}

/** The cookie names: __Host- (Secure, Path=/, no Domain) when the interface is served over HTTPS. */
export function cookieNames(secure: boolean): { session: string; oauth: string } {
  return secure
    ? { session: '__Host-factory_session', oauth: '__Host-factory_oauth' }
    : { session: 'factory_session', oauth: 'factory_oauth' };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function cookie(name: string, value: string, o: { secure: boolean; maxAgeSeconds: number; sameSite: 'Strict' | 'Lax' }): string {
  return [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${o.sameSite}`,
    `Max-Age=${o.maxAgeSeconds}`,
    ...(o.secure ? ['Secure'] : []),
  ].join('; ');
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export async function createSession(pool: Pick<Pool, 'query'>, githubId: number): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken();
  const r = await pool.query<{ expires_at: Date }>(
    `INSERT INTO sessions (id_hash, github_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3)) RETURNING expires_at`,
    [tokenHash(token), githubId, SESSION_MAX_MS / 1000],
  );
  return { token, expiresAt: r.rows[0]?.expires_at as Date };
}

/** The operator of a session cookie, or undefined (unknown, expired, idle or another owner). */
export async function sessionOperator(pool: Pick<Pool, 'query'>, token: string | undefined, owner: string): Promise<Operator | undefined> {
  if (!token || !TOKEN.test(token)) return undefined;
  const r = await pool.query<{ github_id: string; login: string; expires_at: Date; stale: boolean }>(
    `SELECT s.github_id, i.login, s.expires_at, s.last_seen_at < now() - make_interval(secs => $3) AS stale
       FROM sessions s JOIN operator_identity i ON i.github_id = s.github_id
      WHERE s.id_hash = $1 AND s.expires_at > now() AND s.last_seen_at > now() - make_interval(secs => $2) AND i.login = $4`,
    [tokenHash(token), SESSION_IDLE_MS / 1000, TOUCH_MS / 1000, owner.toLowerCase()],
  );
  const row = r.rows[0];
  if (!row) return undefined;
  if (row.stale) await pool.query('UPDATE sessions SET last_seen_at = now() WHERE id_hash = $1', [tokenHash(token)]);
  return { githubId: Number(row.github_id), login: row.login, expiresAt: row.expires_at };
}

export async function deleteSession(pool: Pick<Pool, 'query'>, token: string | undefined): Promise<void> {
  if (!token || !TOKEN.test(token)) return;
  await pool.query('DELETE FROM sessions WHERE id_hash = $1', [tokenHash(token)]);
}

/** Expired sessions, OAuth states and old login failures (retention job). */
export async function purgeAuth(pool: Pick<Pool, 'query'>): Promise<number> {
  let n = 0;
  n +=
    (
      await pool.query(`DELETE FROM sessions WHERE expires_at < now() OR last_seen_at < now() - make_interval(secs => $1)`, [
        SESSION_IDLE_MS / 1000,
      ])
    ).rowCount ?? 0;
  n += (await pool.query(`DELETE FROM oauth_states WHERE created_at < now() - interval '1 hour'`)).rowCount ?? 0;
  n += (await pool.query(`DELETE FROM login_failures WHERE at < now() - interval '1 day'`)).rowCount ?? 0;
  return n;
}
