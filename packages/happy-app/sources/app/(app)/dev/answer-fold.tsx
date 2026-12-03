import * as React from 'react';
import { View } from 'react-native';
import { ChatListInternal } from '@/components/ChatList';
import type { Message } from '@/sync/typesMessage';
import { storage } from '@/sync/storage';

// Original Happy: a finished turn where the agent answered, called
// notify_owner, then added one more line. The answer must stay outside the
// folded work (useGroupedMessages, answerStartIndex).
const base = Date.now() - 3_600_000;
const at = (i: number) => base + i * 1000;
const text = (id: string, i: number, kind: 'user-text' | 'agent-text', body: string): Message =>
    ({ kind, id, localId: null, createdAt: at(i), text: body } as Message);
const tool = (id: string, i: number, name: string, input: unknown): Message => ({
    kind: 'tool-call', id, localId: null, createdAt: at(i), children: [],
    tool: { name, state: 'completed', input, createdAt: at(i), startedAt: at(i), completedAt: at(i) + 500, description: null, result: 'ok' },
} as Message);

const SESSION_ID = 'dev-answer-fold';
const messages: Message[] = [
    text('u', 1, 'user-text', '统计 a.txt 和 b.txt 的行数，写进 c.txt，然后详细告诉我结果。'),
    text('p', 2, 'agent-text', '我先看看两个文件。'),
    tool('b1', 3, 'Bash', { command: 'wc -l a.txt b.txt', description: 'Count lines' }),
    text('answer', 4, 'agent-text', '总数是 5，已写入 `c.txt`。\n\n| 文件 | 行数 |\n| --- | --- |\n| a.txt | 2 |\n| b.txt | 3 |\n| **合计** | **5** |'),
    tool('n', 5, 'mcp__happy__notify_owner', { text: '行数统计完成：共 5 行' }),
    text('after', 6, 'agent-text', '已经通知你了。'),
    // A later turn, so the one above is finished and folds.
    text('u2', 7, 'user-text', '好的'),
    text('a2', 8, 'agent-text', '好。'),
].reverse();

export default function AnswerFoldDemo() {
    React.useState(() => {
        if (!storage.getState().sessions[SESSION_ID]) {
            storage.setState((state: any) => ({ sessions: { ...state.sessions, [SESSION_ID]: { id: SESSION_ID, metadata: { path: '/demo', host: 'demo' }, agentState: null, active: true } } }));
        }
        // Folding is the groupToolCalls setting (off by default); this page shows it on.
        storage.setState((state: any) => ({ settings: { ...state.settings, groupToolCalls: true } }));
        return null;
    });
    return (
        <View style={{ flex: 1 }}>
            <ChatListInternal metadata={null} sessionId={SESSION_ID} active messages={messages} hasMoreOlder={false} isLoadingOlder={false} />
        </View>
    );
}
