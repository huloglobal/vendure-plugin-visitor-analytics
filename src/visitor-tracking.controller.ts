// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Delete, Get, OnApplicationBootstrap, OnModuleDestroy, Options, Param, Post, Put, Req, Res, Query } from '@nestjs/common';
import {
    applySecurityHeaders,
    isLicensed,
    premiumFeatureError,
    RateLimiter,
    signValue,
    startRetentionSweeper,
    verifySignedValue, LicenceStore, performSelfUpdate, selfUpdateEnv, adapterFor, PurchaseClaimClient, evalInstanceId, describeLicence, isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { Ctx, Permission, ProcessContext, RequestContext, TransactionalConnection } from '@vendure/core';
import { Request, Response } from 'express';
import { ConversionGoal } from './conversion-goal.entity';
import { noStore } from './no-store';
import { VisitorAnalyticsPlugin, getOptions } from './plugin';
import { VisitorEvent } from './visitor-event.entity';
import { VisitorTrackingService } from './visitor-tracking.service';
import { VisitorEngagementService } from './engagement.service';
import { VaSettingsService } from './va-settings.service';
import { GoalsService, cleanGoal } from './goals.service';
import { cookielessVisitorId, ipInRange } from './privacy-utils';

const COOKIE_VISITOR = 'ees_vid';
const COOKIE_SESSION = 'ees_sid';
const VISITOR_TTL_DAYS = 730;   // ~2 years
const SESSION_IDLE_MIN = 30;    // 30-minute idle session timeout

function requireAdmin(ctx: RequestContext, res: Response, perms: Permission[] = [Permission.ReadCustomer]): boolean {
    if (!ctx?.activeUserId) {
        res.status(401).json({ error: 'Authentication required' });
        return false;
    }
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(perms)) {
        res.status(403).json({ error: 'Insufficient permissions' });
        return false;
    }
    return true;
}

/** Back-pressure for streamed responses: resolves on 'drain' or when the client goes away. */
export function drained(res: Response): Promise<void> {
    return new Promise<void>(resolve => {
        const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
        res.once('drain', done);
        res.once('close', done);
    });
}

export { sessionRates } from './ingest-utils';
import { sessionRates } from './ingest-utils';

function clampInt(raw: any, fallback: number, min: number, max: number): number {
    const n = parseInt(String(raw ?? fallback), 10);
    if (isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

/**
 * Parse a `?channelId=` query param.
 *
 * Returns:
 *   - `null` when omitted / empty / `0` / `all` → do NOT filter by channel
 *     (aggregate across every channel)
 *   - a positive integer otherwise → filter to that channel
 *
 * Anything unparseable falls back to `null` so a bad param never
 * silently narrows the result set to channel 1.
 */
function parseChannelId(raw: any): number | null {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s || s === '0' || s === 'all') return null;
    const n = parseInt(s, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n;
}

/**
 * Build a `WHERE`/`AND` fragment + params array for the channel
 * filter. Returns `{ sql: '', params: [] }` when `channelId` is
 * null, so callers can always append `${w.sql}` and spread
 * `w.params` unconditionally.
 *
 * Usage:
 *   const w = channelWhere(channelId, 've');
 *   const rows = await conn.query(
 *     `SELECT ... FROM visitor_event ve
 *      WHERE createdAt >= ? ${w.sql}`,
 *     [cutoff, ...w.params]);
 */
function channelWhere(channelId: number | null, alias?: string): { sql: string; params: any[] } {
    if (channelId == null) return { sql: '', params: [] };
    // Backticked: `channelId` is a quoted camelCase column on Postgres.
    const col = alias ? `${alias}.\`channelId\`` : '`channelId`';
    return { sql: `AND ${col} = ?`, params: [channelId] };
}

import { getRealIp, getResolvedCountry, getResolvedRegion } from './proxy-headers';
import { readableChannels, scopeChannel } from './channel-scope';
import { requireAllChannelsAdmin } from './route-guards';

const PLUGIN_ID_FOR_STORE = 'vendure-plugin-visitor-analytics';
function realIp(req: Request): string | null { return getRealIp(req, getOptions().trustedIpHeaders || []); }

@Controller('ees')
export class VisitorTrackingController implements OnApplicationBootstrap, OnModuleDestroy {
    private limiter: RateLimiter | null = null;
    private stopRetention: (() => void) | null = null;

    constructor(
        private connection: TransactionalConnection,
        private tracking: VisitorTrackingService,
        private processContext: ProcessContext,
        private engagement: VisitorEngagementService,
        private settings: VaSettingsService,
        private goals: GoalsService,
    ) {}

    onApplicationBootstrap(): void {
        void this.purchaseClaimClient().resume();
        const opts = getOptions();
        const rl = opts.rateLimit || { capacity: 240, windowMs: 60_000 };
        this.limiter = new RateLimiter({ capacity: rl.capacity, windowMs: rl.windowMs });
        const retention = opts.retention === false ? null : (opts.retention || { days: 400 });
        if (retention && !this.processContext.isServer) {
            // Worker only: the sweeper used to run in both processes.
            this.stopRetention = startRetentionSweeper({
                getConnection: () => adapterFor(this.connection.rawConnection),
                table: 'visitor_event',
                options: retention,
                label: 'visitor-analytics',
            });
        }
    }

    onModuleDestroy(): void {
        this.stopRetention?.();
        this.stopRetention = null;
    }

    private rateLimited(req: Request, res: Response, bucket: string): boolean {
        const ip = realIp(req) || '';
        if (!ip || !this.limiter) return false;
        if (!this.limiter.allow(`${bucket}|${ip}`)) {
            res.setHeader('Retry-After', '60');
            res.status(429).json({ stored: 0, skipped: 'rate-limited' });
            return true;
        }
        return false;
    }

    /** The channel an admin read filters on (`null` = all channels), or
     *  `undefined` after writing a 403 when the admin's roles do not cover
     *  the requested channel. See `channel-scope.ts`. */
    private scopedChannel(ctx: RequestContext, req: Request, res: Response): number | null | undefined {
        const s = scopeChannel(ctx as any, parseChannelId((req.query as any).channelId));
        if (!s.ok) {
            res.status(403).json({ error: 'Insufficient permissions for that channel' });
            return undefined;
        }
        return s.channelId;
    }

    /**
     * Ingest endpoint hit by the storefront tracker. Anonymous, takes
     * a small JSON batch via fetch() or navigator.sendBeacon() (which
     * uses text/plain). CORS is open because the storefront is on a
     * different origin from the API.
     *
     *   POST /ees/track
     *   body: {
     *     channelId?: number,
     *     customerId?: number | null,
     *     events: [
     *       { type, url, title?, referrer?, timeOnPageMs?, meta?, clientTs? }
     *     ]
     *   }
     *
     * Cookies `ees_vid` (visitor) and `ees_sid` (session) are issued
     * on the first request and refreshed on every subsequent one.
     */

    private licenceStore = new LicenceStore((sql, params, opts) => adapterFor(this.connection.rawConnection).query(sql, params, opts));

    /** Licence/evaluation state for the admin banner. */
    @Get('licence/status')
    async licenceState(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const licence = VisitorAnalyticsPlugin.getLicenceStatus();
        const ev = VisitorAnalyticsPlugin.getEvalState();
        const updater = VisitorAnalyticsPlugin.getUpdateChecker();
        // Lifecycle notice, premium list and the "so far" figures for the
        // banner — best effort, the banner renders without them.
        let extras: { notice: any; premiumFeatures: string[]; recentStats: Array<{ label: string; value: string }> } =
            { notice: null, premiumFeatures: [], recentStats: [] };
        try { extras = await this.engagement.licenceExtras(); } catch { /* banner still renders */ }
        return res.json({
            licensed: !!licence?.valid,
            licence: describeLicence(licence),
            licenceMessage: licence?.valid ? '' : (licence?.message || 'No licence key configured'),
            tier: licence?.valid ? 'paid' : (ev?.active ? 'trial' : 'free'),
            eval: ev,
            pkg: PLUGIN_ID_FOR_STORE,
            update: updater ? updater.getStatus() : null,
            selfUpdate: selfUpdateEnv(),
            ...extras,
            premium: VisitorAnalyticsPlugin.hasPremiumAccess(),
            /** 0.20.0: the free tier records every event; kept for older admin UIs. */
            capReached: false,
        });
    }

    /** Trial lead: the admin asks to be emailed before the evaluation ends.
     *  Proxied to the licence server; explicit consent only. The address is
     *  also kept as the weekly report's fallback recipient. */
    @Post('eval/remind-me')
    async evalRemindMe(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        const email = String(body?.email || '').trim().slice(0, 320);
        const instanceId = VisitorAnalyticsPlugin.getEvalInstanceId();
        if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email) || !instanceId) return res.status(400).json({ error: 'bad-request' });
        try {
            const base = (process.env.HULO_LICENCE_EVAL_URL || 'https://elite.charity/licence/eval/register').replace(/\/register$/, '');
            const resp = await fetch(`${base}/lead`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ plugin: VisitorAnalyticsPlugin.getPackageName(), instanceId, email }),
                signal: AbortSignal.timeout(8_000),
            });
            if (!resp.ok) return res.status(502).json({ error: 'upstream', status: resp.status });
            await this.engagement.prefs.set('eval.leadEmail', email.toLowerCase());
            return res.json({ ok: true });
        } catch {
            return res.status(502).json({ error: 'unreachable' });
        }
    }

    // ── Set-up checklist, dashboard widget, weekly report ─────────────

    /** Real checks (events arriving, URLs configured, a goal, alerts). */
    @Get('setup')
    async setup(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        return res.json(await this.engagement.setup());
    }

    /** Light payload for the admin dashboard widget (last 7 days). */
    @Get('widget')
    async widget(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const w = await this.engagement.widget();
        // Store-wide totals are not shown to channel-scoped administrators.
        if (readableChannels(ctx as any, 'ReadCustomer') !== null) return res.json({ ...w, stats: [], scoped: true });
        return res.json(w);
    }

    @Get('digest/settings')
    async digestSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        if (!requireAllChannelsAdmin(ctx, res)) return;
        return res.json(await this.engagement.settings());
    }

    @Post('digest/settings')
    async digestUpdate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        if (!requireAllChannelsAdmin(ctx, res, 'UpdateSettings')) return;
        const patch: { enabled?: boolean; recipient?: string | null } = {};
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
        if (body && 'recipient' in body) patch.recipient = body.recipient === null ? null : String(body.recipient || '');
        try {
            return res.json(await this.engagement.updateSettings(patch));
        } catch (e: any) {
            return res.status(400).json({ error: 'invalid', message: e?.message || 'Invalid settings' });
        }
    }

    /** Send the week-to-date report now (to `to`, else the configured /
     *  default recipient). Does not move the weekly clock. */
    @Post('digest/send-test')
    async digestSendTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        if (!requireAllChannelsAdmin(ctx, res, 'UpdateSettings')) return;
        const to = String(body?.to || '').trim().slice(0, 320) || null;
        if (to && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(to)) {
            return res.status(400).json({ sent: false, to, reason: 'Enter a valid email address', subject: '' });
        }
        const r = await this.engagement.sendTest(to);
        if (r.reason === 'licence-required') return res.status(402).json({ ...premiumFeatureError('vendure-plugin-visitor-analytics'), message: 'The weekly report needs a licence' });
        return res.json(r);
    }

    /** This week's report as HTML, for the admin's "Preview" button. */
    @Get('digest/preview')
    async digestPreview(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        if (!requireAllChannelsAdmin(ctx, res)) return;
        const mail = await this.engagement.preview();
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        return res.send(mail.html);
    }

    /** One-click in-app update (owner-approved feature): installs a
     *  registry-verified version of THIS plugin via the host's package
     *  manager and restarts under the process supervisor. Admin-only;
     *  package name is hard-coded; HULO_SELF_UPDATE=off disables. */
    @Post('update/run')
    async updateRun(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (!requireAdmin(ctx, res, [Permission.SuperAdmin])) return;
        const updater = VisitorAnalyticsPlugin.getUpdateChecker();
        const target = String(body?.version || updater?.getStatus()?.latest || '').trim();
        if (!target) return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await performSelfUpdate({ packageName: '@huloglobal/vendure-plugin-visitor-analytics', targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Admin-UI licence activation: paste-a-key, verified with the exact
     *  boot-time checks, applied immediately and persisted. */
    @Post('licence/activate')
    async licenceActivate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        const key = String(body?.key || '').trim();
        if (!key) return res.status(400).json({ licensed: false, message: 'Paste your licence key first.' });
        const status = VisitorAnalyticsPlugin.activateRuntimeLicence(key);
        if (!status.valid) return res.status(400).json({ licensed: false, message: status.message || 'Invalid licence key.' });
        await this.licenceStore.ensureTable();
        await this.licenceStore.save(PLUGIN_ID_FOR_STORE, key);
        return res.json({ licensed: true, message: status.message });
    }

    /** Remove an admin-activated key (env-configured keys unaffected). */
    @Post('licence/deactivate')
    async licenceDeactivate(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res, [Permission.SuperAdmin])) return;
        await this.licenceStore.clear(PLUGIN_ID_FOR_STORE);
        VisitorAnalyticsPlugin.deactivateRuntimeLicence();
        return res.json({ licensed: false });
    }
    /** Buy-from-admin: mint a claim token and return the HULO buy-page
     *  URL. Once checkout completes the licence server binds the claim to
     *  the minted key and `licence/claim-status` installs it — no email
     *  round-trip, no .env edit, no restart. */
    @Post('licence/purchase-link')
    async licencePurchaseLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        const plan = (['monthly', 'annual', 'lifetime'].includes(String(body?.plan)) ? String(body.plan) : 'annual') as 'monthly' | 'annual' | 'lifetime';
        try {
            const r = await this.purchaseClaimClient().createPurchaseLink(plan, String(body?.email || '').trim() || undefined);
            return res.json({ url: r.url, state: 'pending' });
        } catch (e: any) {
            return res.status(500).json({ message: e?.message || 'Could not start the purchase — try again shortly.' });
        }
    }

    /** Poll target for the admin page while a purchase is pending; with
     *  `?check=1` it asks the licence server right now and installs the
     *  key if it is ready. Installed claims are re-checked daily so a
     *  renewed subscription key lands automatically too. */
    @Get('licence/claim-status')
    async licenceClaimStatus(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('check') check?: string) {
        if (!requireAdmin(ctx, res)) return;
        const client = this.purchaseClaimClient();
        const st = check ? await client.checkNow() : await client.status();
        return res.json({ ...st, licensed: !!VisitorAnalyticsPlugin.getLicenceStatus()?.valid });
    }

    /** Stripe billing portal (update card, cancel, switch plan) for the
     *  subscription behind this install's licence. Ownership is proven by
     *  the buy-from-admin claim or by the stored licence key itself. */
    @Post('licence/portal-link')
    async licencePortalLink(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        let storedKey: string | null = null;
        try { storedKey = await this.licenceStore.load(PLUGIN_ID_FOR_STORE); } catch { storedKey = null; }
        const url = await this.purchaseClaimClient().billingPortalUrl(storedKey);
        if (!url) return res.status(404).json({ message: 'No billing portal is available for this licence (lifetime and master licences have nothing to manage; for a key set via the environment, reply to your receipt email for a portal link).' });
        return res.json({ url });
    }

    /** Buy-from-admin auto-install client. */
    private purchaseClaim: PurchaseClaimClient | null = null;
    private purchaseClaimClient(): PurchaseClaimClient {
        if (!this.purchaseClaim) {
            this.purchaseClaim = new PurchaseClaimClient({
                packageName: VisitorAnalyticsPlugin.getPackageName(),
                instanceId: () => evalInstanceId(),
                query: (sql, params, opts) => adapterFor(this.connection.rawConnection).query(sql, params, opts),
                onLicence: async (key: string) => {
                    const status = VisitorAnalyticsPlugin.activateRuntimeLicence(key);
                    if (!status.valid) return false;
                    await this.licenceStore.ensureTable(); await this.licenceStore.save(PLUGIN_ID_FOR_STORE, key);
                    return true;
                },
            });
        }
        return this.purchaseClaim;
    }

    /** CORS preflight for the beacon (a JSON `fetch` from another origin sends one). */
    @Options('track')
    trackPreflight(@Req() req: Request, @Res() res: Response) {
        this.applyCors(req, res);
        res.setHeader('Access-Control-Max-Age', '600');
        return res.status(204).end();
    }

    @Post('track')
    async track(@Ctx() ctx: RequestContext, @Body() body: any, @Req() req: Request, @Res() res: Response) {
        // Lenient CORS — analytics ingestion must work cross-origin from
        // both storefronts (and dev hosts) without complex config.
        this.applyCors(req, res);
        applySecurityHeaders(res);

        if (this.rateLimited(req, res, 'track')) return;

        // 0.20.0: no daily cap on the free tier — every event is recorded.
        const opts = getOptions();
        const settings = await this.settings.get();

        // Privacy: honour Do-Not-Track when configured. We still return 200
        // so the storefront can't tell the difference between "stored" and
        // "skipped" — keeps the wire shape stable.
        if (opts.honorDoNotTrack) {
            const dnt = String(req.headers['dnt'] || req.headers['sec-gpc'] || '').trim();
            if (dnt === '1') {
                return res.json({ stored: 0, skipped: 'dnt' });
            }
        }

        const cookies = this.parseCookies(req);

        // Privacy: optional consent gate.
        if (opts.requireConsent) {
            const consented = body?.consent === true || cookies['ees_consent'] === '1';
            if (!consented) {
                return res.json({ stored: 0, skipped: 'no-consent' });
            }
        }

        // Excluded addresses (office, staff VPN) and signed-in administrators record nothing.
        const clientIp = realIp(req);
        if (clientIp && settings.excludeIps.length && settings.excludeIps.some(r => ipInRange(clientIp, r))) {
            return res.json({ stored: 0, skipped: 'excluded' });
        }
        if (settings.excludeStaff && ctx?.activeUserId && await this.tracking.isStaffUser(ctx.activeUserId)) {
            return res.json({ stored: 0, skipped: 'staff' });
        }

        // Identity resolution, in priority order:
        //   1. body.visitorId / body.sessionId — FIRST-PARTY ids the
        //      storefront tracker persists in its own localStorage.
        //      This is the only mechanism that works cross-site: the
        //      storefronts (license-dock.com / elite-software.co.uk)
        //      call this endpoint on elite.charity, and SameSite=Lax
        //      cookies are never attached to cross-site fetches (and
        //      Safari blocks third-party cookies entirely). Before
        //      body ids existed, EVERY event minted a fresh visitor +
        //      session, making uniques === sessions === pageviews.
        //   2. The ees_vid / ees_sid cookies — still honoured for
        //      same-site installs.
        //   3. Freshly minted ids (first visit).
        const ID_RE = /^[a-f0-9]{16,64}$/i;
        const bodyVid = typeof body?.visitorId === 'string' && ID_RE.test(body.visitorId)
            ? body.visitorId.toLowerCase() : null;
        const bodySid = typeof body?.sessionId === 'string' && ID_RE.test(body.sessionId)
            ? body.sessionId.toLowerCase() : null;
        let visitorId = bodyVid || this.readSignedCookie(cookies[COOKIE_VISITOR], opts.signingSecret);
        let sessionId = bodySid || this.readSignedCookie(cookies[COOKIE_SESSION], opts.signingSecret);
        let issuedVisitor = false;
        let issuedSession = false;
        if (!visitorId || !/^[a-f0-9]{16,64}$/i.test(visitorId)) {
            visitorId = this.tracking.newId();
            issuedVisitor = true;
        }
        if (!sessionId || !/^[a-f0-9]{16,64}$/i.test(sessionId)) {
            sessionId = this.tracking.newId();
            issuedSession = true;
        }
        // Cookieless mode: ids the browser holds are ignored and none are issued; the visit is a
        // daily-salted hash of address + browser + site, its session the one open in the last 30 minutes.
        if (settings.cookieless) {
            const salt = await this.settings.dailySalt();
            visitorId = cookielessVisitorId(salt, clientIp || '', String(req.headers['user-agent'] || '').slice(0, 512), String(opts.publicBaseUrl || ''));
            sessionId = await this.tracking.cookielessSession(visitorId);
            issuedVisitor = false;
            issuedSession = false;
        }

        const channelId = clampInt(body?.channelId, 1, 1, 2147483647);
        // The customer comes from the Vendure session, never from the body: an
        // anonymous beacon used to be able to file events under any customer id.
        // The body value is honoured only when it matches the session's customer.
        const customerId = await this.resolveCustomerId(ctx);
        const events = Array.isArray(body?.events) ? body.events.slice(0, 50) : [];

        const ip = realIp(req);
        // Prefer the upstream proxy's resolved country / region (Cloudflare,
        // Akamai, Fastly all populate these headers when configured) — saves
        // the per-request MaxMind lookup. The service still falls back to a
        // GeoLite2 lookup if the proxy values are absent.
        // Only from a trusted edge — a client could otherwise choose its stored country.
        const proxyCountry = getResolvedCountry(req, opts.trustedIpHeaders || []);
        const proxyRegion = getResolvedRegion(req, opts.trustedIpHeaders || []);

        const out = await this.tracking.ingest({
            visitorId, sessionId, customerId, channelId, events,
            strip: { defaults: settings.stripPrivateParams, extra: settings.stripParams },
            premium: VisitorAnalyticsPlugin.hasPremiumAccess(),
            ip,
            userAgent: req.headers['user-agent'] || null,
            acceptLanguage: (req.headers['accept-language'] as string) || null,
            proxyCountry, proxyRegion,
        });

        if (settings.cookieless) {
            return res.json({ stored: out.stored, visitorId, sessionId, issuedVisitor, issuedSession, cookieless: true });
        }

        // Refresh cookies on every hit so the session window slides while
        // the visitor is active.
        // Set Secure when serving over HTTPS (Cloudflare forwards a hint).
        const secureFlag = (req.headers['x-forwarded-proto'] === 'https' || req.headers['cf-visitor']?.includes('https'))
            ? '; Secure' : '';
        const cookieOpts = (maxAgeSec: number) => `Path=/; Max-Age=${maxAgeSec}; SameSite=Lax${secureFlag}`;
        const vidCookie = opts.signingSecret ? signValue(visitorId, opts.signingSecret) : visitorId;
        const sidCookie = opts.signingSecret ? signValue(sessionId, opts.signingSecret) : sessionId;
        res.setHeader('Set-Cookie', [
            `${COOKIE_VISITOR}=${vidCookie}; ${cookieOpts(VISITOR_TTL_DAYS * 86400)}`,
            `${COOKIE_SESSION}=${sidCookie}; ${cookieOpts(SESSION_IDLE_MIN * 60)}`,
        ]);

        return res.json({
            stored: out.stored,
            visitorId, sessionId,
            issuedVisitor, issuedSession,
        });
    }

    // ------------------------------------------------------------------
    // Admin reads — feed the Visitor Journey UI.
    // ------------------------------------------------------------------

    /** Top-line counters + daily series for the dashboard header. */
    @Get('visitors/summary')
    async summary(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = Math.min(Math.max(parseInt(String((req.query as any).days || '30'), 10) || 30, 1), 365);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT DATE(\`createdAt\`) AS day,
                    COUNT(DISTINCT \`visitorId\`) AS visitors,
                    COUNT(DISTINCT \`sessionId\`) AS sessions,
                    COUNT(*) AS events,
                    SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END) AS pageviews
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
             GROUP BY DATE(\`createdAt\`)
             ORDER BY day`,
            [days, ...w.params],
        );
        const [{ totalVisitors, totalSessions, totalPageviews, avgTimeMs }] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(DISTINCT \`visitorId\`) AS \`totalVisitors\`,
                    COUNT(DISTINCT \`sessionId\`) AS \`totalSessions\`,
                    SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END)      AS \`totalPageviews\`,
                    AVG(CASE WHEN type='unload' AND \`timeOnPageMs\` > 0 THEN \`timeOnPageMs\` END) AS \`avgTimeMs\`
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}`,
            [days, ...w.params],
        );
        // Previous period of identical length, immediately prior —
        // powers the KPI delta chips ("+12% vs previous 30 days").
        const [prev] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(DISTINCT \`visitorId\`) AS \`totalVisitors\`,
                    COUNT(DISTINCT \`sessionId\`) AS \`totalSessions\`,
                    SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END)      AS \`totalPageviews\`,
                    AVG(CASE WHEN type='unload' AND \`timeOnPageMs\` > 0 THEN \`timeOnPageMs\` END) AS \`avgTimeMs\`
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY)
               AND \`createdAt\` <  DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}`,
            [days * 2, days, ...w.params],
        );
        return res.json({
            days, channelId,
            totals: {
                visitors: Number(totalVisitors) || 0,
                sessions: Number(totalSessions) || 0,
                pageviews: Number(totalPageviews) || 0,
                avgTimeMs: Math.round(Number(avgTimeMs) || 0),
            },
            previous: {
                visitors: Number(prev?.totalVisitors) || 0,
                sessions: Number(prev?.totalSessions) || 0,
                pageviews: Number(prev?.totalPageviews) || 0,
                avgTimeMs: Math.round(Number(prev?.avgTimeMs) || 0),
            },
            daily: rows.map((r: any) => ({
                day: r.day,
                visitors: Number(r.visitors) || 0,
                sessions: Number(r.sessions) || 0,
                events: Number(r.events) || 0,
                pageviews: Number(r.pageviews) || 0,
            })),
        });
    }

    /** Traffic sources — UTM source breakdown + organic referrer
     *  domains. Visitors are attributed by their first-pageview's UTM
     *  / referrer combo per session. */
    @Get('visitors/sources')
    async sources(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 30, 1, 365);
        const take = clampInt((req.query as any).take, 25, 1, 500);
        const skip = clampInt((req.query as any).skip, 0, 0, 1_000_000);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);

        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT source, medium, COALESCE(MAX(campaign), '') AS campaign,
                    COUNT(DISTINCT \`visitorId\`) AS visitors,
                    COUNT(DISTINCT \`sessionId\`) AS sessions,
                    SUM(reached_product) AS \`productViewers\`,
                    SUM(reached_checkout) AS \`checkoutReached\`,
                    SUM(CASE WHEN pv <= 1 THEN 1 ELSE 0 END) AS bounced,
                    SUM(converted) AS conversions
             FROM (
                 SELECT \`visitorId\`, \`sessionId\`,
                        COALESCE(\`utmSource\`, \`referrerDomain\`, '(direct)') AS source,
                        COALESCE(\`utmMedium\`, IF(\`referrerDomain\` IS NOT NULL, 'referral', 'none')) AS medium,
                        \`utmCampaign\` AS campaign,
                        MAX(CASE WHEN url LIKE '/products/%' AND type='pageview' THEN 1 ELSE 0 END) AS reached_product,
                        MAX(CASE WHEN (url LIKE '%/checkout%' OR url LIKE '%cart%') AND type='pageview' THEN 1 ELSE 0 END) AS reached_checkout,
                        MAX(ss.pv) AS pv,
                        MAX(ss.converted) AS converted
                 FROM visitor_event
                 -- Bounce and conversion are properties of the whole session (its checkout
                 -- event carries no UTM of its own), joined onto each source the session had.
                 JOIN (
                     SELECT \`sessionId\` AS sid,
                            SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END) AS pv,
                            MAX(CASE WHEN \`goalId\` IS NOT NULL OR (type='event' AND meta LIKE '%"eventType":"checkout_completed"%') THEN 1 ELSE 0 END) AS converted
                     FROM visitor_event
                     WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                     GROUP BY \`sessionId\`
                 ) ss ON ss.sid = \`sessionId\`
                 WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql} AND type = 'pageview'
                   GROUP BY \`visitorId\`, \`sessionId\`,
                          COALESCE(\`utmSource\`, \`referrerDomain\`, '(direct)'),
                          COALESCE(\`utmMedium\`, IF(\`referrerDomain\` IS NOT NULL, 'referral', 'none')),
                          \`utmCampaign\`
             ) by_session
             GROUP BY source, medium
             ORDER BY visitors DESC
             LIMIT ? OFFSET ?`,
            [days, ...w.params, days, ...w.params, take, skip],
        );
        const [{ total }] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(*) AS total FROM (
                SELECT DISTINCT
                    COALESCE(\`utmSource\`, \`referrerDomain\`, '(direct)') AS source,
                    COALESCE(\`utmMedium\`, IF(\`referrerDomain\` IS NOT NULL, 'referral', 'none')) AS medium
                FROM visitor_event
                WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   ) sources`,
            [days, ...w.params],
        );
        return res.json({
            sources: rows.map((r: any) => ({
                source: r.source,
                medium: r.medium,
                campaign: r.campaign,
                visitors: Number(r.visitors) || 0,
                sessions: Number(r.sessions) || 0,
                productViewers: Number(r.productViewers) || 0,
                checkoutReached: Number(r.checkoutReached) || 0,
                ...sessionRates(Number(r.sessions) || 0, Number(r.bounced) || 0, Number(r.conversions) || 0),
            })),
            total: Number(total) || 0, take, skip,
        });
    }

    /** Top pages by view count. Paginated via take + skip. */
    @Get('visitors/top-pages')
    async topPages(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 30, 1, 365);
        const take = clampInt((req.query as any).take, 25, 1, 500);
        const skip = clampInt((req.query as any).skip, 0, 0, 1_000_000);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT url,
                    MAX(title)               AS title,
                    COUNT(*)                 AS views,
                    COUNT(DISTINCT \`visitorId\`) AS \`uniqueVisitors\`,
                    AVG(NULLIF(\`timeOnPageMs\`, 0)) AS \`avgTimeMs\`
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type IN ('pageview', 'unload')
             GROUP BY url
             ORDER BY views DESC
             LIMIT ? OFFSET ?`,
            [days, ...w.params, take, skip],
        );
        const [{ total }] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(DISTINCT url) AS total FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type IN ('pageview', 'unload')`,
            [days, ...w.params],
        );
        return res.json({
            pages: rows.map((r: any) => ({
                url: r.url, title: r.title,
                views: Number(r.views) || 0,
                uniqueVisitors: Number(r.uniqueVisitors) || 0,
                avgTimeMs: Math.round(Number(r.avgTimeMs) || 0),
            })),
            total: Number(total) || 0, take, skip,
        });
    }

    /** Funnel: visitors → product views → cart → checkout completed. */
    @Get('visitors/funnel')
    async funnel(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = Math.min(Math.max(parseInt(String((req.query as any).days || '30'), 10) || 30, 1), 365);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const stages = [
            { key: 'visited',    label: 'Any page',          where: `1=1` },
            { key: 'viewed',     label: 'Viewed a product',  where: `url LIKE '/products/%'` },
            { key: 'cart',       label: 'Opened the cart',   where: `url LIKE '%/checkout%' OR url LIKE '%cart%'` },
            { key: 'confirmed',  label: 'Reached checkout confirmation', where: `url LIKE '%/checkout/confirmation/%'` },
        ];
        const result: any[] = [];
        for (const s of stages) {
            const [{ n }] = await adapterFor(this.connection.rawConnection).query(
                `SELECT COUNT(DISTINCT \`visitorId\`) AS n FROM visitor_event
                 WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type='pageview' AND (${s.where})`,
                [days, ...w.params],
            );
            result.push({ key: s.key, label: s.label, visitors: Number(n) || 0 });
        }
        return res.json({ days, stages: result });
    }

    /** Exit pages — pages where the last event in the session was a
     *  pageview. Paginated via take + skip. */
    @Get('visitors/exit-pages')
    async exitPages(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 30, 1, 365);
        const take = clampInt((req.query as any).take, 25, 1, 500);
        const skip = clampInt((req.query as any).skip, 0, 0, 1_000_000);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT url,
                    MAX(title) AS title,
                    COUNT(*)   AS exits
             FROM (
                 SELECT \`sessionId\`, url, title, \`createdAt\`,
                        ROW_NUMBER() OVER (PARTITION BY \`sessionId\` ORDER BY \`createdAt\` DESC) AS rn
                 FROM visitor_event
                 WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type='pageview'
             ) last_pages
             WHERE rn = 1
             GROUP BY url
             ORDER BY exits DESC
             LIMIT ? OFFSET ?`,
            [days, ...w.params, take, skip],
        );
        const [{ total }] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(DISTINCT url) AS total FROM (
                SELECT \`sessionId\`, url,
                       ROW_NUMBER() OVER (PARTITION BY \`sessionId\` ORDER BY \`createdAt\` DESC) AS rn
                FROM visitor_event
                WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type='pageview'
             ) lp WHERE rn = 1`,
            [days, ...w.params],
        );
        return res.json({
            exitPages: rows.map((r: any) => ({
                url: r.url, title: r.title, exits: Number(r.exits) || 0,
            })),
            total: Number(total) || 0, take, skip,
        });
    }

    /** Top custom events — `type` other than pageview / unload. Useful
     *  for tracking add-to-cart / search / quote-request / signup
     *  conversion rates. Paginated. */
    @Get('visitors/top-events')
    async topEvents(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 30, 1, 365);
        const take = clampInt((req.query as any).take, 25, 1, 500);
        const skip = clampInt((req.query as any).skip, 0, 0, 1_000_000);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT type,
                    COUNT(*) AS count,
                    COUNT(DISTINCT \`visitorId\`) AS \`uniqueVisitors\`,
                    COUNT(DISTINCT \`sessionId\`) AS sessions
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type NOT IN ('pageview', 'unload')
             GROUP BY type
             ORDER BY count DESC
             LIMIT ? OFFSET ?`,
            [days, ...w.params, take, skip],
        );
        const [{ total }] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(DISTINCT type) AS total FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   AND type NOT IN ('pageview', 'unload')`,
            [days, ...w.params],
        );
        return res.json({
            events: rows.map((r: any) => ({
                type: r.type,
                count: Number(r.count) || 0,
                uniqueVisitors: Number(r.uniqueVisitors) || 0,
                sessions: Number(r.sessions) || 0,
            })),
            total: Number(total) || 0, take, skip,
        });
    }

    /**
     * Live-now widget — Server-Sent Events stream pushing the current
     * active-visitor count + their most recent URLs every 5 seconds.
     * "Active" = at least one event in the last 5 minutes. SSE keeps
     * the connection open; the admin UI consumes it via `EventSource`.
     *
     * Each event payload:
     *   data: { ts, activeCount, recent: [{ visitorId, url, country, secondsAgo }] }
     */
    /**
     * List channels the current admin can see, for the Visitor Journey
     * channel picker. Cheap read — one row per channel with just the
     * id + code + token. Reflects the union of channels visible under
     * `Permission.ReadChannel`.
     *
     * Kept in this plugin (rather than requiring the admin UI to talk
     * to the Vendure /admin-api directly) so a stripped-down install
     * still gets the picker working with zero extra wiring.
     */
    @Get('visitors/channels')
    async channelList(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT id, code, token FROM channel ORDER BY id ASC LIMIT 200`,
        );
        return res.json({
            channels: rows.map((r: any) => ({
                id: Number(r.id),
                code: String(r.code),
                token: String(r.token),
            })),
        });
    }

    /** Audience breakdown — top countries, device split and browser
     *  split for the range. One endpoint, three cheap grouped counts,
     *  all channel-aware. Feeds the dashboard's "Audience" panel. */
    @Get('visitors/breakdown')
    async breakdown(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 30, 1, 365);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const grouped = (col: string) => adapterFor(this.connection.rawConnection).query(
            `SELECT ${col} AS label, COUNT(DISTINCT \`visitorId\`) AS visitors
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
               AND ${col} IS NOT NULL AND ${col} <> ''
             GROUP BY ${col}
             ORDER BY visitors DESC
             LIMIT 8`,
            [days, ...w.params],
        );
        const [countries, devices, browsers, oses] = await Promise.all([
            grouped('country'), grouped('device'), grouped('browser'), grouped('os'),
        ]);
        const shape = (rows: any[]) => rows.map(r => ({
            label: String(r.label), visitors: Number(r.visitors) || 0,
        }));
        return res.json({
            days, channelId,
            countries: shape(countries),
            devices: shape(devices),
            browsers: shape(browsers),
            oses: shape(oses),
        });
    }

    /**
     * Landing pages (0.20.0, free): the first page of each session, with the
     * sessions it started, how many of those bounced (one page view) and how
     * many converted (a goal, or a `checkout_completed` event).
     */
    @Get('visitors/landing-pages')
    async landingPages(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 30, 1, 365);
        const take = clampInt((req.query as any).take, 25, 1, 500);
        const skip = clampInt((req.query as any).skip, 0, 0, 1_000_000);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const db = adapterFor(this.connection.rawConnection);
        const rows = await db.query(
            `SELECT e.url AS url, COUNT(*) AS sessions,
                    COUNT(DISTINCT s.\`visitorId\`) AS visitors,
                    SUM(CASE WHEN s.pv <= 1 THEN 1 ELSE 0 END) AS bounced,
                    SUM(s.converted) AS conversions
             FROM (
                 SELECT \`sessionId\`, MAX(\`visitorId\`) AS \`visitorId\`,
                        MIN(CASE WHEN type='pageview' THEN id END) AS \`entryId\`,
                        SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END) AS pv,
                        MAX(CASE WHEN \`goalId\` IS NOT NULL OR (type='event' AND meta LIKE '%"eventType":"checkout_completed"%') THEN 1 ELSE 0 END) AS converted
                 FROM visitor_event
                 WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql} AND \`isBot\` = FALSE
                 GROUP BY \`sessionId\`
             ) s
             JOIN visitor_event e ON e.id = s.\`entryId\`
             GROUP BY e.url
             ORDER BY sessions DESC
             LIMIT ? OFFSET ?`,
            [days, ...w.params, take, skip],
        );
        return res.json({
            days, channelId, take, skip,
            pages: rows.map((r: any) => ({
                url: r.url,
                sessions: Number(r.sessions) || 0,
                visitors: Number(r.visitors) || 0,
                ...sessionRates(Number(r.sessions) || 0, Number(r.bounced) || 0, Number(r.conversions) || 0),
            })),
        });
    }

    @Get('visitors/live')
    async live(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        if (!VisitorAnalyticsPlugin.hasPremiumAccess()) {
            return res.status(402).json(premiumFeatureError('vendure-plugin-visitor-analytics'));
        }

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
        res.flushHeaders?.();

        // One query in flight at a time: a slow tick used to pile up behind
        // itself every 5 s. A `: keepalive` comment every 15 s keeps proxies
        // from closing an idle stream between data frames.
        let inFlight = false;
        let closed = false;
        const tick = async () => {
            if (inFlight || closed) return;
            inFlight = true;
            try {
                const rows = await adapterFor(this.connection.rawConnection).query(
                    `SELECT \`visitorId\`,
                            MAX(url) AS url,
                            MAX(country) AS country,
                            TIMESTAMPDIFF(SECOND, MAX(\`createdAt\`), NOW()) AS \`secondsAgo\`
                     FROM visitor_event
                     WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL 5 MINUTE) ${w.sql}
                       AND type = 'pageview'
                     GROUP BY \`visitorId\`
                     ORDER BY MAX(\`createdAt\`) DESC
                     LIMIT 20`,
                    [...w.params],
                );
                if (closed) return;
                const payload = {
                    ts: new Date().toISOString(),
                    activeCount: rows.length,
                    recent: rows.map((r: any) => ({
                        visitorId: r.visitorId,
                        url: r.url,
                        country: r.country,
                        secondsAgo: Number(r.secondsAgo) || 0,
                    })),
                };
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
            } catch {
                // Don't kill the stream on transient DB errors — the next
                // tick will retry. SSE clients reconnect automatically
                // if the connection drops.
            } finally {
                inFlight = false;
            }
        };

        // Fire immediately, then every 5s. Stop when the client disconnects.
        await tick();
        const interval = setInterval(() => { tick().catch(() => undefined); }, 5_000);
        const keepalive = setInterval(() => { if (!closed) res.write(': keepalive\n\n'); }, 15_000);
        const stop = () => { closed = true; clearInterval(interval); clearInterval(keepalive); };
        req.on('close', stop);
        req.on('end', stop);
    }

    /** Journey timeline for one visitor — every event in order. */
    @Get('visitors/journey/:visitorId')
    async journey(@Ctx() ctx: RequestContext, @Param('visitorId') visitorId: string, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const scope = scopeChannel(ctx as any, null);
        if (!scope.ok) return res.status(403).json({ error: 'Insufficient permissions for that channel' });
        const events = await this.connection.rawConnection.getRepository(VisitorEvent).find({
            select: ['id', 'createdAt', 'type', 'url', 'title', 'referrerDomain', 'timeOnPageMs', 'sessionId', 'goalId'] as any,
            where: scope.channelId == null
                ? { visitorId: String(visitorId).slice(0, 64) }
                : { visitorId: String(visitorId).slice(0, 64), channelId: scope.channelId },
            order: { createdAt: 'ASC' },
            take: 1000,
        });
        return res.json({ visitorId, events });
    }

    /** Recent visitors — paginated via take + skip. */
    @Get('visitors/recent')
    async recent(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = clampInt((req.query as any).days, 7, 1, 365);
        const take = clampInt((req.query as any).take, 25, 1, 500);
        const skip = clampInt((req.query as any).skip, 0, 0, 1_000_000);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        const rows = await adapterFor(this.connection.rawConnection).query(
            `SELECT \`visitorId\`,
                    MAX(\`customerId\`)            AS \`customerId\`,
                    MIN(\`createdAt\`)             AS \`firstSeenAt\`,
                    MAX(\`createdAt\`)             AS \`lastSeenAt\`,
                    COUNT(DISTINCT \`sessionId\`)  AS sessions,
                    SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END)       AS pageviews,
                    MAX(country)               AS country,
                    MAX(city)                  AS city,
                    MAX(browser)               AS browser,
                    MAX(os)                    AS os,
                    MAX(device)                AS device
             FROM visitor_event
             WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   GROUP BY \`visitorId\`
             ORDER BY MAX(\`createdAt\`) DESC
             LIMIT ? OFFSET ?`,
            [days, ...w.params, take, skip],
        );
        const [{ total }] = await adapterFor(this.connection.rawConnection).query(
            `SELECT COUNT(DISTINCT \`visitorId\`) AS total
             FROM visitor_event WHERE \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                   `,
            [days, ...w.params],
        );
        return res.json({
            visitors: rows.map((r: any) => ({
                visitorId: r.visitorId,
                customerId: r.customerId,
                firstSeenAt: r.firstSeenAt,
                lastSeenAt: r.lastSeenAt,
                sessions: Number(r.sessions) || 0,
                pageviews: Number(r.pageviews) || 0,
                country: r.country,
                city: r.city,
                browser: r.browser,
                os: r.os,
                device: r.device,
            })),
            total: Number(total) || 0, take, skip,
        });
    }

    /** Full visitor profile — every available signal we have on this
     *  visitor, plus the most-recent IP / UA / location / locale,
     *  customer link, and per-session breakdown. Drives the clickable
     *  detail drawer in the admin UI. */
    @Get('visitors/profile/:visitorId')
    async profile(@Ctx() ctx: RequestContext, @Param('visitorId') visitorIdRaw: string, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const visitorId = String(visitorIdRaw).slice(0, 64);
        // Restricted (channel-scoped) admins see only their channel's events.
        const scope = scopeChannel(ctx as any, null);
        if (!scope.ok) return res.status(403).json({ error: 'Insufficient permissions for that channel' });
        const w = channelWhere(scope.channelId);

        // One row with the latest non-null value of every column.
        const [latest] = await adapterFor(this.connection.rawConnection).query(
            `SELECT \`visitorId\`,
                    MAX(\`customerId\`)         AS \`customerId\`,
                    MIN(\`createdAt\`)          AS \`firstSeenAt\`,
                    MAX(\`createdAt\`)          AS \`lastSeenAt\`,
                    COUNT(DISTINCT \`sessionId\`) AS \`totalSessions\`,
                    SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END)    AS \`totalPageviews\`,
                    SUM(CASE WHEN type='unload' THEN 1 ELSE 0 END)      AS \`totalUnloads\`,
                    SUM(CASE WHEN type='event' THEN 1 ELSE 0 END)       AS \`totalEvents\`,
                    SUM(\`timeOnPageMs\`)       AS \`totalTimeMs\`,
                    MAX(ip)                 AS ip,
                    MAX(\`ipHash\`)             AS \`ipHash\`,
                    MAX(\`userAgent\`)          AS \`userAgent\`,
                    MAX(browser)            AS browser,
                    MAX(\`browserVersion\`)     AS \`browserVersion\`,
                    MAX(os)                 AS os,
                    MAX(\`osVersion\`)          AS \`osVersion\`,
                    MAX(device)             AS device,
                    MAX(\`acceptLanguage\`)     AS \`acceptLanguage\`,
                    MAX(country)            AS country,
                    MAX(region)             AS region,
                    MAX(city)               AS city,
                    MAX(timezone)           AS timezone,
                    MAX(\`channelId\`)          AS \`channelId\`
             FROM visitor_event
             WHERE \`visitorId\` = ? ${w.sql}
             GROUP BY \`visitorId\``,
            [visitorId, ...w.params],
        );
        if (!latest) return res.status(404).json({ error: 'visitor not found' });

        const sessions = await adapterFor(this.connection.rawConnection).query(
            `SELECT \`sessionId\`,
                    MIN(\`createdAt\`) AS \`startedAt\`,
                    MAX(\`createdAt\`) AS \`endedAt\`,
                    COUNT(*)       AS events,
                    SUM(CASE WHEN type='pageview' THEN 1 ELSE 0 END) AS pageviews,
                    SUM(\`timeOnPageMs\`)    AS \`timeMs\`,
                    MIN(CASE WHEN type='pageview' THEN url END) AS \`entryUrl\`
             FROM visitor_event
             WHERE \`visitorId\` = ? ${w.sql}
             GROUP BY \`sessionId\`
             ORDER BY MIN(\`createdAt\`) DESC
             LIMIT 50`,
            [visitorId, ...w.params],
        );

        let customer: any = null;
        if (latest.customerId) {
            const [c] = await adapterFor(this.connection.rawConnection).query(
                `SELECT id, \`firstName\`, \`lastName\`, \`emailAddress\`
                 FROM customer WHERE id = ? LIMIT 1`,
                [Number(latest.customerId)],
            );
            customer = c || null;
        }

        return res.json({
            visitor: {
                visitorId: latest.visitorId,
                customerId: latest.customerId,
                customer,
                firstSeenAt: latest.firstSeenAt,
                lastSeenAt: latest.lastSeenAt,
                totals: {
                    sessions: Number(latest.totalSessions) || 0,
                    pageviews: Number(latest.totalPageviews) || 0,
                    unloads: Number(latest.totalUnloads) || 0,
                    events: Number(latest.totalEvents) || 0,
                    timeMs: Number(latest.totalTimeMs) || 0,
                },
                ip: latest.ip,
                ipHash: latest.ipHash,
                userAgent: latest.userAgent,
                browser: latest.browser,
                browserVersion: latest.browserVersion,
                os: latest.os,
                osVersion: latest.osVersion,
                device: latest.device,
                acceptLanguage: latest.acceptLanguage,
                country: latest.country,
                region: latest.region,
                city: latest.city,
                timezone: latest.timezone,
                channelId: latest.channelId,
            },
            sessions: sessions.map((s: any) => ({
                sessionId: s.sessionId,
                startedAt: s.startedAt,
                endedAt: s.endedAt,
                events: Number(s.events) || 0,
                pageviews: Number(s.pageviews) || 0,
                timeMs: Number(s.timeMs) || 0,
                entryUrl: s.entryUrl,
            })),
        });
    }

    // ------------------------------------------------------------------

    /** userId → customerId, cached 10 min (bounded). Null when the request carries no session user. */
    private customerByUser = new Map<string, { id: number | null; exp: number }>();
    private async resolveCustomerId(ctx: RequestContext | undefined): Promise<number | null> {
        const userId = ctx?.activeUserId;
        if (!userId) return null;
        const key = String(userId);
        const now = Date.now();
        const hit = this.customerByUser.get(key);
        if (hit && hit.exp > now) return hit.id;
        let id: number | null = null;
        try {
            const rows: any[] = await adapterFor(this.connection.rawConnection).query(
                `SELECT id FROM customer WHERE \`userId\` = ? AND \`deletedAt\` IS NULL LIMIT 1`, [userId],
            );
            id = rows?.[0]?.id != null ? Number(rows[0].id) || null : null;
        } catch { id = null; }
        if (this.customerByUser.size > 5000) this.customerByUser.clear();
        this.customerByUser.set(key, { id, exp: now + 10 * 60_000 });
        return id;
    }

    private applyCors(req: Request, res: Response) {
        const origin = String(req.headers.origin || '');
        const allowList = getOptions().corsAllowedOrigins || [];
        // When an allowlist is configured we reflect only matching origins;
        // otherwise we reflect any (legacy behaviour, looser). A disallowed
        // origin gets NO Allow-Origin header — `null` is itself a valid
        // origin value (sandboxed iframes, file://) and would let it through.
        res.setHeader('Vary', 'Origin');
        if (allowList.length && !allowList.includes(origin)) return;
        res.setHeader('Access-Control-Allow-Origin', origin || '*');
        if (origin) res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'content-type');
    }

    /** Read a possibly-signed cookie. When `secret` is provided we
     *  require + verify the signature; otherwise we return the raw
     *  value. Returns empty string for missing / tampered values. */
    private readSignedCookie(raw: string | undefined, secret: string | undefined): string {
        const value = String(raw || '').slice(0, 256);
        if (!value) return '';
        if (!secret) return value;
        const verified = verifySignedValue(value, secret);
        return verified || '';
    }

    private parseCookies(req: Request): Record<string, string> {
        const raw = req.headers.cookie || '';
        const out: Record<string, string> = {};
        for (const part of raw.split(';')) {
            const idx = part.indexOf('=');
            if (idx < 0) continue;
            const k = part.slice(0, idx).trim();
            let v = part.slice(idx + 1).trim();
            try { v = decodeURIComponent(v); } catch { /* a third-party cookie with a bare % — keep it raw */ }
            if (k) out[k] = v;
        }
        return out;
    }

    /** Admin: plugin health + update availability. Read by the admin UI
     * banner so the operator sees when a new version is on npm. */
    @Get('visitors/status')
    async status(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const updater = VisitorAnalyticsPlugin.getUpdateChecker();
        const update = updater ? updater.getStatus() : null;
        return res.json({
            packageName: VisitorAnalyticsPlugin.getPackageName(),
            version: VisitorAnalyticsPlugin.getPackageVersion(),
            update,
            uptimeSec: Math.round(process.uptime()),
        });
    }

    // ── Conversion goals ────────────────────────────────────────────────

    /** Admin: list goals for a channel. */
    @Get('goals')
    async listGoals(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const scopedGoalChannel = this.scopedChannel(ctx, req, res);
        if (scopedGoalChannel === undefined) return;
        const channelId = scopedGoalChannel ?? 1;
        const repo = this.connection.rawConnection.getRepository(ConversionGoal);
        const rows = await repo.find({ where: { channelId }, order: { id: 'ASC' } });
        return res.json({ goals: rows });
    }

    /** Admin: create a goal (premium). `type`: page (default), form or payment — see `cleanGoal`. */
    @Post('goals')
    async createGoal(@Ctx() ctx: RequestContext, @Body() body: any, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        if (!VisitorAnalyticsPlugin.hasPremiumAccess()) {
            return res.status(402).json(premiumFeatureError('vendure-plugin-visitor-analytics'));
        }
        const requested = Number(body?.channelId) || null;
        const scope = scopeChannel(ctx as any, requested, Permission.UpdateSettings);
        if (!scope.ok) return res.status(403).json({ error: 'Insufficient permissions for that channel' });
        const goal = cleanGoal(body || {});
        if ('error' in goal) return res.status(400).json({ error: goal.error });
        const repo = this.connection.rawConnection.getRepository(ConversionGoal);
        const saved = await repo.save(repo.create({ channelId: scope.channelId ?? requested ?? 1, ...goal }));
        this.tracking.invalidateGoalCache();
        return res.json({ goal: saved });
    }

    /** Admin: update a goal (premium for form and payment goals). */
    @Put('goals/:id')
    async updateGoal(@Ctx() ctx: RequestContext, @Param('id') idParam: string, @Body() body: any, @Res() res: Response) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        const id = Number.parseInt(idParam, 10);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        const repo = this.connection.rawConnection.getRepository(ConversionGoal);
        const row = await repo.findOne({ where: { id } });
        if (!row) return res.status(404).json({ error: 'Not found' });
        if (!scopeChannel(ctx as any, Number(row.channelId), Permission.UpdateSettings).ok) return res.status(403).json({ error: 'Insufficient permissions for that channel' });
        const goal = cleanGoal(body || {}, { name: row.name, type: (row.type || 'page') as any, urlPattern: row.urlPattern, target: row.target || '', valueMinor: row.valueMinor, enabled: row.enabled });
        if ('error' in goal) return res.status(400).json({ error: goal.error });
        if (goal.type !== 'page' && !VisitorAnalyticsPlugin.hasPremiumAccess()) return res.status(402).json(premiumFeatureError('vendure-plugin-visitor-analytics'));
        Object.assign(row, goal);
        const saved = await repo.save(row);
        this.tracking.invalidateGoalCache();
        return res.json({ goal: saved });
    }

    /** Admin: delete a goal. */
    @Delete('goals/:id')
    async deleteGoal(@Ctx() ctx: RequestContext, @Param('id') idParam: string, @Res() res: Response) {
        if (!requireAdmin(ctx, res, [Permission.UpdateSettings])) return;
        const id = Number.parseInt(idParam, 10);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad id' });
        const repo = this.connection.rawConnection.getRepository(ConversionGoal);
        const row = await repo.findOne({ where: { id } });
        if (row && !scopeChannel(ctx as any, Number(row.channelId), Permission.UpdateSettings).ok) return res.status(403).json({ error: 'Insufficient permissions for that channel' });
        const result = await repo.delete({ id });
        this.tracking.invalidateGoalCache();
        return res.json({ ok: !!(result.affected && result.affected > 0) });
    }

    /** Admin: per-goal completions, unique visitors and value over the last N days (default 30). */
    @Get('goals/stats')
    async goalsStats(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        const days = Math.min(Math.max(parseInt(String((req.query as any).days || '30'), 10) || 30, 1), 365);
        const scopedGoalChannel = this.scopedChannel(ctx, req, res);
        if (scopedGoalChannel === undefined) return;
        const channelId = scopedGoalChannel ?? 1;
        return res.json({ days, channelId, premium: VisitorAnalyticsPlugin.hasPremiumAccess(), goals: await this.goals.stats(channelId, days) });
    }

    /** Admin: ready-made goals from recent traffic (premium). */
    @Get('goals/suggestions')
    async goalSuggestions(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        if (!requireAdmin(ctx, res)) return;
        if (!VisitorAnalyticsPlugin.hasPremiumAccess()) return res.status(402).json(premiumFeatureError('vendure-plugin-visitor-analytics'));
        const scoped = this.scopedChannel(ctx, req, res);
        if (scoped === undefined) return;
        return res.json({ suggestions: await this.goals.suggestions(scoped ?? 1) });
    }

    /** Admin: CSV export of recent visitor events with all enrichment. */
    @Get('visitors/export.csv')
    async exportCsv(@Ctx() ctx: RequestContext, @Req() req: Request, @Res() res: Response) {
        noStore(res);
        if (!requireAdmin(ctx, res)) return;
        if (!VisitorAnalyticsPlugin.hasPremiumAccess()) {
            return res.status(402).json(premiumFeatureError('vendure-plugin-visitor-analytics'));
        }
        const days = Math.min(Math.max(parseInt(String((req.query as any).days || '7'), 10) || 7, 1), 90);
        const channelId = this.scopedChannel(ctx, req, res);
        if (channelId === undefined) return;
        const w = channelWhere(channelId);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="visitors-${new Date().toISOString().slice(0, 10)}.csv"`);
        const esc = (v: any): string => {
            if (v === null || v === undefined) return '';
            let s = String(v);
            if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // no formulas in Excel/Sheets
            s = s.replace(/"/g, '""');
            return /[",\n]/.test(s) ? `"${s}"` : s;
        };
        res.write('createdAt,visitorId,sessionId,customerId,channelId,type,url,title,referrerDomain,country,region,city,browser,os,device,isBot,goalId,utmSource,utmMedium,utmCampaign\n');
        // Streamed in id-ordered chunks: the export used to materialise up to
        // 200 000 rows before writing the first byte.
        const CHUNK = 5000;
        const MAX_ROWS = 200_000;
        let lastId = 0;
        let written = 0;
        while (written < MAX_ROWS) {
            const rows: any[] = await adapterFor(this.connection.rawConnection).query(
                `SELECT id, \`createdAt\`, \`visitorId\`, \`sessionId\`, \`customerId\`, \`channelId\`,
                        type, url, title, \`referrerDomain\`,
                        country, region, city, browser, os, device,
                        \`isBot\`, \`goalId\`, \`utmSource\`, \`utmMedium\`, \`utmCampaign\`
                 FROM visitor_event
                 WHERE id > ? AND \`createdAt\` >= DATE_SUB(NOW(), INTERVAL ? DAY) ${w.sql}
                 ORDER BY id
                 LIMIT ?`,
                [lastId, days, ...w.params, Math.min(CHUNK, MAX_ROWS - written)],
            );
            if (!rows.length) break;
            let out = '';
            for (const r of rows) {
                out += [
                    esc(r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt),
                    esc(r.visitorId), esc(r.sessionId), esc(r.customerId), esc(r.channelId),
                    esc(r.type), esc(r.url), esc(r.title), esc(r.referrerDomain),
                    esc(r.country), esc(r.region), esc(r.city), esc(r.browser), esc(r.os), esc(r.device),
                    esc(r.isBot === true ? 1 : r.isBot === false ? 0 : r.isBot), esc(r.goalId),
                    esc(r.utmSource), esc(r.utmMedium), esc(r.utmCampaign),
                ].join(',') + '\n';
            }
            lastId = Number(rows[rows.length - 1].id);
            written += rows.length;
            if (!res.write(out)) await drained(res);
            if (res.destroyed || res.writableEnded) return;
        }
        return res.end();
    }
}
