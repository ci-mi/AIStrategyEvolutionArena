// Static exports can omit optional companions. Python's standard static server
// publishes directory indexes, so discover missing paths without a failed GET.
// Hosts that only serve files still work through a direct request.
export function hasDirectoryIndex(response) {
    return /^SimpleHTTP\//i.test(response.headers.get('Server') ?? '') ||
        /<\.\/>;\s*rel="index"/i.test(response.headers.get('Link') ?? '');
}

export function optionalArtifacts(base, indexed) {
    const root = new URL('.', base);
    const indexes = new Map();
    async function listing(dir, signal) {
        const response = await fetch(dir, {signal});
        if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) return null;
        const html = await response.text();
        if (!/<title>Directory listing for /i.test(html)) return null;
        const template = document.createElement('template');
        template.innerHTML = html;
        return new Set(Array.from(template.content.querySelectorAll('a[href]'),
            link => new URL(link.getAttribute('href'),dir).href));
    }
    return async (url, signal) => {
        const target = new URL(url,root);
        if (indexed && target.href.startsWith(root.href)) {
            const parts = target.pathname.slice(root.pathname.length).split('/');
            let directory = root.href;
            for (const [i,part] of parts.entries()) {
                if (!indexes.has(directory)) indexes.set(directory,listing(directory,signal));
                const entries = await indexes.get(directory);
                if (!entries) break;
                const next = new URL(part+(i===parts.length-1?'':'/'),directory).href;
                if (!entries.has(next)) throw Error('运行目录中没有 '+decodeURIComponent(part));
                directory = next;
            }
        }
        const response = await fetch(target,{signal});
        if (!response.ok) throw Error('读取失败（HTTP '+response.status+'）');
        return response;
    };
}
