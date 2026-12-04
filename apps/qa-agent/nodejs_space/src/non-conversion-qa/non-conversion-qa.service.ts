import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { PrismaService } from '../prisma/prisma.service.js';
import { TrackDriveService } from '../trackdrive/trackdrive.service.js';
import { downloadCallGridRecording } from '../trackdrive/callgrid-recording.js';
import { CallGridService } from '../trackdrive/callgrid.service.js';
import { transcribeDetailed, TranscriptMetrics } from '../transcription/detailed-transcribe.js';

/** Verdicts that claim no live agent ever engaged — the ones that were firing falsely. */
const NO_AGENT_REASONS = new Set(['ivr_no_live_agent', 'dead_air_no_agent', 'excessive_hold_dropped']);

const BUYER_REASONS = new Set(['dead_air_no_agent', 'no_carrier_available', 'buyer_rejected_out_of_area', 'buyer_rejected_live', 'buyer_hung_up', 'excessive_hold_dropped', 'ivr_no_live_agent']);
const VENDOR_REASONS = new Set(['caller_hung_up_early', 'caller_unresponsive_ivr', 'caller_not_interested', 'caller_not_qualified', 'bad_caller_audio', 'duplicate_repeat_caller', 'spam_invalid']);
const NEUTRAL_REASONS = new Set(['successful_interaction', 'appointment_booked', 'short_no_billable_duration']);

export type FaultSide = 'buyer' | 'vendor' | 'external' | 'neutral';

export interface CallReview {
  trackdrive_call_id: string;
  vendor_name: string;
  vendor_td_id: string | null;
  buyer_name: string | null;
  buyer_td_id: string | null;
  campaign_name: string | null;
  caller_number: string | null;
  caller_city: string | null;
  caller_state: string | null;
  number_called: string | null;
  duration: number;
  call_status: string | null;
  fault_side: FaultSide;
  outcome_reason: string;
  what_happened: string;
  fix_suggestion: string | null;
  recording_url: string | null;
  raw_ai_response: any;
}

@Injectable()
export class NonConversionQaService {
  private readonly logger = new Logger(NonConversionQaService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly td: TrackDriveService,
    private readonly cg: CallGridService,
  ) {}

  /** Get timezone from scheduler settings, default to America/New_York */
  private async getTimezone(): Promise<string> {
    const settings = await this.prisma.scheduler_settings.findUnique({ where: { id: 'singleton' } });
    return settings?.timezone || 'America/New_York';
  }

  /** Date string in configured timezone */
  private dateStringInTz(tz: string, d: Date = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }

  /** Build ISO range for a given date string YYYY-MM-DD in configured timezone */
  private tzRange(dateStr: string, tz: string): { from: string; to: string } {
    // Get UTC offset for the timezone on that date
    const testDate = new Date(`${dateStr}T12:00:00`);
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'shortOffset',
    });
    const parts = formatter.formatToParts(testDate);
    const offsetPart = parts.find(p => p.type === 'timeZoneName')?.value || '-05:00';
    const offset = offsetPart.replace('GMT', '').replace(/(\d)$/, '$1:00').replace(/(\d{2})$/, ':$1') || '-05:00';

    return {
      from: `${dateStr}T00:00:00${offset}`,
      to: `${dateStr}T23:59:59${offset}`,
    };
  }

  /** Fetch all non-converted calls (that have a recording) for a date in configured timezone. */
  async fetchNonConvertedCalls(dateStr: string): Promise<any[]> {
    const tz = await this.getTimezone();
    const { from, to } = this.tzRange(dateStr, tz);
    const tdCalls = await this.td.fetchAllCallsForRange(from, to, 100);
    // CallGrid calls too (TrackDrive -> CallGrid migration); a CallGrid outage must not block the TrackDrive review.
    const cgCalls = await this.cg.callsForRange(from, to).catch((e) => { this.logger.warn(`CallGrid calls unavailable: ${e.message}`); return []; });
    const all = [...tdCalls, ...cgCalls];
    const nonConverted = all.filter(
      (c) => String(c.buyer_converted) !== 'Converted' && !!c.recording_url,
    );
    this.logger.log(
      `Date ${dateStr}: ${all.length} total calls, ${nonConverted.length} non-converted with recording`,
    );
    return nonConverted;
  }

  /** Download a recording following redirects (TrackDrive -> signed S3). */
  private async downloadRecording(url: string): Promise<Buffer> {
    // CallGrid recordings (api.callgrid.com/api/recordings/...) need the API key, then 302 to signed S3.
    if (/^https:\/\/api\.callgrid\.com\//.test(url)) return downloadCallGridRecording(url, this.config.get<string>('CALLGRID_API_KEY', ''));
    const resp = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 120000,
      maxRedirects: 5,
      headers: { 'User-Agent': 'Mozilla/5.0 (GrovLabs-QA-Bot)' },
    });
    return Buffer.from(resp.data);
  }

  /** Analyze one non-converted call recording with RTB-aware classification. */
  async reviewCall(call: any): Promise<CallReview> {
    const vendorName = call.traffic_source || 'Unknown Vendor';
    const buyerName = call.buyer || null;
    const campaignName = call.offer || null;
    const duration = Number(call.total_duration) || 0;
    const answeredDuration = Number(call.answered_duration) || 0;
    const agentDuration = Number(call.agent_duration) || 0;
    const callerState = call['token-state'] || call['token-geo_state'] || null;
    const callerNumber = call.caller_number || null;
    const callerCity = call.caller_city || null;
    const numberCalled = call.number_called || null;
    const status = call.status || null;
    const disposition = call.disposition_name || null;
    // CallGrid reports who ended the call: "caller" = the consumer, "callee" = the buyer's side.
    const endedBy = String(call.ended_by || '').toLowerCase();

    const apiKey = this.config.get<string>('OPENAI_API_KEY', '');
    const recordingUrl = call.recording_url as string;

    const audio = await this.downloadRecording(recordingUrl);

    // Step 1: Timestamped, speaker-labeled transcription + hard facts
    const tx = await transcribeDetailed(audio, apiKey);
    const m = tx.metrics;

    const promptCtx = {
      vendorName,
      buyerName,
      campaignName,
      duration,
      answeredDuration,
      agentDuration,
      status,
      disposition,
      callerState,
      endedBy,
      metrics: m,
    };

    // Step 2: Classify
    let parsed = await this.classify(this.buildPrompt(promptCtx), tx.dialogue, apiKey);

    // Step 3: Guard against false "no live agent / on hold / dead air" verdicts.
    // If the transcript shows real back-and-forth, ask a focused verifier whether
    // a live human from the buyer side spoke. If yes, re-classify with that fact
    // locked in so the verdict cannot be a no-agent reason.
    const guard: Record<string, any> = { metrics: m, original_reason: parsed.outcome_reason };
    if (NO_AGENT_REASONS.has(parsed.outcome_reason) && this.hasConversationEvidence(m)) {
      const verdict = await this.verifyLiveAgent(tx.dialogue, apiKey);
      guard.verifier = verdict;
      if (verdict.live_agent_spoke) {
        parsed = await this.classify(
          this.buildPrompt(promptCtx) +
            `\n\nVERIFIED FACT: A live human representative on the buyer side DID speak with the caller ` +
            `(evidence: "${String(verdict.evidence || '').slice(0, 200)}"). You MUST NOT answer ` +
            `ivr_no_live_agent, dead_air_no_agent or excessive_hold_dropped. Pick the reason that explains why the live conversation did not convert.`,
          tx.dialogue,
          apiKey,
        );
        if (NO_AGENT_REASONS.has(parsed.outcome_reason)) {
          parsed.outcome_reason = 'other';
          parsed.fault_side = 'neutral';
        }
        guard.corrected = true;
      }
    }
    parsed._guard = guard;

    this.applyCallerFacts(parsed, endedBy);
    const faultSide = this.faultForReason(parsed.outcome_reason, parsed.fault_side);

    // TrackDrive API returns numeric id, but also has uuid field
    const callId = call.id || call.uuid || call.call_id;
    if (!callId) {
      throw new Error('Call missing ID field');
    }

    return {
      trackdrive_call_id: String(callId),
      vendor_name: vendorName,
      vendor_td_id: call.traffic_source_id ? String(call.traffic_source_id) : null,
      buyer_name: buyerName,
      buyer_td_id: call.buyer_id ? String(call.buyer_id) : null,
      campaign_name: campaignName,
      caller_number: callerNumber,
      caller_city: callerCity,
      caller_state: callerState,
      number_called: numberCalled,
      duration,
      call_status: status,
      fault_side: faultSide,
      outcome_reason: parsed.outcome_reason || 'other',
      what_happened: parsed.what_happened || '',
      fix_suggestion: parsed.fix_suggestion || null,
      recording_url: recordingUrl,
      raw_ai_response: parsed,
    };
  }

  /**
   * Why did a billable call end right after the buyer's buffer? Transcribes the recording and
   * reads the conversation, with most weight on how it ended. Used by the near-buffer alert.
   */
  async explainNearBuffer(call: any): Promise<{ reason: string; what_happened: string; caller_intent: string; dispute_risk: string }> {
    const apiKey = this.config.get<string>('OPENAI_API_KEY', '');
    const tx = await transcribeDetailed(await this.downloadRecording(call.recording_url), apiKey);
    const prompt = `A pay-per-call call was routed from a publisher to a buyer (${call.buyer || 'buyer'}, campaign "${call.offer || '?'}").
The buyer pays only if the call lasts ${call.billable_duration}s. This call lasted ${call.answered_duration || call.total_duration}s, just past that buffer, and was ended by the ${call.ended_by === 'callee' ? 'buyer side' : call.ended_by === 'caller' ? 'caller' : 'unknown party'}.
These calls often get disputed. Read the transcript and explain why it ended when it did. Focus on the last 30 seconds.

Return JSON only:
{
  "reason": "short label, max 8 words, e.g. 'Caller only wanted a price quote', 'Agent disqualified: renter', 'Caller hung up during hold', 'Wrong service, wanted plumbing'",
  "what_happened": "1-2 plain sentences: what the caller wanted, what the agent said or did, and how the call ended",
  "caller_intent": "real | weak | none (none = not a real customer, wrong number, robocall, prank, or no need for the service)",
  "dispute_risk": "low | medium | high (how likely the buyer returns or disputes this call)"
}

--- CALL TRANSCRIPT (timestamped, speaker-labeled) ---
${tx.dialogue}`;
    const out = await this.chatJson(process.env.NC_QA_MODEL || 'gpt-4o-mini', prompt, apiKey);
    return {
      reason: String(out.reason || 'Unclear').slice(0, 120),
      what_happened: String(out.what_happened || '').slice(0, 600),
      caller_intent: String(out.caller_intent || 'unknown'),
      dispute_risk: String(out.dispute_risk || 'unknown'),
    };
  }

  /** Real back-and-forth: 2+ speakers trading turns with meaningful speech. */
  private hasConversationEvidence(m: TranscriptMetrics): boolean {
    if (m.diarized) return m.speakers >= 2 && m.turns >= 4 && m.speechSeconds >= 20;
    // No speaker labels (whisper fallback): fall back to volume of speech.
    return m.words >= 80 && m.speechSeconds >= 30;
  }

  private async chatJson(model: string, content: string, apiKey: string): Promise<any> {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [{ role: 'user', content }],
        response_format: { type: 'json_object' },
      }),
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`LLM API error (${response.status}): ${errText.slice(0, 200)}`);
    }
    const data = (await response.json()) as any;
    let out = data?.choices?.[0]?.message?.content?.trim() || '';
    if (out.startsWith('```')) out = out.replace(/^```(json)?/i, '').replace(/```$/, '').trim();
    return JSON.parse(out);
  }

  private classify(prompt: string, dialogue: string, apiKey: string): Promise<any> {
    const model = process.env.NC_QA_MODEL || 'gpt-4o-mini';
    return this.chatJson(model, `${prompt}\n\n--- CALL TRANSCRIPT (timestamped, speaker-labeled) ---\n${dialogue}`, apiKey);
  }

  /** Focused yes/no check, run only when a no-agent verdict conflicts with the transcript. */
  private verifyLiveAgent(dialogue: string, apiKey: string): Promise<{ live_agent_spoke: boolean; evidence: string | null }> {
    const model = process.env.NC_QA_VERIFY_MODEL || 'gpt-4o';
    return this.chatJson(
      model,
      `Below is a timestamped, speaker-labeled phone call transcript. The caller dialed in and was routed to a business (the "buyer").

Question: did a LIVE HUMAN representative of the business speak with the caller at any point?
- Recorded/automated messages, IVR menus ("press 1", "enter your zip"), hold messages and voicemail greetings are NOT a live human.
- A live human responds to what the caller says, asks follow-up questions, uses names, or reacts naturally.
- Speaker labels may be imperfect; judge by content.

Respond with RAW JSON only: {"live_agent_spoke": true|false, "evidence": "<short exact quote from the human rep, or null>"}

--- TRANSCRIPT ---
${dialogue}`,
      apiKey,
    ).then((r) => ({ live_agent_spoke: r.live_agent_spoke === true, evidence: r.evidence ?? null }));
  }

  /**
   * Make the verdict agree with the caller facts. A caller who isn't a real customer, or wants a
   * service this campaign doesn't cover, is the publisher's problem even if the buyer ended the call.
   * A real, matching customer the buyer turned away or hung up on is the buyer's problem.
   */
  private applyCallerFacts(parsed: any, endedBy: string): void {
    const r = String(parsed.outcome_reason || '');
    const customer = parsed.caller_is_customer;
    const matches = parsed.need_matches_campaign;
    const notQualified = customer === false || matches === false;
    const qualified = customer === true && matches === true;
    const wasRejection = ['buyer_rejected_live', 'buyer_hung_up', 'buyer_rejected_out_of_area'].includes(r);
    if (notQualified && wasRejection) {
      parsed._fact_override = `${r} -> caller_not_qualified`;
      parsed.outcome_reason = 'caller_not_qualified';
    } else if (qualified && ['caller_not_qualified', 'caller_not_interested'].includes(r) && endedBy === 'callee') {
      parsed._fact_override = `${r} -> buyer_rejected_live`;
      parsed.outcome_reason = 'buyer_rejected_live';
    }
  }

  /** Fault follows the reason, so a "buyer_hung_up" can never be filed as a publisher fault (and vice versa). */
  private faultForReason(reason: any, modelFault: any): FaultSide {
    const r = String(reason || '');
    if (BUYER_REASONS.has(r)) return 'buyer';
    if (VENDOR_REASONS.has(r)) return 'vendor';
    if (NEUTRAL_REASONS.has(r)) return 'neutral';
    return this.normalizeFault(modelFault); // other, language_barrier: keep the model's call
  }

  private normalizeFault(v: any): FaultSide {
    const s = String(v || '').toLowerCase();
    if (s.includes('buyer')) return 'buyer';
    if (s.includes('vendor')) return 'vendor';
    if (s.includes('external')) return 'external';
    return 'neutral';
  }

  private buildPrompt(ctx: {
    vendorName: string;
    buyerName: string | null;
    campaignName: string | null;
    duration: number;
    answeredDuration: number;
    agentDuration: number;
    status: string | null;
    disposition: string | null;
    callerState: string | null;
    endedBy?: string;
    metrics: TranscriptMetrics;
  }): string {
    const m = ctx.metrics;
    const facts = m.diarized
      ? `- Distinct speakers detected: ${m.speakers} | Speaker turn changes: ${m.turns} | Seconds of speech: ${m.speechSeconds}s | Last speech at: ${m.lastSpeechAt}s | Words: ${m.words}`
      : `- Speaker labels unavailable | Seconds of speech: ${m.speechSeconds}s | Last speech at: ${m.lastSpeechAt}s | Words: ${m.words}`;
    return `You are a QA analyst for GrovLabs Inc, a company that brokers INBOUND phone calls using a REAL-TIME BIDDING (RTB) model.

HOW THE RTB MODEL WORKS (critical for fault attribution):
1. A traffic VENDOR generates the inbound call and pings GrovLabs with the caller/lead info (including the caller's geography/state).
2. GrovLabs relays the ping to the BUYER network. Buyers who WANT the call BID on it. Buyers see the ping data (including caller state) BEFORE bidding.
3. The vendor then sends the live call to the winning buyer.
4. The call "converts" only if it stays connected past a billable time threshold with the buyer.

BECAUSE THE BUYER BID ON THIS CALL BEFORE RECEIVING IT, any failure that happens on the BUYER's side is BUYER NEGLIGENCE, not the vendor's fault. A buyer should never bid on a call it cannot actually take.

THIS CALL DID NOT CONVERT. Listen to the recording and determine what happened and WHO is at fault.

FAULT ATTRIBUTION RULES:
- fault_side = "buyer"  -> The buyer received the call (they bid and won) but then FAILED it. Examples: dead air / no agent ever spoke, an IVR/recording saying "no carriers available" or "try again later", the buyer's rep rejected the caller live (e.g. "we don't service your area / zip") even though they bid knowing the caller's location, the buyer put the caller on endless hold until they dropped, the buyer hung up on a qualified caller, or the buyer's line just rang with no answer.
- fault_side = "vendor" -> The problem is the LEAD QUALITY the vendor sent. Examples: the caller hung up almost immediately before any real interaction, the caller is clearly not interested or not qualified or has the wrong intent, bad CALLER-side audio/no one really there, obvious spam/robocall/invalid, a duplicate/repeat caller, or the caller says they never requested this.
- fault_side = "external" -> Neither party is clearly at fault (network/carrier glitch, genuinely ambiguous, caller just wanted info and politely ended).
- fault_side = "neutral" -> Legitimate non-conversion with no negligence and no clear improvement (e.g., a short genuine call that simply did not reach billable duration).

IMPORTANT NUANCES:
- An automated "no carriers available" / "no agents available" message is almost always the BUYER's fault, because the buyer bid on the call and then had nobody to take it. Do NOT blame the vendor for this.
- A buyer rejecting a caller live for being out of their service area is the BUYER's fault, because the buyer saw the caller's state/geo in the ping and chose to bid anyway.
- Only attribute to the vendor when the CALLER themselves is the problem (hung up instantly, not interested, junk lead, bad audio on the caller side, wrong intent).

CRITICAL - SUCCESSFUL CALLS THAT DIDN'T TECHNICALLY CONVERT:
- If a LIVE AGENT answered and had a REAL CONVERSATION with the caller (not just IVR), this is NOT a failure.
- If an appointment was scheduled, information was collected, or the caller got what they needed, mark as "neutral" with outcome_reason "successful_interaction" or "appointment_booked".
- Long calls (>2 minutes) with back-and-forth dialogue between agent and caller are almost always successful interactions, NOT failures.
- "ivr_no_live_agent" means ONLY IVR/hold music with NO human agent ever speaking. If you see agent names or real conversation, a live agent DID speak.
- BUYER IVR / AI SCREENING IS NORMAL, NOT A FAILURE. Many buyers answer with an IVR or AI voice that asks a qualifying question ("Are you calling to get a quote today?") or asks for consent ("press 1 to be connected to an agent"). This is a legitimate step the CALLER must complete.
  - If the buyer's IVR/AI asked the caller something and the caller stayed silent, didn't answer, was talking to someone else / distracted, or never pressed the key it asked for, and the call then ended, that is NOT buyer fault. Use outcome_reason "caller_unresponsive_ivr" with fault_side "vendor".
  - It's only "ivr_no_live_agent" (buyer fault) when the caller DID complete the IVR step (answered the question, pressed the key, gave their zip) and the buyer still never put a live human on, or the IVR just looped / held with no question for the caller to answer.
  - Check the transcript carefully for caller speech after each prompt. Silence after "are you calling for a quote?" or "I didn't hear you" from the IVR means the caller did not respond.
- Do NOT mark a call as "buyer fault" if the buyer's agent actually answered and had a substantive conversation.
- Use the TRANSCRIPT FACTS below. Many speaker turn changes and lots of speech mean people were TALKING, which is not hold, dead air or IVR-only. A caller answering IVR prompts (zip code, "yes") is still IVR-only; a rep asking questions and reacting to answers is a live agent.
- "excessive_hold_dropped" requires the transcript to actually show a long stretch of hold message/music near the END of the call with the caller dropping during it.

CALL METADATA (for your reference, verify against the transcript):
- Vendor (traffic source): ${ctx.vendorName}
- Buyer that received the call: ${ctx.buyerName || 'Unknown'}
- Campaign: ${ctx.campaignName || 'Unknown'}
- Total duration: ${ctx.duration}s | Answered duration: ${ctx.answeredDuration}s (TrackDrive cannot see the buyer's agents, so it does not report agent talk time; judge that from the transcript)
- TrackDrive status: ${ctx.status || 'unknown'} | Disposition: ${ctx.disposition || 'none'} | Caller state: ${ctx.callerState || 'unknown'}

TRANSCRIPT FACTS (computed from the audio, reliable):
${facts}
- WHO ENDED THE CALL (from the phone system, reliable): ${ctx.endedBy === 'callee' ? 'the BUYER side hung up' : ctx.endedBy === 'caller' ? 'the CALLER (consumer) hung up' : ctx.endedBy ? `ended by ${ctx.endedBy}` : 'unknown, judge from the transcript'}

WHO IS WHO IN THE TRANSCRIPT:
- Speaker labels (A, B, C) are arbitrary. Recorded messages like "this call may be recorded", "please hold while we connect you" and IVR menus come from the routing/buyer side, NOT the caller.
- The BUYER's agent is the one who greets with a company name, asks qualifying questions, quotes prices or books appointments. The CALLER is the consumer who dialed in and describes their need.
- Never treat the buyer's agent as the caller or the other way round. Use the hang-up fact above: if the buyer side hung up, "caller_hung_up_early" is wrong; if the caller hung up, "buyer_hung_up" is wrong.

DECIDING BUYER vs VENDOR (publisher) FAULT:
- Ask: was this a real, qualified consumer for this campaign who wanted the service?
  - YES, and the buyer side failed them (no agent, IVR dead end, long hold, rejected them, hung up on them) -> buyer fault.
  - NO (not interested, not the decision maker, wrong service, doesn't qualify e.g. renter for a homeowner offer, junk/spam, no one on the line, hung up before anyone answered) -> vendor fault, even if the buyer's agent is the one who ended the call.
- If the buyer's agent ended the call BECAUSE the caller was unqualified or wrong intent, use caller_not_qualified / caller_not_interested (vendor), not buyer_rejected_live or buyer_hung_up.
- buyer_rejected_live means a QUALIFIED caller was turned away by the buyer.

Respond with RAW JSON ONLY (no markdown, no code blocks) in this exact shape. Fill the three caller facts FIRST, from what the caller actually says:
{
  "caller_need": "<what the caller says they want, in a few words, or 'nothing said'>",
  "caller_is_customer": <true if the caller is a consumer wanting to buy/book the service for their home/vehicle/policy; false if they are a job seeker, a salesperson/vendor, an existing customer only calling about a past job, a wrong number, spam/robocall, or no one is on the line; null if they never got to say>,
  "need_matches_campaign": <true if what the caller wants is something the campaign "${ctx.campaignName || 'Unknown'}" covers, read broadly (HVAC = any heating or air conditioning repair, install, replacement or service; Roofing = any roof repair/replacement/inspection; Pest = any pest/rodent/termite control; Plumbing = any plumbing or drain issue; insurance = a quote or policy for that line); false if they want a different service; null if they never said>,
  "outcome_reason": "<short snake_case reason, one of: successful_interaction, appointment_booked, dead_air_no_agent, no_carrier_available, buyer_rejected_out_of_area, buyer_rejected_live, buyer_hung_up, excessive_hold_dropped, ivr_no_live_agent, caller_hung_up_early, caller_unresponsive_ivr, caller_not_interested, caller_not_qualified, bad_caller_audio, language_barrier, duplicate_repeat_caller, spam_invalid, short_no_billable_duration, other>",
  "fault_side": "<buyer|vendor|external|neutral>",
  "what_happened": "<2-3 sentence plain-English description of what actually occurred on the call>",
  "fix_suggestion": "<one concrete, specific suggestion for the at-fault party to prevent this; if neutral/external, give a brief note>"
}`;
  }

  /** Process an array of calls with bounded concurrency. */
  async reviewCallsBatched(
    calls: any[],
    concurrency = 5,
  ): Promise<{ reviews: CallReview[]; failures: { id: string; error: string }[] }> {
    const reviews: CallReview[] = [];
    const failures: { id: string; error: string }[] = [];
    let idx = 0;

    const worker = async () => {
      while (idx < calls.length) {
        const current = calls[idx++];
        try {
          const review = await this.reviewCall(current);
          reviews.push(review);
        } catch (err: any) {
          this.logger.warn(`Review failed for call ${current?.id}: ${err.message}`);
          failures.push({ id: String(current?.id), error: err.message });
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, calls.length) }, () => worker());
    await Promise.all(workers);
    return { reviews, failures };
  }

  /** Persist reviews to DB (idempotent per call+date). */
  async storeReviews(reviews: CallReview[], reviewDate: string): Promise<number> {
    let stored = 0;
    for (const r of reviews) {
      try {
        await this.prisma.non_conversion_review.upsert({
          where: {
            trackdrive_call_id_review_date: {
              trackdrive_call_id: r.trackdrive_call_id,
              review_date: reviewDate,
            },
          },
          update: {
            vendor_name: r.vendor_name,
            vendor_td_id: r.vendor_td_id,
            buyer_name: r.buyer_name,
            buyer_td_id: r.buyer_td_id,
            campaign_name: r.campaign_name,
            caller_number: r.caller_number,
            caller_city: r.caller_city,
            caller_state: r.caller_state,
            number_called: r.number_called,
            duration: r.duration,
            call_status: r.call_status,
            fault_side: r.fault_side,
            outcome_reason: r.outcome_reason,
            what_happened: r.what_happened,
            fix_suggestion: r.fix_suggestion,
            recording_url: r.recording_url,
            raw_ai_response: r.raw_ai_response,
          },
          create: {
            trackdrive_call_id: r.trackdrive_call_id,
            review_date: reviewDate,
            vendor_name: r.vendor_name,
            vendor_td_id: r.vendor_td_id,
            buyer_name: r.buyer_name,
            buyer_td_id: r.buyer_td_id,
            campaign_name: r.campaign_name,
            caller_number: r.caller_number,
            caller_city: r.caller_city,
            caller_state: r.caller_state,
            number_called: r.number_called,
            duration: r.duration,
            call_status: r.call_status,
            fault_side: r.fault_side,
            outcome_reason: r.outcome_reason,
            what_happened: r.what_happened,
            fix_suggestion: r.fix_suggestion,
            recording_url: r.recording_url,
            raw_ai_response: r.raw_ai_response,
          },
        });
        stored++;
      } catch (err: any) {
        this.logger.warn(`Failed to store review for call ${r.trackdrive_call_id}: ${err.message}`);
      }
    }
    return stored;
  }

  /** Fetch stored reviews for a date. */
  async getReviews(reviewDate: string) {
    return this.prisma.non_conversion_review.findMany({
      where: { review_date: reviewDate },
      orderBy: [{ fault_side: 'asc' }, { vendor_name: 'asc' }],
    });
  }

  /** Resolve the target date string (defaults to today in configured timezone). */
  async resolveDate(input?: string): Promise<string> {
    if (input && /^\d{4}-\d{2}-\d{2}$/.test(input)) return input;
    const tz = await this.getTimezone();
    if (input === 'yesterday') {
      const d = new Date();
      d.setDate(d.getDate() - 1);
      return this.dateStringInTz(tz, d);
    }
    return this.dateStringInTz(tz);
  }

  // ---------------------------------------------------------------------------
  // Reporting
  // ---------------------------------------------------------------------------

  private prettyReason(reason: string): string {
    return String(reason || 'other')
      .split('_')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }

  /** Aggregate reviews by a key, counting outcome reasons within each group. */
  private aggregateBy(
    reviews: CallReview[],
    keyFn: (r: CallReview) => string,
  ): {
    key: string;
    total: number;
    reasons: { reason: string; count: number }[];
    examples: CallReview[];
  }[] {
    const groups = new Map<string, CallReview[]>();
    for (const r of reviews) {
      const k = keyFn(r) || 'Unknown';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r);
    }
    const out = Array.from(groups.entries()).map(([key, rs]) => {
      const reasonCounts = new Map<string, number>();
      for (const r of rs) {
        const reason = r.outcome_reason || 'other';
        reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
      }
      const reasons = Array.from(reasonCounts.entries())
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count);
      return { key, total: rs.length, reasons, examples: rs.slice(0, 3) };
    });
    return out.sort((a, b) => b.total - a.total);
  }

  private escapeHtml(str: string): string {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /** Build the two-sided HTML email report. */
  buildEmailHtml(reviews: CallReview[], dateStr: string, meta?: { totalNonConverted?: number; reviewed?: number; failures?: number }): string {
    const buyerReviews = reviews.filter((r) => r.fault_side === 'buyer');
    const vendorReviews = reviews.filter((r) => r.fault_side === 'vendor');
    const externalReviews = reviews.filter((r) => r.fault_side === 'external');
    const neutralReviews = reviews.filter((r) => r.fault_side === 'neutral');

    const buyerAgg = this.aggregateBy(buyerReviews, (r) => r.buyer_name || 'Unknown Buyer');
    const vendorAgg = this.aggregateBy(vendorReviews, (r) => r.vendor_name || 'Unknown Vendor');

    const card = (label: string, value: string | number, color: string) => `
      <div style="flex:1;min-width:120px;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:16px;text-align:center;">
        <div style="font-size:26px;font-weight:700;color:${color};line-height:1;">${value}</div>
        <div style="font-size:12px;color:#6b7280;margin-top:6px;text-transform:uppercase;letter-spacing:.04em;">${label}</div>
      </div>`;

    const renderGroup = (
      title: string,
      subtitle: string,
      agg: { key: string; total: number; reasons: { reason: string; count: number }[]; examples: CallReview[] }[],
      accent: string,
    ) => {
      if (agg.length === 0) {
        return `<div style="margin-top:28px;">
          <h2 style="font-size:18px;color:#111827;margin:0 0 4px;">${title}</h2>
          <p style="font-size:13px;color:#6b7280;margin:0 0 12px;">${subtitle}</p>
          <p style="font-size:14px;color:#6b7280;">No calls attributed to this side today.</p>
        </div>`;
      }
      const rows = agg
        .map((g) => {
          const reasonList = g.reasons
            .map(
              (r) =>
                `<span style="display:inline-block;background:#f3f4f6;border-radius:12px;padding:3px 10px;margin:2px 4px 2px 0;font-size:12px;color:#374151;">${this.escapeHtml(
                  this.prettyReason(r.reason),
                )}: <b>${r.count}</b></span>`,
            )
            .join('');
          const example = g.examples[0];
          const exampleLine = example
            ? `<div style="font-size:12px;color:#6b7280;margin-top:8px;font-style:italic;">e.g. ${this.escapeHtml(
                (example.what_happened || '').slice(0, 180),
              )}</div>`
            : '';
          return `<tr>
            <td style="padding:14px 12px;border-bottom:1px solid #eef0f3;vertical-align:top;">
              <div style="font-weight:600;color:#111827;font-size:15px;">${this.escapeHtml(g.key)}</div>
              <div style="margin-top:6px;">${reasonList}</div>
              ${exampleLine}
            </td>
            <td style="padding:14px 12px;border-bottom:1px solid #eef0f3;text-align:right;vertical-align:top;">
              <span style="display:inline-block;background:${accent};color:#fff;border-radius:8px;padding:6px 12px;font-weight:700;font-size:15px;">${g.total}</span>
            </td>
          </tr>`;
        })
        .join('');
      return `<div style="margin-top:28px;">
        <h2 style="font-size:18px;color:#111827;margin:0 0 4px;">${title}</h2>
        <p style="font-size:13px;color:#6b7280;margin:0 0 12px;">${subtitle}</p>
        <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;">
          <thead>
            <tr style="background:#f9fafb;">
              <th style="text-align:left;padding:10px 12px;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:.04em;">${title.includes('Buyer') ? 'Buyer' : 'Vendor'} &amp; Reasons</th>
              <th style="text-align:right;padding:10px 12px;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:.04em;">Calls</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    };

    const total = reviews.length;
    const metaLine = meta
      ? `<p style="font-size:12px;color:#9ca3af;margin:6px 0 0;">${meta.totalNonConverted ?? total} non-converted calls with recordings · ${meta.reviewed ?? total} reviewed${
          meta.failures ? ` · ${meta.failures} could not be analyzed` : ''
        }</p>`
      : '';

    return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:680px;margin:0 auto;padding:24px 16px;">
    <div style="background:linear-gradient(135deg,#1e293b,#334155);border-radius:12px;padding:24px;color:#fff;">
      <div style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;opacity:.8;">GrovLabs Inc · Non-Conversion QA</div>
      <div style="font-size:22px;font-weight:700;margin-top:4px;">Daily Non-Conversion Review</div>
      <div style="font-size:14px;opacity:.85;margin-top:2px;">${dateStr}</div>
      ${metaLine.replace('#9ca3af', '#cbd5e1')}
    </div>

    <div style="display:flex;gap:12px;margin-top:20px;flex-wrap:wrap;">
      ${card('Reviewed', total, '#111827')}
      ${card('Buyer Fault', buyerReviews.length, '#dc2626')}
      ${card('Vendor Fault', vendorReviews.length, '#d97706')}
      ${card('External/Neutral', externalReviews.length + neutralReviews.length, '#6b7280')}
    </div>

    ${renderGroup(
      'Buyer-Side Report (Buyer Negligence)',
      'Calls the buyer bid on and won, then failed. The buyer saw the caller data before bidding.',
      buyerAgg,
      '#dc2626',
    )}

    ${renderGroup(
      'Vendor-Side Report (Lead Quality)',
      'Calls that failed because of the lead/caller the vendor sent.',
      vendorAgg,
      '#d97706',
    )}

    <p style="font-size:12px;color:#9ca3af;margin-top:28px;text-align:center;">
      Automated report from the GrovLabs QA Agent. Reply to this email to reach UJ.
    </p>
  </div>
</body>
</html>`;
  }

  /** Build a concise, clean Telegram summary (professional, minimal emojis). */
  buildTelegramSummary(reviews: CallReview[], dateStr: string): string {
    const buyerReviews = reviews.filter((r) => r.fault_side === 'buyer');
    const vendorReviews = reviews.filter((r) => r.fault_side === 'vendor');
    const otherCount = reviews.length - buyerReviews.length - vendorReviews.length;

    const buyerAgg = this.aggregateBy(buyerReviews, (r) => r.buyer_name || 'Unknown Buyer');
    const vendorAgg = this.aggregateBy(vendorReviews, (r) => r.vendor_name || 'Unknown Vendor');

    const lines: string[] = [];
    lines.push(`<b>Non-Conversion QA — ${this.escapeHtml(dateStr)}</b>`);
    lines.push('');
    lines.push(
      `Reviewed <b>${reviews.length}</b> non-converted calls — Buyer fault: <b>${buyerReviews.length}</b>, Vendor fault: <b>${vendorReviews.length}</b>, Other: <b>${otherCount}</b>`,
    );

    if (buyerAgg.length) {
      lines.push('');
      lines.push('<b>Buyer-side (buyer negligence)</b>');
      for (const g of buyerAgg.slice(0, 6)) {
        const top = g.reasons.slice(0, 2).map((r) => `${this.prettyReason(r.reason)} ${r.count}`).join(', ');
        lines.push(`• ${this.escapeHtml(g.key)}: <b>${g.total}</b> (${this.escapeHtml(top)})`);
      }
    }

    if (vendorAgg.length) {
      lines.push('');
      lines.push('<b>Vendor-side (lead quality)</b>');
      for (const g of vendorAgg.slice(0, 6)) {
        const top = g.reasons.slice(0, 2).map((r) => `${this.prettyReason(r.reason)} ${r.count}`).join(', ');
        lines.push(`• ${this.escapeHtml(g.key)}: <b>${g.total}</b> (${this.escapeHtml(top)})`);
      }
    }

    lines.push('');
    lines.push('Full breakdown sent to your email.');
    return lines.join('\n');
  }

  /** Send the HTML report via SMTP. */
  private async sendEmail(subject: string, html: string, recipients: string[]): Promise<void> {
    const nodemailer = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    for (const recipient of recipients) {
      try {
        const result = await transporter.sendMail({
          from: `"GrovLabs Inc" <${process.env.SMTP_FROM_EMAIL || 'noreply@grovlabs.com'}>`,
          to: recipient,
          replyTo: 'uj@grovlabs.com',
          subject,
          html,
        });
        this.logger.log(`Non-conversion report email sent to ${recipient} (${result.messageId})`);
      } catch (err: any) {
        this.logger.error(`Email error for ${recipient}: ${err.message}`);
      }
    }
  }

  /** Send the Telegram summary. */
  private async sendTelegram(text: string): Promise<void> {
    const botToken = this.config.get<string>('TELEGRAM_BOT_TOKEN', '');
    const chatId = this.config.get<string>('TELEGRAM_CHAT_ID', '');
    if (!botToken || !chatId) {
      this.logger.warn('Telegram not configured; skipping summary');
      return;
    }
    try {
      await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      this.logger.log('Non-conversion Telegram summary sent');
    } catch (err: any) {
      this.logger.error(`Telegram summary failed: ${err.message}`);
    }
  }

  /** Send Discord webhook with embed. */
  private async sendDiscord(reviews: CallReview[], dateStr: string): Promise<void> {
    // Try database settings first, fall back to env var
    const settings = await this.prisma.scheduler_settings.findUnique({ where: { id: 'singleton' } });
    const webhookUrl = (settings?.discord_enabled && settings?.discord_webhook_url)
      ? settings.discord_webhook_url
      : this.config.get<string>('DISCORD_WEBHOOK_URL', '');
    if (!webhookUrl) {
      this.logger.warn('Discord webhook not configured; skipping');
      return;
    }

    const buyerFault = reviews.filter((r) => r.fault_side === 'buyer');
    const vendorFault = reviews.filter((r) => r.fault_side === 'vendor');
    const externalFault = reviews.filter((r) => r.fault_side === 'external');
    const neutral = reviews.filter((r) => r.fault_side === 'neutral');

    // Aggregate by buyer/vendor
    const byBuyer = new Map<string, number>();
    const byVendor = new Map<string, number>();
    for (const r of buyerFault) {
      const name = r.buyer_name || 'Unknown';
      byBuyer.set(name, (byBuyer.get(name) || 0) + 1);
    }
    for (const r of vendorFault) {
      const name = r.vendor_name || 'Unknown';
      byVendor.set(name, (byVendor.get(name) || 0) + 1);
    }

    const buyerBreakdown = Array.from(byBuyer.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => `• ${name}: ${count}`)
      .join('\n') || 'None';

    const vendorBreakdown = Array.from(byVendor.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => `• ${name}: ${count}`)
      .join('\n') || 'None';

    // Recent call examples with caller ID, buyer, vendor
    const recentCalls = reviews.slice(0, 5).map((r) => {
      const caller = r.caller_number || 'Unknown';
      const buyer = r.buyer_name || 'No buyer';
      const vendor = r.vendor_name || 'Unknown';
      const fault = r.fault_side.charAt(0).toUpperCase() + r.fault_side.slice(1);
      const reason = this.prettyReason(r.outcome_reason);
      return `• \`${caller}\` → **${buyer}** via ${vendor} [${fault}: ${reason}]`;
    }).join('\n') || 'None';

    const embed = {
      title: `Non-Conversion QA Report — ${dateStr}`,
      color: 0xf59e0b, // Amber
      fields: [
        { name: 'Total Reviewed', value: String(reviews.length), inline: true },
        { name: 'Buyer Fault', value: String(buyerFault.length), inline: true },
        { name: 'Vendor Fault', value: String(vendorFault.length), inline: true },
        { name: 'External/Neutral', value: String(externalFault.length + neutral.length), inline: true },
        { name: 'Top Buyers (at fault)', value: buyerBreakdown, inline: false },
        { name: 'Top Vendors (at fault)', value: vendorBreakdown, inline: false },
        { name: `Recent Calls (${Math.min(5, reviews.length)} of ${reviews.length})`, value: recentCalls, inline: false },
      ],
      footer: { text: 'GrovLabs Non-Conversion QA' },
      timestamp: new Date().toISOString(),
    };

    try {
      await axios.post(webhookUrl, { embeds: [embed] });
      this.logger.log('Non-conversion Discord report sent');
    } catch (err: any) {
      this.logger.error(`Discord webhook failed: ${err.message}`);
    }
  }

  /**
   * Full orchestration: fetch non-converted calls -> review -> store -> report.
   * Designed to be called in the background (fire-and-forget) from the controller.
   */
  async runDailyReview(
    dateStr: string,
    options?: { cap?: number; notify?: boolean },
  ): Promise<{
    date: string;
    totalNonConverted: number;
    reviewed: number;
    failures: number;
    stored: number;
    buyerFault: number;
    vendorFault: number;
  }> {
    const cap = options?.cap ?? 300;
    const notify = options?.notify ?? true;

    this.logger.log(`Starting non-conversion review for ${dateStr} (cap ${cap})`);
    const nonConverted = await this.fetchNonConvertedCalls(dateStr);
    const totalNonConverted = nonConverted.length;
    // Calls the real-time QA already reviewed are reused, not re-analyzed (same verdict, no second AI run).
    const ids = nonConverted.map((c) => String(c.id ?? c.call_id ?? ''));
    const existing = ids.length
      ? await this.prisma.non_conversion_review.findMany({ where: { trackdrive_call_id: { in: ids } }, orderBy: { created_at: 'desc' } })
      : [];
    const existingById = new Map<string, any>();
    for (const r of existing) if (!existingById.has(r.trackdrive_call_id)) existingById.set(r.trackdrive_call_id, r);
    const toReview = nonConverted.filter((c) => !existingById.has(String(c.id ?? c.call_id ?? ''))).slice(0, cap);
    this.logger.log(`Reusing ${existingById.size} existing reviews, analyzing ${toReview.length} new calls`);

    const { reviews: fresh, failures } = await this.reviewCallsBatched(toReview, 5);
    const stored = await this.storeReviews(fresh, dateStr);
    const reviews: CallReview[] = [...fresh, ...([...existingById.values()] as CallReview[])];

    const buyerFault = reviews.filter((r) => r.fault_side === 'buyer').length;
    const vendorFault = reviews.filter((r) => r.fault_side === 'vendor').length;

    if (notify) {
      const settings = await this.prisma.scheduler_settings.findUnique({ where: { id: 'singleton' } });
      const subject = `Non-Conversion QA — ${dateStr}: ${reviews.length} reviewed (Buyer ${buyerFault}, Vendor ${vendorFault})`;
      const html = this.buildEmailHtml(reviews, dateStr, {
        totalNonConverted,
        reviewed: reviews.length,
        failures: failures.length,
      });
      if (settings?.email_enabled && settings?.email_recipients) {
        const recipients = settings.email_recipients.split(',').map((e) => e.trim()).filter(Boolean);
        if (recipients.length > 0) await this.sendEmail(subject, html, recipients);
      }
      await this.sendDiscord(reviews, dateStr);
    }

    this.logger.log(
      `Non-conversion review for ${dateStr} complete: reviewed ${reviews.length}, failures ${failures.length}, stored ${stored}`,
    );

    return {
      date: dateStr,
      totalNonConverted,
      reviewed: reviews.length,
      failures: failures.length,
      stored,
      buyerFault,
      vendorFault,
    };
  }

  /**
   * Backfill a date range, processing up to maxDays per invocation.
   * Idempotent - skips days that already have reviews.
   */
  async backfillRange(
    from: string,
    to: string,
    maxCallsPerDay: number = 100,
    maxDays: number = 3,
  ): Promise<{
    from: string;
    to: string;
    daysProcessed: string[];
    daysSkipped: string[];
    totalReviewed: number;
    totalStored: number;
    done: boolean;
    nextDate: string | null;
  }> {
    const dates: string[] = [];
    const start = new Date(from);
    const end = new Date(to);

    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      dates.push(d.toISOString().split('T')[0]);
    }

    const daysProcessed: string[] = [];
    const daysSkipped: string[] = [];
    let totalReviewed = 0;
    let totalStored = 0;
    let nextDate: string | null = null;

    for (const dateStr of dates) {
      if (daysProcessed.length >= maxDays) {
        nextDate = dateStr;
        break;
      }

      // Check if this date already has reviews
      const existingReviews = await this.prisma.non_conversion_review.count({
        where: { review_date: dateStr },
      });

      if (existingReviews > 0) {
        this.logger.log(`Backfill: ${dateStr} already has ${existingReviews} reviews, skipping`);
        daysSkipped.push(dateStr);
        continue;
      }

      this.logger.log(`Backfill: Processing ${dateStr}...`);
      try {
        const result = await this.runDailyReview(dateStr, {
          cap: maxCallsPerDay,
          notify: false,
        });
        daysProcessed.push(dateStr);
        totalReviewed += result.reviewed;
        totalStored += result.stored;
      } catch (err: any) {
        this.logger.error(`Backfill failed for ${dateStr}: ${err.message}`);
        daysProcessed.push(dateStr); // Count as processed to avoid infinite loop
      }
    }

    const done = nextDate === null;
    this.logger.log(
      `Backfill chunk complete: ${daysProcessed.length} days processed, ${daysSkipped.length} skipped, done=${done}`,
    );

    return {
      from,
      to,
      daysProcessed,
      daysSkipped,
      totalReviewed,
      totalStored,
      done,
      nextDate,
    };
  }
}
