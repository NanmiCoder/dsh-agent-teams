// Fail-closed ceilings for the opt-in live-provider smoke. This module contains pure
// validation plus a one-forward loopback egress guard. It never launches Desktop,
// never writes a credential to disk/logs, and never retries an upstream request.
import http from 'node:http';
import https from 'node:https';

export const LIVE_SMOKE_TOKEN = 'AGENTTEAMS_LIVE_SMOKE_OK';
export const LIVE_SMOKE_PROMPT = 'Reply with exactly ' + LIVE_SMOKE_TOKEN + ' and nothing else. Do not call any tool.';
const MICRO_PER_USD = 1_000_000;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

// Conservative planning bounds, deliberately well above DeepSeek's published
// historical deepseek-chat list prices. They are a local safety table, not a
// live price quote, invoice, or promise that this model alias is available.
// deepseek-chat: input USD 3.00 / million tokens; output USD 12.00 / million.
// The live branch has NOT been billed/executed in this repository verification.
export const LIVE_MODEL_RATES = Object.freeze({
  'deepseek-chat': Object.freeze({
    inputMicroUsdPerMillionTokens: 3_000_000,
    outputMicroUsdPerMillionTokens: 12_000_000,
    maxOutputTokens: 8192,
    basis: 'local conservative upper-bound table for deepseek-chat; not a live provider quote',
  }),
});

export class LiveCeilingError extends Error {
  constructor(reason) { super(reason); this.name = 'LiveCeilingError'; this.code = 'live_ceiling_rejected'; }
}
function reject(reason) { throw new LiveCeilingError(reason); }
function positiveInteger(value, name) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9][0-9]*$/.test(text)) reject(name + ' must be an explicit positive base-10 integer');
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) reject(name + ' is outside the safe integer range');
  return parsed;
}
function positiveMicroUsd(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(value)) reject('maxCostUsd must be an explicit positive base-10 USD amount with at most six fractional digits');
  const [whole, fraction = ''] = value.split('.');
  const micro = BigInt(whole) * BigInt(MICRO_PER_USD) + BigInt(fraction.padEnd(6, '0'));
  if (micro <= 0n) reject('maxCostUsd must be greater than zero');
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) reject('maxCostUsd is outside the supported range');
  return Number(micro);
}
function ceilDiv(numerator, denominator) { return (numerator + denominator - 1n) / denominator; }

/** Validate all four operator ceilings before any credential is read or Desktop is launched. */
export function resolveLiveCeilings({ model, maxTurns, maxOutputTokens, maxCostUsd }) {
  if (typeof model !== 'string' || model.length === 0 || model.trim() !== model) reject('model must be explicit and known');
  if (!Object.prototype.hasOwnProperty.call(LIVE_MODEL_RATES, model)) reject('unknown model/rate: ' + model.slice(0, 80));
  const rate = LIVE_MODEL_RATES[model];
  const turns = positiveInteger(maxTurns, 'maxTurns');
  if (turns !== 1) reject('maxTurns must be exactly 1: this smoke permits one billed live turn');
  const output = positiveInteger(maxOutputTokens, 'maxOutputTokens');
  if (output > rate.maxOutputTokens) reject('maxOutputTokens exceeds the known table bound of ' + rate.maxOutputTokens + ' for ' + model);
  const maxCostMicroUsd = positiveMicroUsd(maxCostUsd);
  const outputOnlyWorstMicroUsd = Number(ceilDiv(BigInt(output) * BigInt(rate.outputMicroUsdPerMillionTokens), BigInt(MICRO_PER_USD)));
  if (outputOnlyWorstMicroUsd > maxCostMicroUsd) reject('maxCostUsd is below the worst-case output cost alone (' + formatMicroUsd(outputOnlyWorstMicroUsd) + ' USD)');
  return Object.freeze({ model, maxTurns: 1, maxOutputTokens: output, maxCostMicroUsd, inputMicroUsdPerMillionTokens: rate.inputMicroUsdPerMillionTokens, outputMicroUsdPerMillionTokens: rate.outputMicroUsdPerMillionTokens, rateBasis: rate.basis });
}
export function formatMicroUsd(micro) { return '$' + (micro / MICRO_PER_USD).toFixed(6); }
export function describeLiveCeilings(caps) {
  return { model: caps.model, maxTurns: caps.maxTurns, maxOutputTokens: caps.maxOutputTokens, maxCostUsd: formatMicroUsd(caps.maxCostMicroUsd), inputUsdPerMillionTokens: caps.inputMicroUsdPerMillionTokens / MICRO_PER_USD, outputUsdPerMillionTokens: caps.outputMicroUsdPerMillionTokens / MICRO_PER_USD, rateBasis: caps.rateBasis };
}

/** Validate the upstream endpoint without contacting it or reading a credential. */
export function normalizeLiveUpstreamBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') reject('provider base URL must be explicit');
  let url; try { url = new URL(raw.trim()); } catch { reject('provider base URL is not a valid URL'); }
  if (url.username !== '' || url.password !== '') reject('provider base URL must not embed credentials');
  if (url.search !== '' || url.hash !== '') reject('provider base URL must not contain a query or fragment');
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) reject('provider base URL must use https (plain http is allowed only for loopback test upstreams)');
  return url.href.replace(/\/+$/, '');
}

const FORWARDED_FIELDS = ['messages', 'system', 'tools', 'tool_choice', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'metadata'];
const STRIPPED_VENDOR_FIELDS = ['thinking', 'output_config', 'dsh_plugin_packages'];
/** Rebuild a bounded request: selected known model, fixed output ceiling, no unbounded reasoning/config fields. */
export function prepareGuardedLiveRequest(input, caps) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, status: 400, code: 'live_request_invalid', reason: 'request body must be a JSON object' };
  const standard = new Set(['model', 'stream', 'max_tokens', ...FORWARDED_FIELDS]);
  for (const key of Object.keys(input)) if (!standard.has(key) && !STRIPPED_VENDOR_FIELDS.includes(key)) return { ok: false, status: 400, code: 'live_request_unsupported_field', reason: 'unsupported provider request field: ' + key.slice(0, 80) };
  if (input.stream !== true) return { ok: false, status: 400, code: 'live_request_not_streaming', reason: 'only one streaming live turn is supported' };
  if (!Array.isArray(input.messages) || input.messages.length === 0) return { ok: false, status: 400, code: 'live_request_invalid', reason: 'messages must be a non-empty array' };
  if (input.tools !== undefined && !Array.isArray(input.tools)) return { ok: false, status: 400, code: 'live_request_invalid', reason: 'tools must be an array' };
  const outbound = { model: caps.model, max_tokens: caps.maxOutputTokens, stream: true };
  for (const key of FORWARDED_FIELDS) if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) outbound[key] = input[key];
  // Preserve the visible tool availability for host compatibility but forbid a
  // second turn: the single response itself can never be executed by the fixture-only smoke.
  const serialized = JSON.stringify(outbound);
  const inputTokenUpperBound = Buffer.byteLength(serialized, 'utf8');
  const inputWorstMicroUsd = Number(ceilDiv(BigInt(inputTokenUpperBound) * BigInt(caps.inputMicroUsdPerMillionTokens), BigInt(MICRO_PER_USD)));
  const outputWorstMicroUsd = Number(ceilDiv(BigInt(caps.maxOutputTokens) * BigInt(caps.outputMicroUsdPerMillionTokens), BigInt(MICRO_PER_USD)));
  const totalWorstMicroUsd = inputWorstMicroUsd + outputWorstMicroUsd;
  const bound = { inputTokenUpperBoundMethod: 'outbound UTF-8 JSON bytes bound text tokens from above', inputTokenUpperBound, maxOutputTokens: caps.maxOutputTokens, inputWorstMicroUsd, outputWorstMicroUsd, totalWorstMicroUsd, maxCostMicroUsd: caps.maxCostMicroUsd };
  if (totalWorstMicroUsd > caps.maxCostMicroUsd) return { ok: false, status: 402, code: 'live_cost_ceiling_exceeded', reason: 'worst-case request bound ' + formatMicroUsd(totalWorstMicroUsd) + ' exceeds max cost ' + formatMicroUsd(caps.maxCostMicroUsd), bound };
  return { ok: true, serialized, bound };
}

function isIntendedSingleTurn(input) { return Boolean(input && typeof input === 'object' && Array.isArray(input.tools) && input.tools.length > 0 && Array.isArray(input.messages) && JSON.stringify(input.messages).includes(LIVE_SMOKE_TOKEN)); }
function sendJson(res, status, code, reason) { const body = JSON.stringify({ type: 'error', error: { type: code, message: reason } }); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) }); res.end(body); }

/** One-request loopback guard. The real provider key stays only in this closure and is sent only to the validated upstream URL. */
export function createLiveGuardProxy({ apiKey, upstreamBaseUrl, caps }) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new LiveCeilingError('upstream API key is required to start the live guard');
  const validatedBase = normalizeLiveUpstreamBaseUrl(upstreamBaseUrl);
  const endpoint = new URL(validatedBase + '/v1/messages');
  const state = { forwardedCount: 0, refusedCount: 0, attempted: false, upstreamStatus: null, upstreamResponsesFinished: 0, events: [], caps: describeLiveCeilings(caps) };
  const record = (event) => { if (state.events.length < 64) state.events.push({ at: new Date().toISOString(), ...event }); };
  const upstreamTransport = endpoint.protocol === 'https:' ? https : http;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') { sendJson(res, 405, 'live_method_not_allowed', 'only POST is allowed'); return; }
      const incomingUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (incomingUrl.pathname !== '/anthropic/v1/messages' || incomingUrl.search !== '') { sendJson(res, 404, 'live_path_not_allowed', 'only the guarded messages path is served'); return; }
      if (state.attempted || state.forwardedCount >= 1) { state.refusedCount += 1; record({ kind: 'refused', code: 'live_turn_ceiling_exhausted', forwardedCount: state.forwardedCount }); sendJson(res, 429, 'live_turn_ceiling_exhausted', 'the single permitted live request attempt is already exhausted; no upstream retry'); return; }
      const chunks = []; let size = 0; let tooLarge = false;
      for await (const chunk of req) { size += chunk.length; if (size > MAX_REQUEST_BYTES) { tooLarge = true; break; } chunks.push(chunk); }
      if (tooLarge) { state.attempted = true; state.refusedCount += 1; record({ kind: 'refused', code: 'live_request_too_large' }); sendJson(res, 413, 'live_request_too_large', 'request exceeds local byte ceiling'); return; }
      let input; try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { sendJson(res, 400, 'live_request_invalid', 'request is not valid JSON'); return; }
      if (!isIntendedSingleTurn(input)) { state.refusedCount += 1; record({ kind: 'refused', code: 'not_the_single_guarded_live_turn', requestedModel: typeof input?.model === 'string' ? input.model.slice(0, 80) : null, toolCount: Array.isArray(input?.tools) ? input.tools.length : null }); sendJson(res, 400, 'live_turn_not_allowed', 'only the one harmless smoke prompt with non-empty tools is eligible; title/background requests are never forwarded and do not consume the turn'); return; }
      // Any eligible attempt, including a cost refusal or upstream error, permanently consumes the one-turn allowance.
      state.attempted = true;
      const prepared = prepareGuardedLiveRequest(input, caps);
      if (!prepared.ok) { state.refusedCount += 1; record({ kind: 'refused', code: prepared.code, reason: prepared.reason, bound: prepared.bound || null, requestedModel: typeof input.model === 'string' ? input.model.slice(0, 80) : null, routedModel: caps.model }); sendJson(res, prepared.status, prepared.code, prepared.reason); return; }
      state.forwardedCount = 1;
      record({ kind: 'forwarded', requestedModel: typeof input.model === 'string' ? input.model.slice(0, 80) : null, routedModel: caps.model, maxOutputTokens: caps.maxOutputTokens, bound: prepared.bound });
      const headers = { 'content-type': 'application/json', accept: 'text/event-stream', 'content-length': Buffer.byteLength(prepared.serialized), authorization: 'Bearer ' + apiKey, 'x-api-key': apiKey };
      const upstreamReq = upstreamTransport.request(endpoint, { method: 'POST', headers }, (upstreamRes) => {
        state.upstreamStatus = upstreamRes.statusCode ?? null;
        record({ kind: 'upstream-headers', status: state.upstreamStatus });
        if (res.destroyed) { upstreamRes.resume(); return; }
        const responseHeaders = { 'cache-control': 'no-store' };
        for (const name of ['content-type', 'request-id', 'x-request-id']) { const value = upstreamRes.headers[name]; if (typeof value === 'string') responseHeaders[name] = value; }
        res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
        upstreamRes.on('error', () => { record({ kind: 'upstream-response-error' }); res.end(); });
        upstreamRes.on('end', () => { state.upstreamResponsesFinished += 1; record({ kind: 'upstream-finished', status: state.upstreamStatus }); });
        upstreamRes.pipe(res);
      });
      upstreamReq.setTimeout(120000, () => upstreamReq.destroy(Object.assign(new Error('upstream timeout'), { code: 'LIVE_UPSTREAM_TIMEOUT' })));
      upstreamReq.on('error', (error) => { const code = typeof error?.code === 'string' ? error.code.slice(0, 80) : 'UPSTREAM_ERROR'; record({ kind: 'upstream-error', code }); if (!res.headersSent) sendJson(res, 502, 'live_upstream_error', 'upstream request failed (' + code + '); no retry is permitted'); else res.end(); });
      upstreamReq.end(prepared.serialized);
    } catch { state.refusedCount += 1; record({ kind: 'guard-error' }); if (!res.headersSent) sendJson(res, 500, 'live_guard_error', 'local live guard failed closed'); else res.end(); }
  });
  return {
    caps,
    listen(port = 0) { return new Promise((resolvePort, rejectPort) => { server.once('error', rejectPort); server.listen(port, '127.0.0.1', () => resolvePort(server.address().port)); }); },
    close() { return new Promise(resolveClose => { server.close(() => resolveClose()); server.closeAllConnections?.(); }); },
    snapshot() { return { transport: 'loopback one-request egress guard; provider credential inserted only for the single validated outbound request', upstream: endpoint.origin + endpoint.pathname.replace(/\/v1\/messages$/, ''), forwardedCount: state.forwardedCount, refusedCount: state.refusedCount, attempted: state.attempted, upstreamStatus: state.upstreamStatus, upstreamResponsesFinished: state.upstreamResponsesFinished, caps: state.caps, events: state.events.map(e => ({ ...e })) }; },
  };
}
