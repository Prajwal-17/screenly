import OpenAI from "openai";
import {
  feedbackSchema,
  LIVE_CONTEXT_CHARACTER_LIMIT,
  type InterviewDetail,
  type InterviewMessage,
} from "@repo/shared";
import type { Config } from "../config";
import { openingPrompt, openingReplySchema } from "./interviewOpening";
import { liveMessages, LiveContextBudgetError } from "./interviewContext";
import {
  EndToolStream,
  endInterviewTool,
  observationTool,
  type ReplyPart,
} from "./interviewerTools";

// Legacy numeric feedback parsing remains for compatibility with historical tests.
export function parseFeedback(raw: string, messages: InterviewMessage[]) {
  const feedback = feedbackSchema.parse(
    JSON.parse(
      raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, ""),
    ),
  );
  const candidateIds = new Set(
    messages
      .filter((m) => m.role === "user" && m.phase !== "opening")
      .map((m) => m.id),
  );
  if (feedback.answers.some((answer) => !candidateIds.has(answer.messageId)))
    throw new Error("Feedback referenced an unknown answer.");
  if (
    new Set(feedback.answers.map((answer) => answer.messageId)).size !==
    feedback.answers.length
  )
    throw new Error("Feedback repeated an answer reference.");
  if (candidateIds.size < 2) feedback.overallScore = null;
  if (!candidateIds.size)
    feedback.dimensions.forEach((dimension) => {
      dimension.score = null;
    });
  return feedback;
}

export class InvalidOpeningReplyError extends Error {
  readonly code = "INVALID_OPENING_RESPONSE";
  constructor(readonly model: string) {
    super("The configured model did not return a valid readiness decision.");
    this.name = "InvalidOpeningReplyError";
  }
}

class SpokenOutputFilter {
  private pending = "";
  private depth = 0;
  private quoted = false;
  private escaped = false;

  push(text: string): string {
    let output = "";
    for (const character of text) {
      if (!this.pending) {
        if (character !== "{") {
          output += character;
          continue;
        }
        this.pending = character;
        this.depth = 1;
        continue;
      }
      this.pending += character;
      if (this.pending.length > 16384)
        throw new Error(
          "The interviewer returned an oversized structured response.",
        );
      if (this.quoted) {
        if (this.escaped) this.escaped = false;
        else if (character === "\\") this.escaped = true;
        else if (character === '"') this.quoted = false;
      } else if (character === '"') this.quoted = true;
      else if (character === "{") this.depth++;
      else if (character === "}" && --this.depth === 0) {
        if (!this.isInternalState()) output += this.pending;
        this.pending = "";
      }
    }
    return output;
  }

  finish(): string {
    if (this.pending && this.looksLikeInternalState())
      throw new Error("The interviewer returned incomplete internal state.");
    const remaining = this.pending;
    this.pending = "";
    return remaining;
  }

  private looksLikeInternalState(): boolean {
    return /"(?:revision|sourceMessageIds|objectiveEvidence)"\s*:/.test(
      this.pending,
    );
  }

  private isInternalState(): boolean {
    try {
      const value: unknown = JSON.parse(this.pending);
      if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
      return (
        ("revision" in value || "sourceMessageIds" in value) &&
        ("objective" in value || "situation" in value || "constraints" in value)
      );
    } catch {
      if (this.looksLikeInternalState())
        throw new Error("The interviewer returned invalid internal state.");
      return false;
    }
  }
}

export class LLMService {
  private client: OpenAI;
  constructor(private env: Config) {
    if (!this.env.LLM_API_KEY || !this.env.LLM_MODEL)
      throw new Error(
        "Configure the LLM API key and model to start an interview.",
      );
    this.client = new OpenAI({
      apiKey: this.env.LLM_API_KEY,
      baseURL: this.env.LLM_BASE_URL,
      timeout: 45000,
      maxRetries: 0,
    });
  }
  async openingReply(interview: InterviewDetail, signal: AbortSignal) {
    const messages = [
      { role: "system" as const, content: openingPrompt },
      {
        role: "user" as const,
        content: JSON.stringify({
          settings: {
            role: interview.role,
            level: interview.level,
            duration: interview.duration,
            promptVersion: interview.preparation?.promptVersion ?? null,
          },
          candidateContext: interview.candidate ?? null,
          transcript: interview.messages,
        }),
      },
    ];
    const characters = JSON.stringify(messages).length;
    if (characters > LIVE_CONTEXT_CHARACTER_LIMIT)
      throw new LiveContextBudgetError(characters);
    const result = await this.client.chat.completions.create(
      {
        model: this.env.LLM_INTERVIEW_MODEL || this.env.LLM_MODEL!,
        ...(this.env.LLM_INTERVIEW_REASONING_EFFORT
          ? { reasoning_effort: this.env.LLM_INTERVIEW_REASONING_EFFORT }
          : {}),
        ...(this.env.LLM_INTERVIEW_MAX_TOKENS
          ? { max_tokens: this.env.LLM_INTERVIEW_MAX_TOKENS }
          : {}),
        response_format: { type: "json_object" },
        messages,
      },
      { signal },
    );
    try {
      return openingReplySchema.parse(
        JSON.parse(result.choices[0]?.message.content ?? ""),
      );
    } catch {
      // A compatible gateway may return HTTP 200 with a provider failure as
      // message content. Never treat that text as readiness or speak it aloud.
      throw new InvalidOpeningReplyError(
        this.env.LLM_INTERVIEW_MODEL || this.env.LLM_MODEL!,
      );
    }
  }
  async *generateReply(
    interview: InterviewDetail,
    signal: AbortSignal,
  ): AsyncGenerator<ReplyPart> {
    const assemblyStarted = performance.now();
    const { messages, characters } = liveMessages(interview);
    console.info(
      JSON.stringify({
        event: "interviewer_context_assembled",
        elapsedMs: Math.round(performance.now() - assemblyStarted),
        inputCharacters: characters,
      }),
    );
    const requestStarted = performance.now();
    // The opening transcript cannot supply technical evidence or authorize an
    // end tool. Start with a spoken question before offering observation and
    // end tools; some providers otherwise emit a tool call with no speech.
    const hasCandidateAnswer = interview.messages.some(
      (message) =>
        message.role === "user" &&
        message.phase === "questions" &&
        message.status === "complete",
    );
    const modelOptions = {
      model: this.env.LLM_INTERVIEW_MODEL || this.env.LLM_MODEL!,
      ...(this.env.LLM_INTERVIEW_REASONING_EFFORT
        ? { reasoning_effort: this.env.LLM_INTERVIEW_REASONING_EFFORT }
        : {}),
      ...(this.env.LLM_INTERVIEW_MAX_TOKENS
        ? { max_tokens: this.env.LLM_INTERVIEW_MAX_TOKENS }
        : {}),
    };
    const stream = await this.client.chat.completions.create(
      {
        ...modelOptions,
        messages,
        ...(interview.preparation && hasCandidateAnswer
          ? {
              tools: [observationTool, endInterviewTool],
              tool_choice: "auto" as const,
            }
          : {}),
        stream: true,
      },
      { signal },
    );
    const tool = new EndToolStream();
    const spokenOutput = new SpokenOutputFilter();
    let finishReason: string | null = null;
    let firstOutputLogged = false;
    let hasSpeech = false;
    const logFirstOutput = () => {
      if (firstOutputLogged) return;
      firstOutputLogged = true;
      console.info(
        JSON.stringify({
          event: "interviewer_first_model_output",
          elapsedMs: Math.round(performance.now() - requestStarted),
          inputCharacters: characters,
          model: this.env.LLM_INTERVIEW_MODEL || this.env.LLM_MODEL,
        }),
      );
    };
    for await (const chunk of stream) {
      if (signal.aborted) return;
      const reason = chunk.choices[0]?.finish_reason;
      if (reason) finishReason = reason;
      const text = chunk.choices[0]?.delta?.content;
      const deltas = chunk.choices[0]?.delta?.tool_calls;
      if (text || deltas?.length) logFirstOutput();
      tool.add(deltas);
      if (text) {
        const spoken = spokenOutput.push(text);
        if (spoken.trim()) hasSpeech = true;
        if (spoken) yield spoken;
      }
    }
    const remaining = spokenOutput.finish();
    if (remaining.trim()) hasSpeech = true;
    if (remaining) yield remaining;
    if (finishReason !== "stop" && finishReason !== "tool_calls")
      throw new Error("The interviewer response did not complete normally.");
    const requests = tool.finish();
    if (!hasSpeech && !requests.end && !requests.observation)
      throw new Error("The interviewer did not provide a spoken response.");
    if (finishReason === "tool_calls" && !requests.end && !requests.observation)
      throw new Error(
        "The provider marked a tool call without a valid tool request.",
      );
    if ((requests.end || requests.observation) && finishReason !== "tool_calls")
      throw new Error(
        "The tool response ended without a tool completion marker.",
      );
    if (!hasSpeech && requests.observation && !requests.end) {
      // Some providers send the observation as a tool-only message. Complete
      // that tool turn and request the spoken response; the observation is
      // still provisional until the session validates and commits the reply.
      const continuationMessages = [
        ...messages,
        {
          role: "assistant" as const,
          content: null,
          tool_calls: requests.calls,
        },
        {
          role: "tool" as const,
          tool_call_id: requests.calls[0]!.id,
          content:
            "Observation received for validation after your spoken reply. Continue the interview aloud. Include any proposed hint or changed constraint exactly as recorded; do not introduce unrecorded help or changed constraints.",
        },
      ];
      const continuationCharacters =
        JSON.stringify(continuationMessages).length;
      if (continuationCharacters > LIVE_CONTEXT_CHARACTER_LIMIT)
        throw new LiveContextBudgetError(continuationCharacters);
      const continuation = await this.client.chat.completions.create(
        { ...modelOptions, messages: continuationMessages, stream: true },
        { signal },
      );
      const continuationOutput = new SpokenOutputFilter();
      let continuationFinish: string | null = null;
      for await (const chunk of continuation) {
        if (signal.aborted) return;
        if (chunk.choices[0]?.delta?.tool_calls?.length)
          throw new Error("Unexpected tool call in the spoken continuation.");
        const text = chunk.choices[0]?.delta?.content;
        if (text) {
          const spoken = continuationOutput.push(text);
          if (spoken.trim()) hasSpeech = true;
          if (spoken) yield spoken;
        }
        const reason = chunk.choices[0]?.finish_reason;
        if (reason) continuationFinish = reason;
      }
      const remaining = continuationOutput.finish();
      if (remaining.trim()) hasSpeech = true;
      if (remaining) yield remaining;
      if (continuationFinish !== "stop" || !hasSpeech)
        throw new Error("The interviewer did not provide a spoken response.");
    }
    if (requests.observation)
      yield {
        type: "record_interview_observation",
        observation: requests.observation,
      };
    if (requests.end) yield { type: "end_interview", request: requests.end };
  }
}
