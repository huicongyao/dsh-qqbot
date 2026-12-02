import { memoryBindingOf } from "./bindings.js";
import { renderEntry } from "./entries.js";
import { MEMORY_TARGETS, isValidPersonTail } from "./store.js";
export const MEMORY_TOOL_NAME = 'memory';
const DESCRIPTION = '这个群的长期记忆（跨会话、跨重启）。action=add 存一条，target 决定存哪：'
    + 'profile=这个群（黑话、梗、群规、氛围、答应过的事）、person=某个人（偏好、外号、雷点，用 4 位尾号）、'
    + 'self=关于你自己的（外号、糗事）、log=当天流水（不注入，将来只能靠 search 找，别拿它当档案）。'
    + '什么时候该动：有人提「上次/之前/你说过」→ 先 search 再答；有人自我介绍、说喜好、立规矩 → person / profile add；'
    + '答应了别人什么事 → profile add；群里冒出新梗或黑话 → profile add。'
    + 'patch 改一条里的一段（old_text 要唯一），remove 删一整条，read 看，list 列。'
    + '人的事写 person，群的事写 profile：换个人说也成立的是群的事。'
    + '只记真正值得跨会话记住的东西；别记互怼、别人的私事、行为规则，也别每句都存。';
function asTarget(input) {
    return MEMORY_TARGETS.find((target) => target === input);
}
function ok(message, extra = {}) {
    return { ok: true, message, ...extra };
}
function fail(message, extra = {}) {
    return { ok: false, message, ...extra };
}
/** 注册 memory 工具（tools 服务缺失时优雅降级） */
export function registerMemoryTool(ctx, logger) {
    const tools = ctx.get('tools');
    if (!tools?.register) {
        logger.warn('im-qqbot: tools 服务不可用，memory 工具未注册');
        return;
    }
    const definition = {
        name: MEMORY_TOOL_NAME,
        description: DESCRIPTION,
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['add', 'patch', 'remove', 'search', 'read', 'list'],
                    description: '要做什么',
                },
                target: {
                    type: 'string',
                    enum: ['profile', 'person', 'self', 'log'],
                    description: '写到哪里；add/patch/remove/read 需要',
                },
                person: {
                    type: 'string',
                    description: 'target=person 时的 4 位尾号：传消息里「…」后面那四位，不要带省略号；content 里要写昵称，格式「昵称：事实」',
                },
                content: {
                    type: 'string',
                    description: 'add 的整条内容；patch 的替换文本',
                },
                old_text: {
                    type: 'string',
                    description: 'patch/remove 用的唯一定位片段，从记忆原文里抄',
                },
                query: {
                    type: 'string',
                    description: 'search 的关键词',
                },
                days: {
                    type: 'number',
                    description: 'search 只找最近 N 天',
                },
            },
            required: ['action'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    ok: { type: 'boolean' },
                    message: { type: 'string' },
                    usage: { type: 'string' },
                    entries: { type: 'array', items: { type: 'string' } },
                },
                required: ['ok', 'message'],
                additionalProperties: false,
            },
            render: (_args, value) => {
                const v = value;
                const usage = v.usage === undefined ? '' : `（${v.usage}）`;
                return [{ type: 'text', text: `${v.message}${usage}` }];
            },
        },
        async execute(args, exec) {
            if (Array.isArray(args) || typeof args !== 'object' || args === null)
                return fail('参数必须是一个对象');
            const parsed = args;
            const binding = memoryBindingOf(exec.agent);
            if (binding === undefined) {
                return fail('memory 不可用：当前会话没有群记忆（可能未启用，或不在群里）');
            }
            const { store, injector } = binding;
            const action = typeof parsed.action === 'string' ? parsed.action.trim() : '';
            // 尾号必须用字符串：数字会丢前导零（"0030" → 30），写到另一个人头上
            // 消息标签里是「…030E」，模型照抄会带省略号；入口直接剥掉，别让它反复重试
            const personRaw = parsed.person;
            const person = typeof personRaw === 'string' ? personRaw.trim().replace(/^[….…]+/, '') : undefined;
            if (personRaw !== undefined && person === undefined) {
                return fail('person 尾号要用字符串传（例如 "0030"），数字会丢前导零');
            }
            const contentArg = typeof parsed.content === 'string' ? parsed.content : '';
            const oldTextArg = typeof parsed.old_text === 'string' ? parsed.old_text : '';
            const knownActions = ['add', 'patch', 'remove', 'search', 'read', 'list'];
            if (action === '')
                return fail('需要 action：add / patch / remove / search / read / list');
            if (!knownActions.includes(action))
                return fail(`未知 action "${action}"，可选：add / patch / remove / search / read / list`);
            try {
                if (action === 'list') {
                    const files = store.list();
                    if (files.length === 0)
                        return ok('还没有记忆');
                    return ok(files.map((file) => {
                        // 真值判断：store 端用 || undefined 压过空串，但别依赖这个不变量
                        const name = file.name ? `（${file.name}）` : '';
                        return `${file.file}${name}：${file.lines} 条`;
                    }).join('\n'));
                }
                if (action === 'search') {
                    const query = typeof parsed.query === 'string' ? parsed.query.trim() : '';
                    if (query === '')
                        return fail('search 需要 query（字符串）');
                    // days 非法时不要静默关掉/改变过滤语义：非有限数一律当没传
                    // days=0 在本地时区下会变成「今天之后」，稳定返回 0 条；所以只接受正数，0 当没传
                    const daysRaw = parsed.days;
                    const days = typeof daysRaw === 'number' && Number.isFinite(daysRaw) && daysRaw > 0
                        ? daysRaw
                        : undefined;
                    const hits = store.search(query, days);
                    if (hits.length === 0)
                        return ok(`没有找到和 "${query}" 相关的记忆`);
                    return ok(hits.map((hit) => `[${hit.date}] ${hit.text}（${hit.file}）`).join('\n'));
                }
                const target = asTarget(parsed.target);
                if (target === undefined) {
                    return fail(`需要 target，可选：${MEMORY_TARGETS.join(' / ')}`);
                }
                if (action === 'read') {
                    if (target === 'person' && (person === undefined || !isValidPersonTail(person))) {
                        return fail('read person 需要合法尾号：传「…」后面那四位，不要带省略号，例如 030E');
                    }
                    const entries = store.read(target, person);
                    if (entries.length === 0)
                        return ok('（空）');
                    return ok(entries.map(renderEntry).join('\n'));
                }
                if (action === 'add' || action === 'patch' || action === 'remove') {
                    const oldText = oldTextArg.trim();
                    const content = contentArg.trim();
                    let result;
                    if (action === 'add') {
                        if (content === '')
                            return fail('add 需要 content');
                        result = store.add(target, content, person);
                    }
                    else if (action === 'patch') {
                        if (oldText === '')
                            return fail('patch 需要 old_text');
                        if (content === '')
                            return fail('patch 需要 content');
                        result = store.patch(target, oldText, content, person);
                    }
                    else {
                        if (oldText === '')
                            return fail('remove 需要 old_text');
                        result = store.remove(target, oldText, person);
                    }
                    // 写失败也要 invalidate：文件可能已被人工改过，下一轮该重新读。
                    injector.invalidate();
                    const detail = {};
                    if (result.usage !== undefined)
                        detail.usage = result.usage;
                    if (result.entries !== undefined)
                        detail.entries = result.entries;
                    return result.ok ? ok(result.message, detail) : fail(result.message, detail);
                }
                return fail(`action "${action}" 还没实现`);
            }
            catch (err) {
                // 工具不抛：抛出去的异常在宿主那边变成难读的堆栈，模型学不到怎么修。
                return fail(`memory 执行失败：${err instanceof Error ? err.message : String(err)}`);
            }
        },
    };
    tools.register(definition);
    logger.info(`im-qqbot: ${MEMORY_TOOL_NAME} 工具已注册`);
}
//# sourceMappingURL=tool.js.map