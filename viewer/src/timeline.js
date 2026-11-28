const severity = ['KILL', 'ATTACK', 'BROADCAST', 'REPRODUCE', 'STARVE'];
const colors = ['#FF4D6A', '#FB923C', '#38BDF8', '#A3E635', '#94A3B8'];

// First tick strictly after the playhead, or last tick strictly before it.
export function adjacentTick(ticks, current, direction) {
    let lo = 0, hi = ticks.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ticks[mid] < current || (direction > 0 && ticks[mid] === current)) lo = mid + 1;
        else hi = mid;
    }
    return ticks[direction > 0 ? lo : lo - 1] ?? null;
}

export function timelinePainter(canvas) {
    let previousIndex, previousFilter;
    let previousWidth, previousHeight, previousRatio;
    return (index, filter) => {
        if (!index) return;
        const width = canvas.clientWidth, height = canvas.clientHeight;
        const ratio = window.devicePixelRatio || 1;
        if (!width || !height || (previousIndex === index && previousFilter === filter &&
            previousWidth === width && previousHeight === height && previousRatio === ratio)) return;
        previousIndex = index;
        previousFilter = filter;
        previousWidth = width;
        previousHeight = height;
        previousRatio = ratio;
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
        const ctx = canvas.getContext('2d');
        ctx.scale(canvas.width / width, canvas.height / height);
        const buckets = new Uint8Array(width).fill(severity.length);
        const summaries = index.frameSummaries;
        const last = Math.max(1, summaries.length - 1);
        for (const [tick, summary] of summaries.entries()) {
            if (!summary.count || (filter !== 'ALL' && !summary.types.includes(filter))) continue;
            const column = Math.round(tick / last * (width - 1));
            buckets[column] = Math.min(buckets[column], severity.indexOf(filter === 'ALL' ? summary.severity : filter));
        }
        for (let x = 0; x < width; x++) {
            if (buckets[x] === severity.length) continue;
            ctx.fillStyle = colors[buckets[x]];
            ctx.fillRect(x, 0, 1, height);
        }
    };
}
