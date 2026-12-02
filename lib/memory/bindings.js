export const memoryBindings = new WeakMap();
export function bindMemory(agent, binding) {
    memoryBindings.set(agent, binding);
}
export function memoryBindingOf(agent) {
    if (typeof agent !== 'object' || agent === null)
        return undefined;
    return memoryBindings.get(agent);
}
//# sourceMappingURL=bindings.js.map