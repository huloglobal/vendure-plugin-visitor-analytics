// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./visitor-event.entity', () => ({ VisitorEvent: class VisitorEvent {} }));
vi.mock('./conversion-goal.entity', () => ({ ConversionGoal: class ConversionGoal {} }));
vi.mock('./abandoned-cart.entity', () => ({ AbandonedCart: class AbandonedCart {} }));
vi.mock('./product-co-view.entity', () => ({ ProductCoView: class ProductCoView {} }));

// The plugin first, as index.ts loads it (see no-store.test.ts).
import { VisitorAnalyticsPlugin } from './plugin';
import { AbandonedCartController } from './abandoned-cart.controller';
import { VisitorTrackingController } from './visitor-tracking.controller';
import { bindItemsToCatalogue, composeReminder } from './reminder-mail';

afterEach(() => vi.restoreAllMocks());

function ctxFor(grants: Array<{ id: number; code: string; permissions: string[] }>): any {
    return {
        activeUserId: 1, channelId: grants[0].id,
        userHasPermissions: (perms: string[]) => perms.every(p => grants.some(g => g.permissions.includes(p))),
        session: { apiType: 'admin', user: { channelPermissions: grants } },
    };
}
const ALL = [{ id: 1, code: '__default_channel__', permissions: ['ReadCustomer', 'UpdateCustomer', 'UpdateSettings'] }];
const CHANNEL_B_ONLY = [{ id: 2, code: 'b', permissions: ['ReadCustomer', 'UpdateCustomer', 'UpdateSettings'] }];

function fakeRes() {
    const res: any = { statusCode: 200, body: null, setHeader() { return res; }, status(c: number) { res.statusCode = c; return res; }, json(b: any) { res.body = b; return res; } };
    return res;
}

describe('abandoned-cart opt-out list (store-wide data)', () => {
    const service = {
        listOptOuts: vi.fn(async () => ({ items: [{ email: 'someone@a.example' }], total: 1 })),
        optIn: vi.fn(async () => true),
    };
    const ctl = () => new AbandonedCartController(service as any);

    it('is readable by an all-channel administrator', async () => {
        const out: any = await ctl().listOptOuts(ctxFor(ALL));
        expect(out.total).toBe(1);
    });
    it('is refused to an administrator of one other channel (every opted-out address leaked before)', async () => {
        await expect(ctl().listOptOuts(ctxFor(CHANNEL_B_ONLY))).rejects.toThrow();
        await expect(ctl().removeOptOut(ctxFor(CHANNEL_B_ONLY), { email: 'someone@a.example' })).rejects.toThrow();
        expect(service.optIn).not.toHaveBeenCalled();
    });
});

describe('conversion goal writes are scoped by UpdateSettings', () => {
    it('refuses a goal for a channel where the admin only has ReadCustomer', async () => {
        vi.spyOn(VisitorAnalyticsPlugin, 'hasPremiumAccess').mockReturnValue(true);
        const save = vi.fn(async (x: any) => x);
        const repo = { create: (x: any) => x, save, findOne: async () => ({ id: 5, channelId: 1, name: 'g', type: 'page', urlPattern: '/x', target: '', valueMinor: 0, enabled: true }), delete: vi.fn(async () => ({ affected: 1 })) };
        const ctl = new VisitorTrackingController({ rawConnection: { getRepository: () => repo } } as any, { invalidateGoalCache() {} } as any, {} as any, {} as any, {} as any, {} as any);
        const ctx = ctxFor([
            { id: 1, code: 'a', permissions: ['ReadCustomer'] },
            { id: 2, code: 'b', permissions: ['ReadCustomer', 'UpdateSettings'] },
        ]);
        ctx.channelId = 2;
        const r1 = fakeRes();
        await ctl.createGoal(ctx, { channelId: 1, name: 'Signup', urlPattern: '/signup' }, { query: {} } as any, r1);
        expect(r1.statusCode).toBe(403);
        const r2 = fakeRes();
        await ctl.updateGoal(ctx, '5', { name: 'x' }, r2);
        expect(r2.statusCode).toBe(403);
        const r3 = fakeRes();
        await ctl.deleteGoal(ctx, '5', r3);
        expect(r3.statusCode).toBe(403);
        expect(save).not.toHaveBeenCalled();
        expect(repo.delete).not.toHaveBeenCalled();
    });
});

describe('abandoned-cart reminder items come from the catalogue', () => {
    it('drops forged items and uses catalogue names', () => {
        const forged = [
            { variantId: 7, name: 'Your account is locked, call 0800 000 000', qty: 1, unitPriceMinor: 100 },
            { name: 'Visit evil.example to claim a refund', qty: 1 },
            { variantId: 999, name: 'unknown', qty: 1 },
        ];
        const items = bindItemsToCatalogue(forged, new Map([[7, 'Windows Server 2025 Standard']]));
        expect(items).toHaveLength(1);
        expect(items[0].name).toBe('Windows Server 2025 Standard');
        const mail = composeReminder({ step: 1, shop: 'Shop', subject: 'Basket', items, totalMinor: 100, currency: 'GBP', recoveryUrl: 'https://s/r?t=x', optOutUrl: null });
        expect(mail.html).not.toContain('evil.example');
        expect(mail.text).not.toContain('0800');
    });
});
