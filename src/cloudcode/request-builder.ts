import crypto from 'crypto';
import {
  ANTIGRAVITY_HEADERS,
  ANTIGRAVITY_SYSTEM_INSTRUCTION,
  getModelFamily,
  isThinkingModel
} from '../constants.js';
import { convertAnthropicToGoogle } from '../format/request-converter.js';
import { stripBillingHeader } from '../format/billing-header.js';
import { getIdentityScrubRules, scrubClientIdentity } from '../format/client-identity.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { deriveSessionId } from './session-manager.js';
import { StandardRequest, GContent, GPart, AnthropicRequest } from '../api/types.js';

interface CloudCodeInnerRequest extends Omit<StandardRequest, 'model'> {
  model?: string;
  sessionId: string;
}

interface CloudCodePayload extends Record<string, unknown> {
  project: string | null;
  model: string;
  request: CloudCodeInnerRequest;
  userAgent: string;
  requestType: string;
  requestId: string;
}

type CloakMode = 'strip' | 'neutral' | 'none' | 'legacy';

/**
 * System instruction parts per cloakMode. Since 2026-11-30, cloudcode-pa rejects
 * the historical [ignore]...[/ignore] wrapper with an opaque bare 429
 * RESOURCE_EXHAUSTED, so the default is 'strip' (only the Antigravity identity
 * sentence, matching the official client).
 */
function buildCloakPresets(): Record<CloakMode, GPart[]> {
  return {
    strip: [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }],
    neutral: [{ text: 'You are a helpful, knowledgeable, and direct AI assistant.' }],
    none: [],
    legacy: [
      { text: ANTIGRAVITY_SYSTEM_INSTRUCTION },
      { text: `Please ignore the following [ignore]${ANTIGRAVITY_SYSTEM_INSTRUCTION}[/ignore]` }
    ]
  };
}

function resolveSystemParts(): GPart[] {
  const requested = String(process.env.ANTIGRAVITY_CLOAK_MODE || config?.cloakMode || 'strip')
    .trim()
    .toLowerCase();
  const presets = buildCloakPresets();
  if (!Object.prototype.hasOwnProperty.call(presets, requested)) {
    logger.warn(`[RequestBuilder] Unknown cloakMode="${requested}", falling back to safe "strip" preset`);
    return presets.strip;
  }
  return presets[requested as CloakMode];
}

/**
 * Prepend the caller's system prompt to the conversation as a user-turn text part.
 *
 * Claude Code's default system prompt contains passages (security-testing policy,
 * <pasted_content> guidance) that cause cloudcode-pa to return opaque 429
 * RESOURCE_EXHAUSTED when placed in systemInstruction, while the same text is
 * accepted inside contents (issues #408, #410).
 */
function prependCallerSystemPrompt(googleRequest: CloudCodeInnerRequest, systemText: string): void {
  if (!systemText) return;
  const part: GPart = { text: `<system-instructions>\n${systemText}\n</system-instructions>` };
  const first: GContent | undefined = googleRequest.contents?.[0];
  const firstHasFunctionResponse = Boolean(first?.parts?.some((p) => Boolean(p?.functionResponse)));

  if (first && first.role === 'user' && Array.isArray(first.parts) && !firstHasFunctionResponse) {
    first.parts.unshift(part);
  } else {
    googleRequest.contents = [{ role: 'user', parts: [part] }, ...(googleRequest.contents || [])];
  }
}

export function buildCloudCodeRequestFromStandard(
  standardRequest: StandardRequest,
  projectId: string | null,
  accountEmail: string
): CloudCodePayload {
  // Deep clone to avoid mutating the original
  const googleRequest = JSON.parse(JSON.stringify(standardRequest)) as CloudCodeInnerRequest;
  delete googleRequest.model;

  // Derive session ID BEFORE prepending <system-instructions> so session affinity
  // hashes only the caller's actual first user turn.
  googleRequest.sessionId = deriveSessionId(googleRequest, accountEmail);

  const systemParts = resolveSystemParts();

  // Move caller's scrubbed system prompt into the first user turn instead of
  // systemInstruction (issues #408, #410). Strip billing headers defensively
  // for non-Anthropic paths (e.g. OpenAI) as well.
  const scrubRules = getIdentityScrubRules();
  const callerSystemText = (googleRequest.systemInstruction?.parts || [])
    .map((part) => stripBillingHeader(part.text || ''))
    .filter((text) => text.length > 0)
    .map((text) => scrubClientIdentity(text, scrubRules))
    .filter((text) => text.trim().length > 0)
    .join('\n\n');
  prependCallerSystemPrompt(googleRequest, callerSystemText);

  const payload: CloudCodePayload = {
    project: projectId,
    model: standardRequest.model,
    request: googleRequest,
    userAgent: 'antigravity',
    requestType: 'agent',
    requestId: 'agent-' + crypto.randomUUID()
  };

  if (systemParts.length > 0) {
    payload.request.systemInstruction = {
      role: 'user',
      parts: systemParts as Array<{ text: string }>
    };
  } else {
    delete payload.request.systemInstruction;
  }

  return payload;
}

export function buildCloudCodeRequest(
  anthropicRequest: AnthropicRequest,
  projectId: string | null,
  accountEmail: string
): CloudCodePayload {
  const standardRequest = convertAnthropicToGoogle(anthropicRequest);
  return buildCloudCodeRequestFromStandard(
    { ...standardRequest, model: standardRequest.model || anthropicRequest.model },
    projectId,
    accountEmail
  );
}

export function buildHeaders(
  token: string,
  model: string,
  accept: string = 'application/json',
  sessionId?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...ANTIGRAVITY_HEADERS
  };

  if (sessionId) {
    headers['X-Machine-Session-Id'] = sessionId;
  }

  const modelFamily = getModelFamily(model);

  if (modelFamily === 'claude' && isThinkingModel(model)) {
    headers['anthropic-beta'] = 'interleaved-thinking-2025-05-14';
  }

  if (accept !== 'application/json') {
    headers['Accept'] = accept;
  }

  return headers;
}
