/**
 * scope 提取工具
 *
 * 从 SDK 命令上下文中提取 scope + peerId。
 */
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';

/**
 * 从命令上下文提取 scope + peerId
 */
export function getScopePeer(
  cmdCtx: SlashCommandHandlerContext,
): { scope: 'c2c' | 'group'; peerId: string } | undefined {
  const msg = cmdCtx.message;
  const scope = msg.kind === 'group' ? 'group' : 'c2c';
  if (scope === 'group') {
    // 群命令缺 group_openid 时不能拿 senderId 顶替：会写出假群 key，
    // 后续 /new、/preset 会把它持久化到 prefs。
    const groupOpenid = (msg as unknown as Record<string, unknown>).groupOpenid;
    if (typeof groupOpenid !== 'string' || groupOpenid === '') return undefined;
    return { scope, peerId: groupOpenid };
  }
  return { scope, peerId: msg.senderId };
}
