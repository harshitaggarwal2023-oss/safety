"use strict";

/*
 * Safety Net — chat.html: chat distress detector + AI chat companion.
 *
 * TWO SEPARATE THINGS live in this file, with different data paths:
 *
 * 1. The distress DETECTOR (detectDistress/DISTRESS_PHRASES below) is
 *    unchanged from before: entirely client-side keyword/pattern matching,
 *    no network call, nothing sent anywhere. This is what decides whether
 *    to show the "send an SOS alert?" confirm prompt, and that decision is
 *    made 100% on-device before anything is ever sent anywhere.
 *
 * 2. The AI chat REPLY (sendToAi() below) is new and DOES call a server —
 *    every message you send gets POSTed to this app's own /api/chat
 *    endpoint (a small Vercel serverless function), which relays it to
 *    OpenAI and returns a reply. This is the first thing in this project
 *    that leaves the browser by default. See index.html/chat.html's
 *    updated copy and HANDOFF.md for the honest breakdown — the old "runs
 *    entirely on your device" / "never sent anywhere" claims only ever
 *    applied to the detector (#1), and now need to be scoped correctly
 *    now that #2 exists alongside it.
 *
 * ponytail: this is a small hand-authored keyword/phrase list for the
 * detector, not a real NLP classifier — it will miss paraphrased distress
 * and can false-positive on unrelated text (e.g. "that movie's ending
 * scared me"). Ceiling: no understanding of context, negation, or sarcasm.
 * Upgrade path: a proper on-device text classifier if false positive/
 * negative rates matter beyond a hackathon demo — see the disclaimer
 * shown in the UI (#chat-disclaimer), which says exactly this.
 *
 * Because a naive keyword scanner *will* misfire sometimes, the detector
 * never auto-sends an alert the way the check-in dead-man's switch does. A
 * flagged message always shows an inline confirm/dismiss prompt first —
 * the shared SOS pipeline (sos-engine.js) only actually reuses
 * sendSosAlert() if the user taps "Send SOS now". That's the deliberate
 * difference from the check-in switch: a missed check-in means the user
 * *couldn't* respond, so auto-firing is the point; typed text is noisy, so
 * a confirmation gate avoids alert fatigue and false alarms. The AI reply
 * path (#2) never triggers or suppresses an SOS on its own either — it's
 * purely a conversational reply, running independently of the detector.
 *
 * Same DOM-safety discipline as every other file in this project: every
 * piece of user-typed or generated text (including the AI's replies)
 * reaches the DOM via textContent, never innerHTML.
 */

// ---------------------------------------------------------------------------
// Detection — plain-language phrases about being unsafe, followed, trapped,
// or hurt. Scoped to the app's actual purpose (personal physical safety),
// not a general mental-health crisis classifier — see the UI disclaimer for
// what to do if this isn't the right kind of help.
// ---------------------------------------------------------------------------

const DISTRESS_PHRASES = [
  "help me",
  "i need help",
  "please help",
  "send help",
  "im in danger",
  "in danger",
  "someone is following me",
  "im being followed",
  "being followed",
  "hes following me",
  "shes following me",
  "theyre following me",
  "dont feel safe",
  "i feel unsafe",
  "im not safe",
  "not safe here",
  "call the police",
  "call 911",
  "im scared",
  "im really scared",
  "wont let me leave",
  "cant get away",
  "cant leave",
  "im trapped",
  "hes hurting me",
  "shes hurting me",
  "theyre hurting me",
  "hurting me",
  "he hit me",
  "she hit me",
  "come get me now",
  "this is an emergency",
];

function normalizeForMatch(text) {
  return text.toLowerCase().replace(/['’]/g, "");
}

const DISTRESS_PATTERNS = DISTRESS_PHRASES.map((phrase) => {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped.replace(/ /g, "\\s+")}\\b`, "i");
});

function detectDistress(text) {
  const normalized = normalizeForMatch(text);
  return DISTRESS_PATTERNS.some((re) => re.test(normalized));
}

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------

const chatLog = document.getElementById("chat-log");
const chatForm = document.getElementById("chat-form");
const chatInput = document.getElementById("chat-input");

// ---------------------------------------------------------------------------
// Rendering helpers — textContent only, per project-wide XSS discipline.
// ---------------------------------------------------------------------------

function appendUserMessage(text) {
  const div = document.createElement("div");
  div.className = "chat-msg chat-msg-user";
  div.textContent = text;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function appendSystemMessage(text, { flag = false } = {}) {
  const div = document.createElement("div");
  div.className = flag ? "chat-msg chat-msg-system chat-msg-flag" : "chat-msg chat-msg-system";
  div.textContent = text;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}

function appendAiMessage(text) {
  const div = document.createElement("div");
  div.className = "chat-msg chat-msg-ai";
  div.textContent = text; // never innerHTML — AI output is untrusted text like anything else typed/generated in this app
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}

function appendThinkingIndicator() {
  const div = document.createElement("div");
  div.className = "chat-msg chat-msg-ai chat-msg-thinking";
  div.textContent = "…";
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}

// ponytail-relevant guard, new this session (see restructure spec's
// rate-limiting section): if the same distress phrase gets flagged
// multiple times in a short window before the user acts on the first
// prompt, don't stack a second/third identical confirm prompt on top of
// it — a naive keyword scanner re-flagging the same typed phrase (e.g. a
// user repeating themselves, or accidentally submitting twice) shouldn't
// pile up duplicate "Send SOS now?" buttons. This is a UX/spam guard, not
// a security control: a genuinely NEW distress message still always gets
// its own prompt immediately.
let activeConfirmPrompt = null; // { text, row } while a prompt is unresolved

function appendConfirmPrompt(sourceText) {
  if (activeConfirmPrompt) {
    appendSystemMessage(
      "(Still waiting on your answer to the safety check above — please confirm or dismiss that one first.)"
    );
    return;
  }

  const wrap = appendSystemMessage(
    "That sounds like it could be a safety concern. Send an SOS alert to your trusted contact now?",
    { flag: true }
  );

  const row = document.createElement("div");
  row.className = "chat-confirm-row";

  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.className = "btn btn-cancel btn-small";
  sendBtn.textContent = "Send SOS now";

  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "btn btn-secondary btn-small";
  dismissBtn.textContent = "No, I'm okay";

  activeConfirmPrompt = { text: sourceText };

  sendBtn.addEventListener("click", async () => {
    sendBtn.disabled = true;
    dismissBtn.disabled = true;
    activeConfirmPrompt = null;
    appendSystemMessage("Sending SOS…");
    await sendSosAlert("chat-detector");
    appendSystemMessage("SOS triggered — see the status above for send details.");
  });

  dismissBtn.addEventListener("click", () => {
    sendBtn.disabled = true;
    dismissBtn.disabled = true;
    activeConfirmPrompt = null;
    appendSystemMessage("OK — no alert sent.");
  });

  row.append(sendBtn, dismissBtn);
  wrap.appendChild(row);
}

// ---------------------------------------------------------------------------
// AI chat reply — calls this app's own /api/chat (a Vercel serverless
// function), never OpenAI directly from the browser, so the real API key
// never has to exist in client-side code. See file header comment and
// api/chat.js for the full explanation of why this is the one part of
// Safety Net that isn't fully on-device.
// ---------------------------------------------------------------------------

// In-memory only, same as the rest of this page's chat log — cleared on
// reload, never written to localStorage/sessionStorage. This is the
// history sent to /api/chat so the AI has conversational context; it is
// NOT the same list the distress detector uses (the detector only ever
// looks at the single message just typed, synchronously, on-device).
const aiConversation = [];

let aiRequestInFlight = false;

async function sendToAi(userText) {
  // ponytail: simple in-flight guard, same pattern as route-planner.js's
  // routeRequestInFlight — stops a slow reply plus a fast second message
  // from firing two overlapping requests. Not a queue: if a reply is
  // already in flight, this call is just skipped for that message; the
  // next submitted message will pick up the full conversation history
  // (including the one that didn't get its own AI turn) on its own call.
  if (aiRequestInFlight) return;
  aiRequestInFlight = true;

  aiConversation.push({ role: "user", content: userText });
  const thinkingEl = appendThinkingIndicator();

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: aiConversation }),
    });

    const data = await res.json().catch(() => null);

    if (!res.ok || !data || !data.reply) {
      thinkingEl.remove();
      appendSystemMessage(
        (data && data.error) || "Couldn't reach the AI chat right now — please try again in a moment."
      );
      return;
    }

    thinkingEl.remove();
    appendAiMessage(data.reply);
    aiConversation.push({ role: "assistant", content: data.reply });
  } catch (err) {
    console.error("Safety Net: AI chat request failed.", err);
    thinkingEl.remove();
    appendSystemMessage("Couldn't reach the AI chat right now — please try again in a moment.");
  } finally {
    aiRequestInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Input handling
// ---------------------------------------------------------------------------

chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;

  appendUserMessage(text);
  chatInput.value = "";

  // Distress check runs first, synchronously, entirely on-device —
  // unchanged from before and independent of the AI reply below.
  if (detectDistress(text)) {
    appendConfirmPrompt(text);
  }

  // AI reply is separate and async — a flagged message still gets a
  // normal conversational reply alongside the safety confirm prompt,
  // it doesn't replace or block it.
  sendToAi(text);

  chatInput.focus();
});

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

renderSosEngineWidget("sos-engine-mount");
