/** Review fitting changes only the model request, never its frozen evidence or publication fences. */
export class ReviewInputTooLarge extends Error {
    constructor(readonly minimum: number, readonly budget: number) {
        super(`Review input too large: minimum ${minimum} estimated tokens; input budget ${budget} tokens. Increase the review input budget or reduce the fixed review context.`);
    }
}
const system = (item: any) => item?.role === 'system' || item?.role === 'developer';
const omitted = { role: 'user', content: '[Older transcript turns omitted to fit the review input budget. Use session_search for original evidence. Do not infer facts from omitted content.]' };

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
    estimate: (history: any[]) => number; reserveNextStep: boolean;
}) {
    const { transcript, instructions, work, remaining, estimate } = input;
    const systems = transcript.filter(system), groups = turns(transcript.filter(item => !system(item)));
    const build = (dialogue: any[]) => [...systems, ...dialogue, instructions, ...work];
    const full = build(groups.flat()), before = estimate(full);
    const result = (history: any[], droppedTurns = 0, excerpted = false) => ({ history, before, estimate: estimate(history), droppedTurns, excerpted });
    if (remaining <= 0) return result(full);
    const last = groups.at(-1) ?? [];
    const lastFull = build(last), tiny = build(last.length ? [excerpt(last, 128)] : []);
    const minimal = estimate(lastFull) <= estimate(tiny) ? lastFull : tiny;
    const minimum = estimate(minimal);
    if (minimum > remaining) throw new ReviewInputTooLarge(minimum, remaining);
    // At most 80% of remaining input, with room for another minimum request and a
    // management result on the first step. This budget is aggregate across model calls.
    const target = Math.max(minimum, Math.min(Math.floor(remaining * .8), input.reserveNextStep ? remaining - minimum - 2048 : remaining));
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
    // Preserve an oversized latest turn as explicit excerpts. Systems, review instructions,
    // scoped knowledge and this review's own tool results are never truncated.
    let low = 128, high = 4096;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimate(build([excerpt(last, mid)])) <= target) low = mid; else high = mid - 1;
    }
    const compact = build(last.length ? [excerpt(last, low)] : []);
    return estimate(compact) <= target ? result(compact, Math.max(0, groups.length - 1), true) : result(minimal, Math.max(0, groups.length - 1), minimal === tiny);
}
