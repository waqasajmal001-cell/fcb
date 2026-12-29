// Tournament sign-ups. The settings (team size, open/closed, closing date) are
// in tournament.json, which the page reads too. Routes, all under /api/:
//   POST   /api/register             a team signs up (public)
//   GET    /api/registrations        the sign-up list (needs the ADMIN_KEY password)
//   DELETE /api/registrations?id=1   removes one team (needs the password)
//   POST   /api/test-email           sends a test email (needs the password)
// The password is a secret named ADMIN_KEY, set in the Cloudflare dashboard.
//
// Each sign-up is also emailed to FCB when two more secrets are set:
//   RESEND_API_KEY  key from a free resend.com account
//   NOTIFY_EMAIL    the email address that account was made with. Without an
//                   own domain, Resend only delivers to that address.
// The free plan sends 100 emails a day. The list on /admin always has every team.
import { DurableObject } from 'cloudflare:workers';
import T from './tournament.json';

const HOUR = 36e5;
const SIGNUPS_PER_HOUR = 20;      // per connection; mobile networks share addresses, so keep this roomy
const WRONG_PASSWORDS_PER_HOUR = 10;
const MAX_BODY = 5000;

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const digits = s => String(s ?? '').replace(/\D/g, '');

// Sign-ups stop at the closing time, or when the tournament starts (both Pakistan time).
export const isOpen = (t, now = Date.now()) => t.open
  && [t.closes, t.starts].every(x => !x || now < Date.parse(`${x}:00+05:00`));

// Returns { team } when the sign-up is good, or { error, field } to show the player.
export function validate(body, t) {
  const bad = (field, error) => ({ field, error });
  if (!body || typeof body !== 'object') return bad('', 'The form was empty. Please try again.');
  const total = t.players + t.subs;
  const team = clean(body.team, 40);
  if (t.players > 1 && team.length < 2) return bad('team', 'Enter your team name.');
  const whatsapp = digits(body.whatsapp);
  if (whatsapp.length < 10 || whatsapp.length > 15) return bad('whatsapp', 'Enter a full WhatsApp number, like +92 300 1234567.');
  const list = Array.isArray(body.players) ? body.players.slice(0, total) : [];
  const players = [];
  for (let i = 0; i < total; i++) {
    const name = clean(list[i]?.name, 30), pubgId = digits(list[i]?.pubgId), sub = i >= t.players;
    if (sub && !name && !pubgId) continue;
    if (!name) return bad(`name${i}`, 'Enter the in-game name.');
    if (pubgId.length < 6 || pubgId.length > 12) return bad(`id${i}`, 'Enter the PUBG Mobile ID. It is a number of 6 to 12 digits.');
    if (players.some(p => p.pubgId === pubgId)) return bad(`id${i}`, 'This PUBG ID is already used for another player in your team.');
    players.push({ slot: i, name, pubgId, sub });
  }
  return { team: { team: team || players[0].name, whatsapp, players } };
}

export class Registrations extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.hits = new Map();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS teams (id INTEGER PRIMARY KEY AUTOINCREMENT, tournament TEXT NOT NULL,
      team TEXT NOT NULL COLLATE NOCASE, whatsapp TEXT NOT NULL, created TEXT NOT NULL, UNIQUE (tournament, team))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players (tournament TEXT NOT NULL, pubg_id TEXT NOT NULL, team_id INTEGER NOT NULL,
      slot INTEGER NOT NULL, name TEXT NOT NULL, sub INTEGER NOT NULL, PRIMARY KEY (tournament, pubg_id))`);
  }

  recent(key) {
    const now = Date.now();
    for (const [k, times] of this.hits) if (now - times[times.length - 1] > HOUR) this.hits.delete(k);
    return (this.hits.get(key) || []).filter(x => now - x < HOUR);
  }
  hit(key) { this.hits.set(key, [...this.recent(key), Date.now()]); }

  add(t, team, ip) {
    const key = 'signup:' + ip;
    if (this.recent(key).length >= SIGNUPS_PER_HOUR) return { status: 429, error: 'Too many sign-ups from this connection. Try again in an hour.' };
    const { sql } = this;
    if (sql.exec('SELECT COUNT(*) AS n FROM teams WHERE tournament = ?', t.id).one().n >= t.maxTeams) return { status: 409, error: 'Registration is full.' };
    for (const p of team.players) {
      if (sql.exec('SELECT 1 FROM players WHERE tournament = ? AND pubg_id = ?', t.id, p.pubgId).toArray().length)
        return { status: 409, field: `id${p.slot}`, error: 'This PUBG ID is already registered for this tournament.' };
    }
    if (sql.exec('SELECT 1 FROM teams WHERE tournament = ? AND team = ?', t.id, team.team).toArray().length)
      return { status: 409, field: t.players > 1 ? 'team' : 'name0', error: 'This name is already taken. Choose another one.' };
    const id = this.ctx.storage.transactionSync(() => {
      const row = sql.exec('INSERT INTO teams (tournament, team, whatsapp, created) VALUES (?, ?, ?, ?) RETURNING id',
        t.id, team.team, team.whatsapp, new Date().toISOString()).one();
      for (const p of team.players)
        sql.exec('INSERT INTO players (tournament, pubg_id, team_id, slot, name, sub) VALUES (?, ?, ?, ?, ?, ?)', t.id, p.pubgId, row.id, p.slot, p.name, p.sub ? 1 : 0);
      return row.id;
    });
    this.hit(key);
    return { status: 201, id };
  }

  list(tournament) {
    const teams = this.sql.exec('SELECT id, team, whatsapp, created FROM teams WHERE tournament = ? ORDER BY id', tournament).toArray();
    const players = this.sql.exec('SELECT team_id, name, pubg_id, sub FROM players WHERE tournament = ? ORDER BY slot', tournament).toArray();
    return teams.map(t => ({ ...t, players: players.filter(p => p.team_id === t.id).map(p => ({ name: p.name, pubgId: p.pubg_id, sub: !!p.sub })) }));
  }

  remove(id) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM players WHERE team_id = ?', id);
      this.sql.exec('DELETE FROM teams WHERE id = ?', id);
    });
  }

  passwordTries(ip, wrong) {
    if (wrong) this.hit('login:' + ip);
    return this.recent('login:' + ip).length < WRONG_PASSWORDS_PER_HOUR;
  }
}

export function signupEmail(t, team, listUrl) {
  const lines = team.players.map((p, i) => `${p.sub ? 'Sub' : `Player ${i + 1}`}: ${p.name} (PUBG ID ${p.pubgId})`);
  return {
    subject: `${t.title}: ${team.team} registered`,
    text: [`Team: ${team.team}`, `WhatsApp: ${team.whatsapp}`, '', ...lines, '', `All sign-ups: ${listUrl}`].join('\n')
  };
}

// Picks the address out of the secret, so quotes, spaces or a capital first
// letter from a phone keyboard do not make it differ from the Resend account's.
export const notifyAddress = env => ((env.NOTIFY_EMAIL || '').match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/) || [''])[0].toLowerCase();

// Returns '' when Resend accepted the email, or the reason it was not sent.
async function sendEmail(env, email) {
  // Trimmed because a pasted secret often ends with a space or a line break.
  const key = (env.RESEND_API_KEY || '').trim(), to = notifyAddress(env);
  const missing = [!key && 'RESEND_API_KEY', !to && 'NOTIFY_EMAIL'].filter(Boolean);
  if (missing.length) return `Missing or not valid in Cloudflare: ${missing.join(' and ')}.`;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      // Resend refuses requests without a user-agent, and Workers do not add one.
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': 'fcbgaming-signups/1.0' },
      body: JSON.stringify({ from: 'FCB sign-ups <onboarding@resend.dev>', to: [to], ...email })
    });
    if (r.ok) return '';
    const text = await r.text();
    let reason = text;
    try { reason = JSON.parse(text).message || text; } catch {}
    return `Resend refused it (${r.status}): ${clean(reason, 300)}`;
  } catch (e) { return `Could not reach Resend: ${e.message}`; }
}

// The team is already saved when this runs, so a failed email is only logged.
async function emailSignup(env, team, id, listUrl) {
  const error = await sendEmail(env, signupEmail(T, team, listUrl));
  if (error) console.error(`Sign-up ${id}: email not sent. ${error}`);
}

async function samePassword(a, b) {
  const h = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  return crypto.subtle.timingSafeEqual(x, y);
}

export async function handleRegistrations(request, env, ctx, url) {
  const store = env.REGISTRATIONS.get(env.REGISTRATIONS.idFromName('main'));
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const reply = (data, status = 200, headers = {}) => new Response(JSON.stringify(data),
    { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

  if (url.pathname === '/api/register') {
    // The GitHub Pages copy of the site posts here too, so other origins may send the form.
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return reply({ error: 'Use the form on the website.' }, 405, cors);
    if (!isOpen(T)) return reply({ error: 'Registration is closed.' }, 403, cors);
    const text = await request.text();
    if (text.length > MAX_BODY) return reply({ error: 'That is too long. Please shorten the names.' }, 413, cors);
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const { team, error, field } = validate(body, T);
    if (!team) return reply({ error, field }, 400, cors);
    // "website" is a field people never see. Only bots fill it in.
    if (body.website) return reply({ ok: true }, 201, cors);
    const { status, ...result } = await store.add(T, team, ip);
    if (status === 201) ctx.waitUntil(emailSignup(env, team, result.id, url.origin + '/admin'));
    return reply(result, status, cors);
  }

  if (!env.ADMIN_KEY) return reply({ error: 'No password is set yet. Add a secret named ADMIN_KEY in Cloudflare.' }, 503);
  if (!await store.passwordTries(ip, false)) return reply({ error: 'Too many wrong passwords. Try again in an hour.' }, 429);
  const given = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  // Browsers can only send plain characters in a header, so the page encodes the password.
  let password = '';
  try { password = decodeURIComponent(given); } catch {}
  if (!await samePassword(password, env.ADMIN_KEY)) {
    await store.passwordTries(ip, true);
    return reply({ error: 'Wrong password.' }, 401);
  }
  if (url.pathname === '/api/test-email') {
    if (request.method !== 'POST') return reply({ error: 'Not allowed.' }, 405);
    const error = await sendEmail(env, { subject: `${T.title}: test email`, text: `Sign-up emails are working. All sign-ups: ${url.origin}/admin` });
    const to = notifyAddress(env);
    return error ? reply({ error, to }, 502) : reply({ ok: true, to });
  }
  if (request.method === 'DELETE') {
    const id = Number(url.searchParams.get('id'));
    if (!Number.isInteger(id) || id < 1) return reply({ error: 'Unknown team.' }, 400);
    await store.remove(id);
  } else if (request.method !== 'GET') return reply({ error: 'Not allowed.' }, 405);
  return reply({ title: T.title, open: isOpen(T), teams: await store.list(T.id) });
}
