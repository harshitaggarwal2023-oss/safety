// Safety Net — /api/chat.js
//
// This is the ONE piece of server-side code in an otherwise fully static,
// backend-free project. It exists for exactly one reason: an OpenAI API
// key cannot safely live in client-side JS (anyone could read it from the
// page source and use it on your account). A Vercel serverless function
// is the smallest possible way to keep the key server-side without
// standing up a real backend — this file has no database, no sessions,
// no state; it just relays one request to OpenAI and returns the reply.
//
// Setup: in the Vercel project → Settings → Environment Variables, add
// OPENAI_API_KEY with your real key. Never commit a real key to this
// repo — this file only ever reads it from process.env.
//
// ponytail: no per-IP/per-user rate limiting here — this is a hackathon-
// scale proxy, not a hardened production API. Anyone who can reach this
// endpoint can spend your OpenAI quota. Ceiling: fine for a demo behind a
// low-traffic URL; NOT fine if this URL gets real traffic. Upgrade path:
// add Vercel's built-in rate limiting (or a simple IP-based counter in
// KV/Redis) before using this for anything beyond a demo.

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed." });
    return;
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.error("Safety Net /api/chat: OPENAI_API_KEY is not set.");
    res.status(500).json({ error: "AI chat isn't configured on this deployment yet." });
    return;
  }

  const { messages } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "Request must include a non-empty messages array." });
    return;
  }

  // Only pass through plain {role, content} pairs with role user/assistant,
  // and cap history length — never trust the client payload shape as-is.
  const cleaned = messages
    .filter(
      (m) =>
        m &&
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.trim().length > 0
    )
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));

  if (cleaned.length === 0) {
    res.status(400).json({ error: "No valid messages to send." });
    return;
  }

  const SYSTEM_PROMPT =
    "You are the Safety Net chat companion, inside a personal-safety web app. " +
    "Be warm, brief, and steady. You are not a replacement for emergency " +
    "services: if someone describes being in immediate physical danger, " +
    "gently but clearly encourage them to contact local emergency services " +
    "or use this app's SOS button, in addition to anything else you say. " +
    "You are not a therapist or crisis counselor — for anything beyond " +
    "everyday conversation or safety-planning chat, suggest a real " +
    "professional, local resource, or hotline rather than trying to handle " +
    "it yourself.";

  try {
    const openaiRes = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...cleaned],
        max_tokens: 400,
        temperature: 0.7,
      }),
    });

    if (!openaiRes.ok) {
      const errText = await openaiRes.text();
      console.error("Safety Net /api/chat: OpenAI error", openaiRes.status, errText);
      res.status(502).json({ error: "The AI service is unavailable right now." });
      return;
    }

    const data = await openaiRes.json();
    const reply = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;

    if (!reply) {
      console.error("Safety Net /api/chat: unexpected OpenAI response shape", JSON.stringify(data));
      res.status(502).json({ error: "The AI service returned an unexpected response." });
      return;
    }

    res.status(200).json({ reply });
  } catch (err) {
    console.error("Safety Net /api/chat: request failed", err);
    res.status(502).json({ error: "The AI service is unavailable right now." });
  }
}
