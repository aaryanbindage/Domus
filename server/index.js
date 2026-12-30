import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, PORT, DEV, NATION, PUBLIC_URL } from './config.js';
import './db.js';
import { mailConfigured, verifyMail } from './mail.js';
import { seed, syncLaws, syncOffices } from './seed.js';
import { loadSession, csrf } from './auth.js';
import account, { secure } from './routes/account.js';
import guardian from './routes/guardian.js';
import offices from './routes/offices.js';
import gov from './routes/gov.js';
import wallet from './routes/wallet.js';
import market from './routes/market.js';
import forum from './routes/forum.js';
import admin from './routes/admin.js';
import dm from './routes/dm.js';
import { SERVER_PUBLIC_PEM, SERVER_KEY_FINGERPRINT } from './security.js';
import * as chain from './chain.js';

seed();
syncOffices(); // before the laws, which refer to the departments it adds
syncLaws();

const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "img-src 'self' data: blob:", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com", "script-src 'self'", "connect-src 'self'", "media-src 'self' blob:",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; '));
  next();
});

app.use(express.json({ limit: '200kb' }));
app.get('/vendor/ethers.js', (_req, res) => res.sendFile(path.join(ROOT, 'node_modules', 'ethers', 'dist', 'ethers.min.js')));
app.use(loadSession);
// Read-only and safe for other origins' tools, so it sits before the CSRF guard.
app.post('/api/chain/rpc', async (req, res) => {
  try { res.json({ jsonrpc: '2.0', id: req.body?.id ?? null, result: await chain.rpc(String(req.body?.method), req.body?.params || []) }); }
  catch (e) {
    // JSON-RPC errors (such as a reverted eth_call) are answered normally, with the revert data, so tools can decode them.
    const data = typeof e.data === 'string' ? e.data : e.data?.result;
    res.status(e.status === 400 ? 400 : 200).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: e.code ?? -32000, message: e.message, ...(data && { data }) } });
  }
});
app.get('/api/chain', (_req, res) => res.json(chain.chainInfo()));
app.use('/guardian', guardian); // emailed consent links for under-13 applicants (no account, no /api)
app.use('/api', csrf);
app.use('/api/account', account);
app.use('/api/offices', offices);
app.use('/api/secure', secure);
app.use('/api/gov', gov);
app.use('/api/wallet', wallet);
app.use('/api/market', market);
app.use('/api/forum', forum);
app.use('/api/admin', admin);
app.use('/api/dm', dm);
app.get('/api/server-key', (_req, res) => res.json({ algorithm: 'Ed25519', fingerprint: SERVER_KEY_FINGERPRINT, publicKey: SERVER_PUBLIC_PEM }));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// The portal page carries the site's public address in its link-preview and search tags.
const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replaceAll('%PUBLIC_URL%', PUBLIC_URL);
app.get(['/', '/index.html'], (_req, res) => res.type('html').set('Cache-Control', 'no-cache').send(indexHtml));
app.get('/robots.txt', (_req, res) => res.type('text').send(`User-agent: *
Allow: /
Disallow: /api/
Disallow: /guardian/
Sitemap: ${PUBLIC_URL}/sitemap.xml
`));
// The portal routes by #hash, which search engines ignore, so the home page is the one URL.
app.get('/sitemap.xml', (_req, res) => res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${PUBLIC_URL}/</loc><changefreq>daily</changefreq></url></urlset>
`));

// max-age 0: browsers revalidate with the ETag, so a deploy shows up at once.
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: 0 }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  const body = { error: status >= 500 ? 'Internal server error' : err.message };
  if (err.need) body.need = err.need;
  if (err.op) body.op = err.op;
  res.status(status).json(body);
});

const info = await chain.init();
console.log(`[chain] Sigil contract ${info.contract} on ${info.network} (chain ${info.chainId}); Treasury relayer ${info.registrar}`);
if (!DEV && !mailConfigured) console.warn('[mail] no mail settings (GMAIL_* or SMTP_URL): verification codes are only written to this log, so applicants cannot receive them');
if (mailConfigured) verifyMail().then(() => console.log('[mail] mail server login OK'), (e) => console.error(`[mail] mail server login FAILED: ${e.message}`));
app.listen(PORT, process.env.HOST || undefined, () => console.log(`${NATION.name} is online at ${PUBLIC_URL}${DEV ? '  (development mode: email codes print here)' : ''}`));
