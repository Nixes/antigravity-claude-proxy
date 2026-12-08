/**
 * Shared helpers for the agy backend tests: a temporary home with a journal
 * written by the fake agy (tests/helpers/fake-agy.mjs), environment patching
 * with restore, and small types for the Anthropic shapes the tests handle.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The fake agy is a POSIX shebang script; Windows cannot spawn it (EFTYPE). */
export const FAKE_AGY = path.join(PROJECT_ROOT, 'tests', 'helpers', 'fake-agy.mjs');
export const FAKE_AGY_RUNNABLE = process.platform !== 'win32';

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Asserts that `condition` is truthy, reporting `message` when it is not. */
export function check(condition: unknown, message?: string): void {
    expect(Boolean(condition), message).toBe(true);
}

/** Narrows a lookup that must have found something. */
export function defined<T>(value: T | null | undefined, what: string): T {
    if (value === undefined || value === null) throw new Error(`expected ${what}`);
    return value;
}

/** The error a promise rejects with; fails when it resolves. */
export async function failure(promise: Promise<unknown>): Promise<AgyFailure> {
    try {
        await promise;
    } catch (error) {
        return error as AgyFailure;
    }
    throw new Error('expected the request to fail');
}

export function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

export type EnvPatch = Record<string, string | undefined>;

/** Applies `patch` to process.env (undefined deletes) and returns a function that puts the old values back. */
export function patchEnv(patch: EnvPatch): () => void {
    const saved = Object.keys(patch).map((key): [string, string | undefined] => [key, process.env[key]]);
    for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    return () => {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

// ----- Journal of the fake agy -----

export interface PromptBlock {
    type: string;
    text?: string;
    mimeType?: string;
    data?: string;
    resource?: { blob?: string };
}

export interface ToolResultContent {
    type: string;
    text?: string;
    data?: string;
}

/** One line of the fake agy's journal. Which fields are set depends on `event`. */
export interface JournalEntry {
    pid: number;
    event: string;
    args: string[];
    fileTokens?: string;
    apiKey: string | null;
    sessionId: string;
    blocks: PromptBlock[];
    names: string[];
    option?: string;
    system: string | null;
    timeoutSeconds: number;
    error?: number;
    env?: string;
    result: { isError?: boolean; content: ToolResultContent[] };
}

export interface AgyTestHome {
    /** Used as HOME and USERPROFILE. */
    temp: string;
    /** Where the fake agy keeps its journal and sign-in state. */
    state: string;
    agyHome: string;
    configFile: string;
    journal: () => JournalEntry[];
    since: (mark: number) => JournalEntry[];
    entries: (mark: number, event: string) => JournalEntry[];
    cleanup: () => void;
}

/** A temporary home folder, optionally with a proxy config.json, and access to the fake agy's journal. */
export function createAgyTestHome(prefix: string, config?: object): AgyTestHome {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const state = path.join(temp, 'state');
    const configFile = path.join(temp, '.config', 'antigravity-proxy', 'config.json');
    fs.mkdirSync(state, { recursive: true });
    if (config) {
        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.writeFileSync(configFile, JSON.stringify(config));
    }
    const journalFile = path.join(state, 'journal.jsonl');
    const journal = (): JournalEntry[] => (fs.existsSync(journalFile)
        ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as JournalEntry)
        : []);
    const since = (mark: number): JournalEntry[] => journal().slice(mark);
    return {
        temp,
        state,
        agyHome: path.join(temp, 'agy-home'),
        configFile,
        journal,
        since,
        entries: (mark, event) => since(mark).filter(entry => entry.event === event),
        cleanup: () => fs.rmSync(temp, { recursive: true, force: true })
    };
}

// ----- Anthropic shapes -----

export interface ContentBlock {
    type: string;
    text?: string;
    thinking?: string;
    signature?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
    tool_use_id?: string;
    tool_name?: string;
    content?: string | ContentBlock[];
    is_error?: boolean;
    url?: string;
    title?: string;
    source?: { type: string; media_type: string; data: string };
    cache_control?: { type: string };
    defer_loading?: boolean;
    input_schema?: object;
    description?: string;
    max_uses?: number;
    allowed_domains?: string[];
    blocked_domains?: string[];
}

export type MessageContent = string | ContentBlock[];

export interface ChatMessage {
    role: string;
    content: MessageContent;
}

export interface Usage {
    input_tokens: number;
    output_tokens: number;
    server_tool_use: { web_search_requests: number };
}

export interface AnthropicRequest {
    model: string;
    max_tokens?: number;
    system?: string | ContentBlock[];
    messages: ChatMessage[];
    tools?: ContentBlock[];
    tool_choice?: { type: string; name?: string };
    thinking?: { type: string; budget_tokens?: number };
    output_config?: { effort?: string; format?: { type: string; schema: object } };
    stop_sequences?: string[];
    stream?: boolean;
}

export interface AnthropicMessage {
    content: ContentBlock[];
    stop_reason: string | null;
    stop_sequence?: string;
    model: string;
    usage: Usage;
}

export interface StreamEvent {
    type: string;
    index?: number;
    message?: { usage: Usage };
    content_block?: ContentBlock;
    delta?: { type?: string; text?: string; stop_reason?: string };
    usage?: Usage;
    error?: { message: string; type?: string };
}

/** An error thrown by the agy backend; `anthropic` says what the client should see. */
export interface AgyFailure extends Error {
    anthropic?: { statusCode: number; errorType: string };
}

/** Block content that must be a list of blocks (a tool result or search result). */
export function blocksOf(block: ContentBlock): ContentBlock[] {
    if (!Array.isArray(block.content)) throw new Error(`block has no content list: ${JSON.stringify(block)}`);
    return block.content;
}
