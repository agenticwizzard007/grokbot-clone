import { HANDOFF_PROMPT_SECTION } from './handoff-prompt.js';
/** Review fitting changes only the model request, never its frozen evidence or publication fences. */
export class ReviewInputTooLarge extends Error {
    constructor(readonly minimum: number, readonly budget: number) {
        super(`Review input too large: minimum ${minimum} estimated tokens; input budget ${budget} tokens. Increase the review input budget or reduce the fixed review context.`);
    }
}
const system = (item: any) => item?.role === 'system' || item?.role === 'developer';
const omitted = { role: 'user', content: '[Older transcript turns omitted to fit the review input budget. Use session_search for original evidence. Do not infer facts from omitted content.]' };

/** Strip only known server-authored business sections, never headings inside the
 * owner's charter or arbitrary system messages. Review tools/context are supplied separately. */
export function reviewSystemContext(text: string): string {
    if (!/^You are [^\n]*, a Bot on [^\n]*Swarm team:/.test(text)
        || !text.includes('\n## How you work\n') || !text.includes('\n## Style\n')) return text;
    // The live loop appends its business catalog after the generated timestamp.
    const stamp = [...text.matchAll(/\nCurrent time: \d{4}-\d\d-\d\dT[^\n]+/g)].at(-1);
    const manifest = stamp ? text.indexOf('\n## Available tools\n', stamp.index! + stamp[0].length) : -1;
    if (manifest >= 0) text = text.slice(0, manifest);
    const ownerStart = text.search(/\n## (?:Your persistent charter \(AGENTS\.md\)|Instructions from the user)\n/);
    const prefix = ownerStart < 0 ? text : text.slice(0, ownerStart), owner = ownerStart < 0 ? '' : text.slice(ownerStart);
    const business = new Set(['How you work', 'Work efficiently', 'Unexpected screens and recovery',
        'Appearance and dashboards', 'Profile and optional dashboard suggestion', 'Your own app and your screen',
        'Your routines', 'What you remember', 'Your skills']);
    const sections = prefix.split(/(?=^## )/m).filter(section => !business.has(section.match(/^## ([^\n]+)/)?.[1] ?? ''));
    return sections.join('')
        .replace(/^Current operational team state \(execution finished is not acceptance or user delivery\):\n\{[^\n]*\}(?=\n|$)/m,
            '[Foreground operational team state omitted from this knowledge review.]')
        .replace(/^Native Swarm account state \(authoritative configuration and recorded observations\):\n[^\n]+\n\{[^\n]*\}(?=\n|$)/m,
            '[Foreground platform inventory omitted; review configuration is supplied by the runtime.]')
        .replace(HANDOFF_PROMPT_SECTION, HANDOFF_PROMPT_SECTION.split(' Use read_handoff')[0]) + owner;
}

/** Keep complete user turns, including their tool calls/results, so pruning cannot orphan calls. */
function turns(history: any[]): any[][] {
    const result: any[][] = [];
    for (const item of history) {
        if (item?.role === 'user' || !result.length) result.push([]);
        result.at(-1)!.push(item);
    }
    return result;
}
function excerpt(turn: any[], chars: number) {
    // A single huge latest turn can still contain useful evidence. Quote bounded excerpts,
    // not partial executable tool-call items. Source anchors still refer to the full originals.
    const recent = turn.length > 6 ? [turn[0], ...turn.slice(-5)] : turn;
    const entries = recent.map(item => {
        const raw = JSON.stringify(item);
        const text = raw.length <= chars ? raw : `${raw.slice(0, Math.floor(chars / 2))}\n[${raw.length - chars} characters omitted]\n${raw.slice(-Math.ceil(chars / 2))}`;
        return { role: item.role ?? item.type ?? 'observation', excerpt: text };
    });
    return { role: 'user', content: '[Recent transcript excerpts, evidence only. Some messages or content may be omitted. Use session_search before relying on missing details.]\n' + JSON.stringify(entries) };
}
export function fitReviewInput(input: {
    transcript: any[]; instructions: any; work: any[]; remaining: number;
    estimate: (history: any[]) => number;
}) {
    const { transcript, instructions, work, remaining, estimate } = input;
    const originalSystems = transcript.filter(system).map(item => typeof item.content === 'string'
        ? { ...item, content: reviewSystemContext(item.content) } : item), groups = turns(transcript.filter(item => !system(item)));
    let systems = originalSystems, systemExcerpted = false;
    const build = (dialogue: any[]) => [...systems, ...dialogue, instructions, ...work];
    const full = build(groups.flat()), before = estimate(full);
    const result = (history: any[], droppedTurns = 0, excerpted = false) => ({ history, before, estimate: estimate(history), droppedTurns, excerpted: excerpted || systemExcerpted });
    if (remaining <= 0) return result(full);
    const last = groups.at(-1) ?? [];
    const minimumInput = () => {
        const lastFull = build(last), tiny = build(last.length ? [excerpt(last, 128)] : []);
        return estimate(lastFull) <= estimate(tiny) ? lastFull : tiny;
    };
    // Foreground orchestration context can exceed an entire review's per-request share.
    // Keep small policies intact; mark bounded excerpts of oversized context explicitly.
    // Review instructions, scoped knowledge and server-enforced write guards stay intact.
    if (estimate(minimumInput()) > remaining && systems.length) {
        const compactSystems = (chars: number) => originalSystems.map(item => {
            const raw = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
            if (raw.length <= chars) return item;
            return { role: item.role, content: '[Originating system context excerpted for a bounded knowledge review. Omitted context is unavailable here. Do not infer permissions or standing preferences from missing content.]\n'
                + raw.slice(0, Math.floor(chars / 2)) + '\n[Context omitted]\n' + raw.slice(-Math.ceil(chars / 2)) };
        });
        let low = 128, high = Math.max(128, ...originalSystems.map(item => JSON.stringify(item).length));
        systems = compactSystems(low);
        if (estimate(minimumInput()) > remaining) throw new ReviewInputTooLarge(estimate(minimumInput()), remaining);
        while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            systems = compactSystems(mid);
            if (estimate(minimumInput()) <= remaining) low = mid; else high = mid - 1;
        }
        systems = compactSystems(low); systemExcerpted = true;
    }
    const minimal = minimumInput(), minimum = estimate(minimal), target = remaining;
    if (minimum > remaining) throw new ReviewInputTooLarge(minimum, remaining);
    if (before <= target) return result(full);
    const suffix = (start: number) => build([...(start ? [omitted] : []), ...groups.slice(start).flat()]);
    if (groups.length && estimate(suffix(groups.length - 1)) <= target) {
        let low = 0, high = groups.length - 1;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (estimate(suffix(mid)) <= target) high = mid; else low = mid + 1;
        }
        return result(suffix(low), low);
    }
    // Preserve an oversized latest turn as explicit excerpts. Review instructions and
    // scoped knowledge are never truncated.
    let low = 128, high = 4096;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimate(build([excerpt(last, mid)])) <= target) low = mid; else high = mid - 1;
    }
    const compact = build(last.length ? [excerpt(last, low)] : []);
    return estimate(compact) <= target ? result(compact, Math.max(0, groups.length - 1), true) : result(minimal, Math.max(0, groups.length - 1), true);
}

/** Limit review result growth without changing the durable tool result or call pairing. */
export function reviewResultVisibility(output: unknown, maxChars = 2048) {
    const text = typeof output === 'string' ? output : JSON.stringify(output) ?? '';
    if (text.length <= maxChars) return { text, output: text, ranges: [[0, text.length]] };
    const marker = '\n[Review tool result truncated. Do not overwrite unseen content. Narrow the lookup, use a targeted patch, or defer the change.]\n';
    const keep = Math.max(0, maxChars - marker.length);
    const head = Math.floor(keep * .75), tail = text.length - Math.ceil(keep * .25);
    return { text, output: text.slice(0, head) + marker + text.slice(tail), ranges: [[0, head], [tail, text.length]] };
}

/** Decode only complete source characters within visible JSON spans. Matching the
 * escaped transport text could mistake the "t" in a tab escape for a seen letter. */
export function visibleReviewRead(returned: ReturnType<typeof reviewResultVisibility>, value: string) {
    const encoded = JSON.stringify(value), start = returned.text.indexOf(encoded);
    if (start < 0) return { full: false, visible: [] as string[] };
    if (returned.ranges.some(([from, to]) => from <= start && to >= start + encoded.length))
        return { full: true, visible: [value] };
    const visible = returned.ranges.map(() => '');
    let at = start + 1;
    for (const char of value) {
        const end = at + JSON.stringify(char).length - 2;
        returned.ranges.forEach(([from, to], index) => { if (from <= at && end <= to) visible[index] += char; });
        at = end;
    }
    return { full: false, visible: visible.filter(Boolean) };
}
