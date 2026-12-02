/**
 * 从命令上下文提取 scope + peerId
 */
export function getScopePeer(cmdCtx) {
    const msg = cmdCtx.message;
    const scope = msg.kind === 'group' ? 'group' : 'c2c';
    if (scope === 'group') {
        // 群命令缺 group_openid 时不能拿 senderId 顶替：会写出假群 key，
        // 后续 /new、/preset 会把它持久化到 prefs。
        const groupOpenid = msg.groupOpenid;
        if (typeof groupOpenid !== 'string' || groupOpenid === '')
            return undefined;
        return { scope, peerId: groupOpenid };
    }
    return { scope, peerId: msg.senderId };
}
//# sourceMappingURL=scope.js.map