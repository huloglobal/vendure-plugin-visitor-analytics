// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Controller, Get, Query } from '@nestjs/common';
import { Ctx, RequestContext, Allow, Permission, ForbiddenError } from '@vendure/core';
import { assertAdminApiSession } from './admin-session';
import { scopeChannel, singleChannel } from './channel-scope';
import { JourneyBuffsService } from './journey-buffs.service';

function channelOrThrow(ctx: RequestContext, raw: unknown): number {
    const ch = singleChannel(ctx as any, raw);
    if (ch == null) throw new ForbiddenError();
    return ch;
}

function clampQ(raw: any, fallback: number, min: number, max: number): number {
    const n = parseInt(String(raw ?? ''), 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

@Controller('ees')
export class JourneyBuffsController {
    constructor(private readonly service: JourneyBuffsService) {}

    /** GET /ees/journey/rage-clicks?days=7&channelId=1&limit=20 */
    @Get('journey/rage-clicks')
    @Allow(Permission.ReadCustomer)
    async rage(
        @Ctx() ctx: RequestContext,
        @Query('days') d?: string,
        @Query('channelId') ch?: string,
        @Query('limit') l?: string,
    ) {
        assertAdminApiSession(ctx);
        const items = await this.service.rageClickHotSpots(
            clampQ(d, 7, 1, 365), channelOrThrow(ctx, ch), clampQ(l, 20, 1, 200),
        );
        return { items };
    }

    /** GET /ees/journey/dead-clicks?days=7&channelId=1&limit=20 */
    @Get('journey/dead-clicks')
    @Allow(Permission.ReadCustomer)
    async dead(
        @Ctx() ctx: RequestContext,
        @Query('days') d?: string,
        @Query('channelId') ch?: string,
        @Query('limit') l?: string,
    ) {
        assertAdminApiSession(ctx);
        const items = await this.service.deadClickHotSpots(
            clampQ(d, 7, 1, 365), channelOrThrow(ctx, ch), clampQ(l, 20, 1, 200),
        );
        return { items };
    }

    /** GET /ees/journey/session-summary?visitorId=abc&limit=25 */
    @Get('journey/session-summary')
    @Allow(Permission.ReadCustomer)
    async summary(
        @Ctx() ctx: RequestContext,
        @Query('visitorId') v?: string,
        @Query('limit') l?: string,
    ) {
        assertAdminApiSession(ctx);
        const visitorId = String(v || '').trim();
        if (!visitorId) return { error: 'visitorId-required' };
        const scope = scopeChannel(ctx as any, null);
        if (!scope.ok) throw new ForbiddenError();
        const items = await this.service.sessionSummary(visitorId.slice(0, 64), clampQ(l, 25, 1, 200), scope.channelId);
        return { visitorId, items };
    }
}
