'use strict';
// Reply routing for the service's /event endpoint (resident.cjs): held replies, reply candidates and streamed
// chunks, each judged by the talk-back gate and spoken through the controller. `record` writes the request log;
// `spokenLimits()` gives the current spoken length; `holdMs` is the hold time.
function createReplyRouter({ gate, controller, record, spokenLimits, holdMs }) {
  const seen = new Map();
  // Held replies: released by a matching turn for the same session (and turn id, when one was sent) within
  // HOLD_MS, else logged as not_talkback. The text stays in memory only.
  const held = new Map(),
    HOLD_MS = holdMs;
  function hold(key, turnId, text, meta) {
    const id = key + ':' + meta.turn + ':' + Date.now() + ':' + Math.random();
    const timer = setTimeout(() => {
      if (held.delete(id))
        record({
          ...meta,
          route: '/event',
          event: 'reply',
          status: 200,
          accepted: false,
          reason: 'not_talkback',
          decision: 'not_talkback',
          detail: 'held_expired'
        });
    }, HOLD_MS);
    timer.unref?.();
    held.set(id, { key, turnId, text, meta, timer });
    while (held.size > 20) {
      const [first, value] = held.entries().next().value;
      clearTimeout(value.timer);
      held.delete(first);
    }
  }
  function releaseHeld(key, turnId) {
    for (const [id, h] of held) {
      if (h.key !== key || (turnId && h.turnId && h.turnId !== turnId)) continue;
      held.delete(id);
      clearTimeout(h.timer);
      const decision = gate.reply(key, h.turnId);
      const queued = decision.speak && controller.reply(h.text);
      record({
        ...h.meta,
        route: '/event',
        event: 'reply',
        status: queued ? 202 : 200,
        accepted: !!queued,
        reason: queued
          ? 'queued'
          : decision.decision === 'mode_off'
            ? 'disabled'
            : decision.speak
              ? controller.lastSpeech?.reason || 'suppressed'
              : 'not_talkback',
        decision: decision.decision,
        detail: 'held_released'
      });
      return;
    }
  }
  // A reply judged by the talk-back gate and spoken if owned. `answer(code, value, meta)` reports the outcome:
  // the HTTP response, or the request log for a reply decided later (a committed candidate).
  function finalReply(key, turnId, text, id, meta, answer) {
    if (seen.has(key + ':' + id)) {
      answer(200, { accepted: false, reason: 'duplicate' }, meta);
      return;
    }
    seen.set(key + ':' + id, Date.now());
    while (seen.size > 1000) seen.delete(seen.keys().next().value);
    const decision = gate.reply(key, turnId);
    meta = { ...meta, decision: decision.decision };
    // A reply can overtake its own turn event (Codex runs both hooks in the background). While a talk-back
    // draft still waits for its turn, an unmatched reply is held briefly instead of being judged at once.
    if (!decision.speak && decision.decision === 'not_talkback' && gate.status().pending === 'dictation') {
      hold(key, turnId, text, meta);
      answer(202, { accepted: true, reason: 'held' }, { ...meta, decision: 'held' });
      return;
    }
    if (!decision.speak) {
      answer(200, { accepted: false, reason: decision.decision === 'mode_off' ? 'disabled' : 'not_talkback' }, meta);
      return;
    }
    if (controller.reply(text)) {
      answer(202, { accepted: true, reason: 'queued' }, meta);
      return;
    }
    const speech = controller.lastSpeech || {};
    answer(
      200,
      { accepted: false, reason: speech.reason || 'suppressed', ...(speech.detail ? { detail: speech.detail } : {}) },
      meta
    );
  }
  // Reply candidates (event 'reply' with final:false): harnesses such as Cursor report each assistant message of
  // a turn, including in-between ones. The newest candidate per session and turn replaces the previous one and is
  // judged only when 'reply-end' arrives with status completed (or none); aborted or errored turns are discarded.
  // Text stays in memory; an uncommitted candidate is dropped after CANDIDATE_MS.
  const candidates = new Map(),
    ended = new Map(),
    streams = new Map(),
    CANDIDATE_MS = 30 * 60000,
    END_GRACE_MS = holdMs;
  const later = meta => (code, value, m) =>
    record({
      ...m,
      route: '/event',
      event: 'reply',
      status: code,
      accepted: value.accepted === true,
      reason: value.reason,
      ...(value.detail ? { detail: value.detail } : {})
    });
  function replyChunk(key, turnId, text, id, isFinal, meta, answer) {
    if (seen.has(key + ':' + id)) {
      answer(200, { accepted: false, reason: 'duplicate' }, meta);
      return;
    }
    seen.set(key + ':' + id, Date.now());
    while (seen.size > 1000) seen.delete(seen.keys().next().value);
    const slot = key + '\0' + (turnId || '');
    let stream = streams.get(slot);
    if (!stream) {
      const decision = gate.reply(key, turnId);
      meta = { ...meta, decision: decision.decision };
      const timer = setTimeout(() => streams.delete(slot), CANDIDATE_MS);
      timer.unref?.();
      stream = {
        speak: decision.speak,
        decision: decision.decision,
        rawParts: [],
        spokenChars: 0,
        capped: false,
        first: true,
        done: false,
        timer
      };
      streams.set(slot, stream);
      while (streams.size > 50) {
        const [firstKey, val] = streams.entries().next().value;
        clearTimeout(val.timer);
        streams.delete(firstKey);
      }
    } else {
      meta = { ...meta, decision: stream.decision };
    }
    if (stream.done) {
      answer(200, { accepted: false, reason: 'stream_ended' }, meta);
      return;
    }
    if (!stream.speak) {
      if (isFinal) {
        clearTimeout(stream.timer);
        streams.delete(slot);
      }
      answer(200, { accepted: false, reason: stream.decision === 'mode_off' ? 'disabled' : 'not_talkback' }, meta);
      return;
    }
    const piece = String(text || '').trim();
    let queued = false;
    if (piece) {
      stream.rawParts.push(piece);
      const fullRaw = stream.rawParts.join(' ');
      const limits = spokenLimits();
      if (!stream.capped) {
        if (limits.chars > 0 && stream.spokenChars >= limits.chars) {
          stream.capped = true;
          if (controller.lastSpokenReply) controller.lastSpokenReply.raw = fullRaw;
        } else {
          queued = controller.reply(piece, { streamChunk: true, streamRaw: fullRaw, streamFirst: stream.first });
          stream.first = false;
          if (queued) {
            stream.spokenChars += piece.length;
            if (limits.chars > 0 && stream.spokenChars >= limits.chars) stream.capped = true;
          }
        }
      } else if (controller.lastSpokenReply) {
        controller.lastSpokenReply.raw = fullRaw;
      }
    }
    if (isFinal) {
      stream.done = true;
      clearTimeout(stream.timer);
      streams.delete(slot);
      if (stream.rawParts.length && controller.lastSpokenReply)
        controller.lastSpokenReply.raw = stream.rawParts.join(' ');
    }
    answer(
      queued ? 202 : 200,
      {
        accepted: true,
        reason: queued ? 'queued' : isFinal ? 'stream_ended' : stream.capped ? 'capped' : 'accepted'
      },
      meta
    );
  }
  function candidate(key, turnId, text, id, meta, answer) {
    const slot = key + '\0' + (turnId || '');
    // The end event can arrive first; a candidate within the grace period is then the final answer.
    const end = ended.get(slot);
    if (end && Date.now() - end.at < END_GRACE_MS) {
      ended.delete(slot);
      answer(202, { accepted: true, reason: 'candidate' }, { ...meta, decision: 'candidate' });
      if (!end.status || end.status === 'completed')
        finalReply(key, turnId, text, id, { ...meta, detail: 'committed_late' }, later(meta));
      return;
    }
    const previous = candidates.get(slot);
    if (previous) clearTimeout(previous.timer);
    const timer = setTimeout(() => candidates.delete(slot), CANDIDATE_MS);
    timer.unref?.();
    candidates.set(slot, { text, id, meta, timer });
    while (candidates.size > 50) {
      const [first, value] = candidates.entries().next().value;
      clearTimeout(value.timer);
      candidates.delete(first);
    }
    answer(202, { accepted: true, reason: 'candidate' }, { ...meta, decision: 'candidate' });
  }
  function replyEnd(key, turnId, status, meta, answer) {
    const slot = key + '\0' + (turnId || '');
    const st = streams.get(slot);
    if (st) {
      st.done = true;
      clearTimeout(st.timer);
      streams.delete(slot);
      answer(200, { accepted: true, reason: 'stream_ended' }, meta);
      return;
    }
    const c = candidates.get(slot);
    if (!c) {
      ended.set(slot, { at: Date.now(), status });
      while (ended.size > 50) ended.delete(ended.keys().next().value);
      answer(200, { accepted: true, reason: 'no_candidate' }, meta);
      return;
    }
    candidates.delete(slot);
    clearTimeout(c.timer);
    if (status && status !== 'completed') {
      answer(200, { accepted: true, reason: 'discarded', detail: status }, meta);
      return;
    }
    finalReply(key, turnId, c.text, c.id, { ...c.meta, event: 'reply-end' }, answer);
  }
  return { releaseHeld, finalReply, replyChunk, candidate, replyEnd };
}
module.exports = { createReplyRouter };
