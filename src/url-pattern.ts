// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Cheap URL glob matcher used by ConversionGoal.
 *
 *   `*`  — match zero or more chars within a path segment
 *   `**` — match zero or more segments (the `/` separator inclusive)
 *   anything else is a literal character (case-insensitive)
 *
 * Patterns are compiled to a RegExp once and cached so the matcher is
 * cheap on the hot ingest path.
 */
const cache = new Map<string, RegExp>();
const STAR_STAR = '__DOUBLE_STAR__';

function compile(pattern: string): RegExp {
    const cached = cache.get(pattern);
    if (cached) return cached;
    let s = pattern.replace(/\*\*/g, STAR_STAR);
    s = s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(/\*/g, '[^/]*');
    s = s.split(STAR_STAR).join('.*');
    const re = new RegExp(`^${s}$`, 'i');
    cache.set(pattern, re);
    return re;
}

export function matchUrl(pattern: string, url: string): boolean {
    if (!pattern || !url) return false;
    try {
        return compile(pattern).test(url);
    } catch {
        return false;
    }
}

/**
 * Whole-value glob for form and payment goal targets: `*` matches anything
 * (including `/`), everything else literally, case-insensitive. An empty
 * glob matches every value.
 */
export function globMatch(glob: string, value: string): boolean {
    if (!glob) return true;
    const re = new RegExp(`^${glob.split('*').map(p => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`, 'i');
    return re.test(value || '');
}
