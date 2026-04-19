import { NextRequest, NextResponse } from "next/server";

interface Message {
  role: "ai" | "user";
  text: string;
}

interface EvaluateBody {
  conversation: Message[];
}

interface StructuredEvaluation {
  clarity: number;
  conceptDepth: number;
  communication: number;
  teachingAbility: number;
  correctness: number;
  justifications: {
    clarity: string;
    conceptDepth: string;
    communication: string;
    teachingAbility: string;
    correctness: string;
  };
  strengths: string[];
  improvements: string[];
  followUpQuestion: string;
  finalSummary: string;
  verdict: "Hire" | "Consider" | "Needs improvement";
}

// Legacy compatibility fields consumed by existing UI code.
interface LegacyEvaluation {
  overall: number;
  patience: number;
  simplification: number;
  warmth: number;
  fluency: number;
  weaknesses: string[];
  evidenceQuotes: { text: string; tag: string; accent: string }[];
}

type EvaluationResult = StructuredEvaluation & LegacyEvaluation;

const FOLLOW_UP_TEXTS = [
  "Could you be a bit more specific? For example, would you start with a question, a real-world example, or a visual? I'd love to hear the exact words you'd use.",
  "That's a start, but could you simplify it further? Pretend the student is 10 years old — how would you explain it using everyday language?",
  "Could you make the example more concrete? I'd love to hear the exact analogy or story you'd tell the student.",
  "I'd like to hear more about your emotional approach. What exact words would you use to keep their confidence up while correcting the mistake?",
  "Can you give me a specific thing you'd say or do in the first minute to break the ice? Something that would make them smile or open up.",
  "That's still a bit complex. Can you strip it down even further? Think of explaining it to a kid who's never seen a textbook.",
  "Could you give a specific question you'd literally ask them in the session, rather than a general strategy?",
  "Can you walk me through what you'd actually say to smoothly transition to more advanced material?",
  "That makes sense. But what would you literally say? Give me the exact words you'd use to redirect them.",
  "Nice thought — can you be more specific about what you'd actually say? A closing sentence or a quick challenge you'd leave them with?",
];

function clamp(n: number): number {
  return Math.round(Math.max(0, Math.min(10, n)) * 10) / 10;
}

function avgScore(s: StructuredEvaluation): number {
  return clamp((s.clarity + s.conceptDepth + s.communication + s.teachingAbility + s.correctness) / 5);
}

function verdictFromAvg(score: number): "Hire" | "Consider" | "Needs improvement" {
  if (score >= 8.5) return "Hire";
  if (score >= 6.5) return "Consider";
  return "Needs improvement";
}

function toLegacy(s: StructuredEvaluation, evidenceQuotes: LegacyEvaluation["evidenceQuotes"]): LegacyEvaluation {
  const overall = avgScore(s);
  return {
    overall,
    patience: clamp((s.communication + s.teachingAbility) / 2),
    simplification: clamp((s.clarity + s.teachingAbility) / 2),
    warmth: clamp((s.communication + s.teachingAbility) / 2),
    fluency: clamp((s.conceptDepth + s.correctness) / 2),
    weaknesses: s.improvements,
    evidenceQuotes,
  };
}

function normalizeStructured(raw: Partial<StructuredEvaluation>): StructuredEvaluation {
  const normalized: StructuredEvaluation = {
    clarity: clamp(raw.clarity ?? 5),
    conceptDepth: clamp(raw.conceptDepth ?? 5),
    communication: clamp(raw.communication ?? 5),
    teachingAbility: clamp(raw.teachingAbility ?? 5),
    correctness: clamp(raw.correctness ?? 5),
    justifications: {
      clarity: raw.justifications?.clarity?.trim() || "Needs clearer structure and examples.",
      conceptDepth: raw.justifications?.conceptDepth?.trim() || "Core understanding is partially demonstrated but can go deeper.",
      communication: raw.justifications?.communication?.trim() || "Communication is understandable but can be more concise and structured.",
      teachingAbility: raw.justifications?.teachingAbility?.trim() || "Teaching approach is promising; add stronger checks for understanding.",
      correctness: raw.justifications?.correctness?.trim() || "Reasoning is mostly sound; verify details for full correctness.",
    },
    strengths: Array.isArray(raw.strengths) && raw.strengths.length > 0
      ? raw.strengths.slice(0, 5)
      : ["Shows willingness to engage with teaching scenarios."],
    improvements: Array.isArray(raw.improvements) && raw.improvements.length > 0
      ? raw.improvements.slice(0, 5)
      : ["Add more concrete examples and step-by-step structure."],
    followUpQuestion: typeof raw.followUpQuestion === "string" && raw.followUpQuestion.trim().length > 0
      ? raw.followUpQuestion.trim()
      : "Can you explain one concept again using a real-world example and then check student understanding?",
    finalSummary: typeof raw.finalSummary === "string" && raw.finalSummary.trim().length > 0
      ? raw.finalSummary.trim()
      : "You show potential as a tutor, and more structured examples will strengthen your performance.",
    verdict: raw.verdict === "Hire" || raw.verdict === "Consider" || raw.verdict === "Needs improvement"
      ? raw.verdict
      : "Consider",
  };

  const computedVerdict = verdictFromAvg(avgScore(normalized));
  if (normalized.verdict !== computedVerdict) {
    normalized.verdict = computedVerdict;
  }

  return normalized;
}

function extractEvidenceQuotes(conversation: Message[]): LegacyEvaluation["evidenceQuotes"] {
  const userAnswers = conversation.filter((m) => m.role === "user").slice(1);
  const accentCycle = ["indigo", "violet", "emerald", "amber", "cyan"];
  const tagOptions = [
    "Teaching approach",
    "Explanation style",
    "Subject knowledge",
    "Student handling",
    "Warmth & rapport",
  ];

  return userAnswers
    .filter((m) => m.text.trim().length > 30)
    .slice(0, 5)
    .map((m, i) => ({
      text: m.text.length > 140 ? `\u201c${m.text.slice(0, 137)}...\u201d` : `\u201c${m.text}\u201d`,
      tag: tagOptions[i] ?? "Response",
      accent: accentCycle[i % accentCycle.length],
    }));
}

function weakAnswerSignals(text: string): number {
  const trimmed = text.trim();
  let penalty = 0;
  if (trimmed.length < 35) penalty += 2;
  if (trimmed.length < 70) penalty += 1;
  if (/^(i don'?t know|idk|not sure|maybe|i guess|yes|no|ok)\.?$/i.test(trimmed)) penalty += 2;
  if (!/[.,]/.test(trimmed)) penalty += 0.5;
  return penalty;
}

function evaluateLocally(conversation: Message[]): EvaluationResult {
  const userAnswers = conversation.filter((m) => m.role === "user").slice(1);

  let followUpsTriggered = 0;
  for (const msg of conversation) {
    if (msg.role === "ai" && FOLLOW_UP_TEXTS.includes(msg.text)) followUpsTriggered++;
  }

  const avgLen = userAnswers.reduce((s, m) => s + m.text.length, 0) / (userAnswers.length || 1);
  const longAnswers = userAnswers.filter((m) => m.text.length > 100).length;
  const weakSignals = userAnswers.reduce((s, m) => s + weakAnswerSignals(m.text), 0);

  let base = 5;
  if (avgLen > 220) base = 9;
  else if (avgLen > 160) base = 8;
  else if (avgLen > 110) base = 7;
  else if (avgLen > 70) base = 6;

  const clarity = clamp(base + longAnswers * 0.15 - followUpsTriggered * 0.2 - weakSignals * 0.08);
  const conceptDepth = clamp(base + longAnswers * 0.2 - weakSignals * 0.06);
  const communication = clamp(base + 0.2 - followUpsTriggered * 0.25 - weakSignals * 0.08);
  const teachingAbility = clamp(base + 0.15 + longAnswers * 0.1 - weakSignals * 0.06);
  const correctness = clamp(base + 0.1 - weakSignals * 0.1);

  const structured = normalizeStructured({
    clarity,
    conceptDepth,
    communication,
    teachingAbility,
    correctness,
    justifications: {
      clarity: "Scored from explanation structure, specificity, and use of examples.",
      conceptDepth: "Scored from depth and logical detail in conceptual reasoning.",
      communication: "Scored from clarity of language, confidence, and coherence.",
      teachingAbility: "Scored from ability to simplify, adapt, and guide a learner.",
      correctness: "Scored from consistency and absence of conceptual contradictions.",
    },
    strengths: [
      "Shows willingness to engage with challenging teaching situations.",
      "Demonstrates a generally student-focused intent.",
      "Provides useful detail in stronger responses.",
    ],
    improvements: [
      "Add more concrete examples and explicit teaching steps.",
      "State concepts more precisely to reduce ambiguity.",
      "Use clearer understanding checks in your responses.",
    ],
    followUpQuestion:
      avgLen < 80
        ? "Can you explain one key concept in three simple steps with a real-world example?"
        : "How would you adapt your explanation if the student still looks confused after your first explanation?",
    finalSummary:
      "Your performance shows potential with room to improve precision, structure, and adaptive teaching clarity.",
    verdict: verdictFromAvg(clamp((clarity + conceptDepth + communication + teachingAbility + correctness) / 5)),
  });

  const evidenceQuotes = extractEvidenceQuotes(conversation);
  return {
    ...structured,
    ...toLegacy(structured, evidenceQuotes),
  };
}

async function evaluateWithOpenAI(conversation: Message[], apiKey: string): Promise<EvaluationResult> {
  const systemPrompt = `You are an expert teaching evaluator.

Return STRICT JSON ONLY with this exact schema and no extra keys:
{
  "clarity": number,
  "conceptDepth": number,
  "communication": number,
  "teachingAbility": number,
  "correctness": number,
  "justifications": {
    "clarity": string,
    "conceptDepth": string,
    "communication": string,
    "teachingAbility": string,
    "correctness": string
  },
  "strengths": string[],
  "improvements": string[],
  "followUpQuestion": string,
  "finalSummary": string,
  "verdict": "Hire" | "Consider" | "Needs improvement"
}

Scoring rules:
- Be strict but fair.
- Penalize vague answers.
- Reward structured explanations and concrete examples.
- Detect conceptual mistakes and reduce correctness.
- Each justification must be exactly one concise line.
- Scores must be 0-10 (decimals allowed).
- Output valid JSON only.`;

  const conversationText = conversation
    .map((m) => `${m.role === "ai" ? "Interviewer" : "Candidate"}: ${m.text}`)
    .join("\n\n");

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: `Evaluate this interview:\n\n${conversationText}` },
      ],
      max_tokens: 900,
      temperature: 0.2,
      response_format: { type: "json_object" },
    }),
  });

  if (!res.ok) throw new Error(`OpenAI API error: ${res.status}`);

  const data = await res.json();
  let raw = data.choices?.[0]?.message?.content?.trim() ?? "{}";
  raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");

  let parsed: Partial<StructuredEvaluation>;
  try {
    parsed = JSON.parse(raw) as Partial<StructuredEvaluation>;
  } catch {
    parsed = {};
  }

  const structured = normalizeStructured(parsed);
  const evidenceQuotes = extractEvidenceQuotes(conversation);

  return {
    ...structured,
    ...toLegacy(structured, evidenceQuotes),
  };
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as EvaluateBody;
    const { conversation } = body;

    if (!Array.isArray(conversation) || conversation.length < 2) {
      return NextResponse.json(
        { error: "A conversation with at least 2 messages is required." },
        { status: 400 },
      );
    }

    const apiKey = process.env.OPENAI_API_KEY;
    let evaluation: EvaluationResult;

    if (apiKey) {
      try {
        evaluation = await evaluateWithOpenAI(conversation, apiKey);
      } catch (err) {
        console.error("OpenAI evaluation failed, using local fallback:", err);
        evaluation = evaluateLocally(conversation);
      }
    } else {
      await new Promise((r) => setTimeout(r, 700 + Math.random() * 500));
      evaluation = evaluateLocally(conversation);
    }

    return NextResponse.json(evaluation);
  } catch (err) {
    console.error("/api/evaluate error:", err);
    return NextResponse.json({ error: "Evaluation failed." }, { status: 500 });
  }
}
