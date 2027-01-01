'use strict';
const { answerLocalGuru } = require('./local_guru');

function registerChatRoutes(app, {
  requireAuth, rateLimit, identityOf, entitlementsFor, reserveFeature,
  CHAT_DAILY_LIMIT, CHAT_SYSTEM_PROMPT, guruContextBlock, geminiGenerate,
  refundDailyAi, firestore, sendFailure, trackLocalUsage,
}) {
  app.post('/chat', requireAuth, rateLimit('/chat'), async (req, res) => {
    let reservation;
    try {
      const { message, history, context } = req.body || {};
      if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'message required' });
      }

      // Guru is a PRO feature. Every chat turn is billed to us through Gemini,
      // so it is gated on the same paid or owner entitlements the scans use. The app mirrors this
      // by only opening the assistant for Pro users, but the check lives here
      // because the client is not the authority.
      const ent = await entitlementsFor(identityOf(req));
      if (!ent.subscribed) {
        return res.status(403).json({
          error: 'pro_required',
          message: 'Guru is a Pro feature. Upgrade to keep chatting.',
        });
      }

      reservation = await reserveFeature(req, res, 'chat', CHAT_DAILY_LIMIT);
      if (!reservation) return;

      const userMsg = message.trim().slice(0, 2000);
      // The local matcher accepts only self-contained, explicit daily queries.
      const local = answerLocalGuru(userMsg, context);
      if (local) {
        if (trackLocalUsage) await trackLocalUsage('chat');
        return res.json({ reply: local });
      }
      const turns = (Array.isArray(history) ? history : [])
        .slice(-10)
        .filter((t) => t && (t.role === 'user' || t.role === 'model') && typeof t.text === 'string')
        .map((t) => ({ role: t.role, parts: [{ text: String(t.text).slice(0, 2000) }] }));
      turns.push({ role: 'user', parts: [{ text: userMsg }] });

      const resp = await geminiGenerate({
        systemInstruction: { parts: [{ text: CHAT_SYSTEM_PROMPT + guruContextBlock(context) }] },
        contents: turns,
      }, 'chat', identityOf(req).uid);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error?.message || `HTTP ${resp.status}`);
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!text) throw new Error('Empty response from AI');
      res.json({ reply: text.slice(0, 2000) });
    } catch (e) {
      if (reservation) await refundDailyAi({ firestore, reservation });
      return sendFailure(req, res, e);
    }
  });
}

module.exports = { registerChatRoutes };
