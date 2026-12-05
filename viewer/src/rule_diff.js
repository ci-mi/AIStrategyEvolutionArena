function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    return Array.isArray(a) === Array.isArray(b) && Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every(k => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

// Conditions are a conjunction. Match unchanged predicates first, then pair
// unmatched predicates on the same sensor before reporting additions/removals.
export function conditionDiff(before, after) {
    const remaining = [...after];
    const unmatched = before.filter(old => {
        const match = remaining.findIndex(next => equal(old,next));
        if (match < 0) return true;
        remaining.splice(match,1);
        return false;
    });
    const changes = unmatched.map(old => {
        const index = remaining.findIndex(next => next.metric === old.metric);
        return index < 0 ? {before:old} : {before:old, after:remaining.splice(index,1)[0]};
    });
    return changes.concat(remaining.map(next => ({after:next})));
}

export function ruleDiff(parent, child) {
    const old = new Map(parent.rules.map(r => [r.id, r]));
    const next = new Map(child.rules.map(r => [r.id, r]));
    const modified = [];
    for (const [id, rule] of next) {
        if (!old.has(id)) continue;
        const changes = [];
        for (const field of ['priority', 'weight', 'conditions', 'action', 'condition_groups', 'set_state', 'set_reg']) {
            const before = old.get(id)[field], after = rule[field];
            if (!equal(before, after)) changes.push({field, before, after});
        }
        if (changes.length) modified.push({id, changes});
    }
    return {added: child.rules.filter(r => !old.has(r.id)), removed: parent.rules.filter(r => !next.has(r.id)), modified};
}
