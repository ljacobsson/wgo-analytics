import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { query, transaction, type TxQuery } from '../db';

/**
 * WGO's own authorization codes and tokens for AI assistants (MCP clients). The person is already signed in to the
 * dashboard when they approve an assistant on the consent page, so WGO issues the code right there (lib/mcpGrants.ts
 * consent) instead of sending them through a second sign-in.
 *
 * - Codes and tokens are 256 random bits, and only their SHA-256 is stored.
 * - A code works once, for a minute, for the client, redirect URI and PKCE challenge it was issued for.
 * - Refresh tokens are replaced on every use. Everything that came from one approval shares a `family`: using a code or
 *   a replaced refresh token again means someone else has a copy, so the whole family goes.
 * - Clients are public (PKCE, no secret).
 *
 * A token only says who it acts for and which client holds it. Whether that person approved the client, and still
 * exists, is checked on every MCP request (lib/mcp/http.ts).
 */

export const ACCESS_PREFIX = 'wgo_at_';
const REFRESH_PREFIX = 'wgo_rt_';
const CODE_PREFIX = 'wgo_ac_';

export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 3_600_000;
/** From its last use: each refresh starts it again. */
export const REFRESH_TTL_MS = 30 * 86_400_000;
/** A replaced refresh token still works this long: for parallel sessions sharing it, and answers that got lost. */
export const REFRESH_GRACE_MS = 60_000;

const secret = (prefix: string) => prefix + randomBytes(32).toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s);
const hashOf = (token: string) => sha256(token).digest('hex');

export const isOwnToken = (token: string) => token.startsWith(ACCESS_PREFIX) || token.startsWith(REFRESH_PREFIX);

/** Who a code or token acts for (`username`: in the Cognito user pool), which client holds it, and for which MCP URL. */
export interface TokenSubject { clientId: string; email: string; username: string; resource: string }
export interface IssuedTokens { accessToken: string; refreshToken: string; expiresIn: number }

interface CodeRow { client_id: string; email: string; username: string; resource: string; redirect_uri: string; challenge: string; family: string; expires_at: Date; used_at: Date | null }
interface TokenRow { client_id: string; email: string; username: string; resource: string; family: string; expires_at: Date; rotated_at: Date | null }

const subject = (r: CodeRow | TokenRow): TokenSubject => ({ clientId: r.client_id, email: r.email, username: r.username, resource: r.resource });

export async function issueCode(s: TokenSubject & { redirectUri: string; challenge: string }, now = new Date()): Promise<string> {
  const code = secret(CODE_PREFIX);
  await query(
    `INSERT INTO mcp_codes (hash, client_id, email, username, resource, redirect_uri, challenge, family, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [hashOf(code), s.clientId, s.email, s.username, s.resource, s.redirectUri, s.challenge, randomUUID(), new Date(now.getTime() + CODE_TTL_MS)],
  );
  return code;
}

async function issueTokens(q: TxQuery, s: TokenSubject, family: string, now: Date): Promise<IssuedTokens> {
  const accessToken = secret(ACCESS_PREFIX);
  const refreshToken = secret(REFRESH_PREFIX);
  for (const [token, kind, ttl] of [[accessToken, 'access', ACCESS_TTL_MS], [refreshToken, 'refresh', REFRESH_TTL_MS]] as const) {
    await q(
      `INSERT INTO mcp_tokens (hash, kind, family, client_id, email, username, resource, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [hashOf(token), kind, family, s.clientId, s.email, s.username, s.resource, new Date(now.getTime() + ttl)],
    );
  }
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000 };
}

/** The tokens for an authorization code, or null: unknown, expired, used, or not this client's, redirect URI's or verifier's. */
export async function exchangeCode(p: { code: string; clientId: string; redirectUri: string; verifier: string }, now = new Date()): Promise<IssuedTokens | null> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(p.verifier)) return null;
  const hash = hashOf(p.code);
  // null (not a throw) for a replayed code: the family's removal must be committed
  return transaction(async (q) => {
    const [row] = await q<CodeRow>('SELECT * FROM mcp_codes WHERE hash = $1', [hash]);
    if (!row || row.client_id !== p.clientId || row.redirect_uri !== p.redirectUri) return null;
    if (sha256(p.verifier).digest('base64url') !== row.challenge) return null;
    // `used_at IS NULL` decides between two exchanges at once: one of them changes no row
    const won = row.used_at ? [] : await q('UPDATE mcp_codes SET used_at = $2 WHERE hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING hash', [hash, now]);
    if (!won.length) {
      const [again] = await q<CodeRow>('SELECT * FROM mcp_codes WHERE hash = $1', [hash]);
      if (again?.used_at) await q('DELETE FROM mcp_tokens WHERE family = $1', [row.family]);
      return null;
    }
    return issueTokens(q, subject(row), row.family, now);
  });
}

/**
 * New tokens for a refresh token, or null: unknown, expired, another client's, no longer approved (`approved`), or
 * replaced longer ago than the grace period (then the whole family goes).
 */
export async function refresh(
  p: { refreshToken: string; clientId: string }, approved: (clientId: string, email: string) => Promise<boolean>, now = new Date(),
): Promise<IssuedTokens | null> {
  const hash = hashOf(p.refreshToken);
  const [seen] = await query<TokenRow>(`SELECT * FROM mcp_tokens WHERE hash = $1 AND kind = 'refresh'`, [hash]);
  if (!seen || seen.client_id !== p.clientId || !(await approved(seen.client_id, seen.email))) return null;
  return transaction(async (q) => {
    // always changes the row, so that a revocation (which deletes it) at the same moment conflicts with this
    const [row] = await q<TokenRow>(
      `UPDATE mcp_tokens SET rotated_at = COALESCE(rotated_at, $2) WHERE hash = $1 AND kind = 'refresh' AND expires_at > $2 RETURNING *`,
      [hash, now],
    );
    if (!row) return null;
    if (now.getTime() - row.rotated_at!.getTime() > REFRESH_GRACE_MS) {
      await q('DELETE FROM mcp_tokens WHERE family = $1', [row.family]);
      return null;
    }
    return issueTokens(q, subject(row), row.family, now);
  });
}

/** Who an access token acts for, or null when it's unknown, expired or revoked. */
export async function verifyAccessToken(token: string, now = new Date()): Promise<(TokenSubject & { expiresAt: Date }) | null> {
  const [row] = await query<TokenRow>(`SELECT * FROM mcp_tokens WHERE hash = $1 AND kind = 'access' AND expires_at > $2`, [hashOf(token), now]);
  return row ? { ...subject(row), expiresAt: row.expires_at } : null;
}

/** The client gives a token up (RFC 7009): everything from the same approval goes. Unknown tokens are fine. */
export async function revokeToken(token: string, clientId: string): Promise<void> {
  const [row] = await query<TokenRow>('SELECT * FROM mcp_tokens WHERE hash = $1 AND client_id = $2', [hashOf(token), clientId]);
  if (row) await query('DELETE FROM mcp_tokens WHERE family = $1', [row.family]);
}

/** Everything `email`'s approval of a client led to, including a code that wasn't exchanged yet. */
export async function deleteTokens(clientId: string, email: string): Promise<void> {
  await query('DELETE FROM mcp_codes WHERE client_id = $1 AND email = $2', [clientId, email]);
  await query('DELETE FROM mcp_tokens WHERE client_id = $1 AND email = $2', [clientId, email]);
}

/** Daily: expired codes and tokens. In batches, because a DSQL transaction changes at most 3,000 rows. */
export async function sweepExpired(now = new Date()): Promise<void> {
  for (const table of ['mcp_codes', 'mcp_tokens']) {
    for (;;) {
      const gone = await query(`DELETE FROM ${table} WHERE hash IN (SELECT hash FROM ${table} WHERE expires_at < $1 LIMIT 1000) RETURNING hash`, [now]);
      if (gone.length < 1000) break;
    }
  }
}
