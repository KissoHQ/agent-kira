import {
  cutText,
  addMessageToRequest,
  type AgentLimit,
  type AgentTurnRequest,
  type AgentTurnResult,
  assessDuplicate,
  type ClassifiedTurn,
  defaultTimeZone,
  type Classifier,
  classifyTurn,
  type Database,
  describeContact,
  describeProject,
  type DuplicateJudge,
  type Embedder,
  explainForModel,
  fileUnhandledMessage,
  fileVisitorReply,
  findRequest,
  followedReference,
  forwardToTeam,
  isFollowUpType,
  isMessageFiled,
  isNotARequest,
  linkSimilarRequest,
  maxAnswerRetries,
  parseReference,
  prepareTurn,
  recognizeSender,
  type RequestView,
  type ToolOutcome,
  type TurnInput,
  wrapUntrusted,
} from "@request-agent/core";

import { type AnswerContext, answerProblems, toPlainText } from "./answer-check.ts";
import type { AgentClient } from "./client.ts";
import { linkSources, namesIn } from "./links.ts";
import { composeReply, filedForReviewReply, questionOfTheSystem } from "./reply.ts";

// The length of a question passed to the team when the system forwards the message itself.
const forwardedQuestionLength = 500;

export interface HandlingSettings {
  classify: Classifier;
  judgeDuplicate: DuplicateJudge;
  // Compares the meaning of the requests, to find those about the same problem in other words.
  embedder: Embedder;
  reviewThreshold: number;
  // Longest run of the agent on one message, all its calls and its rewrite included. A model that
  // stops answering would otherwise hold the queue of its channel forever. The run then ends like
  // at the step limit: what the tools did stays, and code writes the answer and files the message
  // for a person.
  agentTimeoutMs: number;
  // Where the day is told. Europe/Paris by default.
  timeZone?: string;
  // Told how each run of the agent ended, to report the runs a limit cut.
  onAgentRun?: (run: AgentRun) => void;
  // Told when a new request could not be compared with the others, by meaning or at all: it is filed
  // and its sender answered all the same, but the team may have to find a duplicate itself.
  onComparisonFailed?: (messageId: string, error: unknown) => void;
  // Told when the session of a handled message could not be ended: the agent keeps it until its
  // own timeout, and the message is answered all the same.
  onSessionNotEnded?: (messageId: string, error: unknown) => void;
}

export interface AgentRun {
  messageId: string;
  // Each call of the model, the answer written again after a rejection included.
  modelCalls: AgentTurnResult["modelCalls"];
  // Answers of the model the answer check rejected.
  rejectedAnswers: number;
  // The limit that stopped the model before it wrote its whole answer, if any.
  cutBy: AgentLimit | undefined;
}

export interface HandledMessage {
  // The answer to send to the sender, or null when none is needed, such as for thanks.
  reply: string | null;
  // True when the agent left the message unhandled and the system filed it for a review.
  filedBySystem: boolean;
}

function referencesIn(text: string): string[] {
  return Array.from(text.matchAll(/REQ-\d{1,9}/gi), (match) => match[0].toUpperCase());
}

// A question mark ending a sentence, as in "Où en êtes-vous ?", and not one inside a link.
function asksAQuestion(text: string): boolean {
  return /\?(\s|$)/.test(text);
}

// The day as YYYY-MM-DD, the usual form in Sweden.
export const dayIn = (timeZone: string, now = new Date()) =>
  new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone }).format(now);

// Information computed by code before the model runs, given to it so it does not spend a step on
// each. The codes of the database are given in plain words, like the results of the tools.
async function describeTurn(db: Database, turn: ClassifiedTurn, timeZone: string) {
  const linked = await findRequest(db, turn, {});
  const reference = followedReference(turn);
  const followed = reference === undefined ? undefined : await findRequest(db, turn, { reference });
  const { classification } = turn;
  return {
    today: dayIn(timeZone),
    sender: await describeContact(db, turn),
    project: await describeProject(db, turn),
    classification: {
      type: classification.type,
      priority: classification.priority,
      // Rounded down, so it never looks above the threshold.
      confidence: Math.floor(classification.confidence * 1000) / 1000,
      reviewThreshold: turn.reviewThreshold,
    },
    requestLinkedToConversation: linked.ok ? explainForModel(linked.value) : null,
    // The request that a follow-up continues, when the conversation has none.
    requestFollowedUp: followed?.ok === true ? explainForModel(followed.value) : null,
    // A request of the sender that the message may be about: create_request then adds the message to
    // it, or files a new one linked to it.
    possibleDuplicate: turn.duplicate,
    referencesInMessage: [...new Set(referencesIn(turn.messageText))],
  };
}

// The requests an answer may name: those in the information given to the model, in the message,
// or returned by a tool. Tools only return requests the sender may reach.
function answerContext(
  { information: system, turn }: AgentTurnRequest,
  outcomes: ToolOutcome[],
  names: string[],
): AnswerContext {
  const seen = [
    system,
    turn.messageText,
    JSON.stringify(outcomes.map((outcome) => outcome.result)),
  ];
  const knownReferences = new Set(
    seen
      .flatMap(referencesIn)
      .map(parseReference)
      .filter((requestNumber) => requestNumber !== undefined),
  );
  const forwarded = outcomes.some((o) => o.tool === "forward_to_team" && o.result.ok);
  const inProgress = seen.some((text) => /IN_PROGRESS|in progress: the team/.test(text));
  return {
    knownReferences,
    forwarded,
    inProgress,
    linkSources: linkSources(turn, outcomes, names),
  };
}

// A message that only asks something needs no request of its own once answered. One that asks nothing
// and that the classifier is not sure of may still need a person, whatever the model answered.
const onlyAsks = ({ classification, messageText }: ClassifiedTurn): boolean =>
  classification.type === "STATUS_REQUEST" ||
  (classification.type === "OTHER" && asksAQuestion(messageText));

// A follow-up that the agent answered without filing it is added by code to the request of its
// conversation, or to the one the classifier found, so that request keeps every message about it.
async function keepFollowUp(db: Database, turn: ClassifiedTurn): Promise<ToolOutcome | undefined> {
  const visited = await fileVisitorReply(db, turn);
  if (visited !== undefined) {
    return { tool: "add_message_to_request", result: { ok: true, value: visited } };
  }
  if (!isFollowUpType(turn.classification.type)) {
    return undefined;
  }
  const linked = await findRequest(db, turn, {});
  const reference = linked.ok ? linked.value.request.reference : followedReference(turn);
  if (reference === undefined) {
    return undefined;
  }
  const result = await addMessageToRequest(db, turn, { reference });
  return { tool: "add_message_to_request", result };
}

// A support question answered from a help article needs no request of its own either.
function answeredFromKnowledge(turn: ClassifiedTurn, outcomes: ToolOutcome[]): boolean {
  return (
    turn.classification.type === "SUPPORT" &&
    outcomes.some((o) => o.tool === "search_knowledge_base" && o.result.length > 0)
  );
}

// A question asked to the sender is the answer itself: the agent stops there.
function askedForDetails(outcomes: ToolOutcome[]): boolean {
  return outcomes.some((o) => o.tool === "request_clarification" && o.result.ok);
}

// That question is checked like an answer. Nobody writes it again: code asks its own instead.
function withCheckedQuestion(
  outcome: ToolOutcome,
  { project }: ClassifiedTurn,
  context: AnswerContext,
): ToolOutcome {
  if (outcome.tool !== "request_clarification") {
    return outcome;
  }
  const question = toPlainText(outcome.question);
  return answerProblems(question, context).length === 0
    ? { ...outcome, question }
    : { ...outcome, question: questionOfTheSystem(project.status === "identified") };
}

function wasForwarded(outcomes: ToolOutcome[]): boolean {
  return outcomes.some((o) => o.tool === "forward_to_team" && o.result.ok);
}

// A question that got no answer which can be sent goes to the team, so that a person answers it,
// on the request of the message, of its conversation, or a new one.
async function forwardUnanswered(
  db: Database,
  turn: ClassifiedTurn,
  outcomes: ToolOutcome[],
): Promise<void> {
  if (!asksAQuestion(turn.messageText) || askedForDetails(outcomes) || wasForwarded(outcomes)) {
    return;
  }
  const question = cutText(turn.messageText, forwardedQuestionLength);
  outcomes.push({ tool: "forward_to_team", result: await forwardToTeam(db, turn, { question }) });
}

function finalReply(
  answer: string,
  outcomes: ToolOutcome[],
  filedBySystem: RequestView | undefined,
): string {
  if (answer === "" || askedForDetails(outcomes)) {
    return composeReply(outcomes, filedBySystem);
  }
  return filedBySystem === undefined
    ? answer
    : `${answer}\n\n${filedForReviewReply(filedBySystem.reference)}`;
}

// Tells the team when someone else already reported the same problem. Neither the model that writes
// the answer nor the sender knows it. A failure never handles the message again.
async function compareWithOthers(
  db: Database,
  turn: ClassifiedTurn,
  { judgeDuplicate, embedder, onComparisonFailed }: HandlingSettings,
): Promise<void> {
  const failed = (error: unknown) => onComparisonFailed?.(turn.messageId, error);
  try {
    await linkSimilarRequest(db, turn, {
      judge: judgeDuplicate,
      embedder,
      onEmbedderError: failed,
    });
  } catch (error) {
    failed(error);
  }
}

interface AgentAnswer {
  // The answer of the model that passed the check, or empty when none did.
  answer: string;
  result: AgentTurnResult;
  rejectedAnswers: number;
}

// Runs the agent on the message, then checks its answer. A rejected answer is sent back to the
// model with its problems, in the session of the message, as many times as maxAnswerRetries
// allows. An answer that a limit cut is never sent: it may stop in the middle of a sentence.
async function agentAnswer(
  agent: AgentClient,
  request: AgentTurnRequest,
  names: string[],
  deadline: number,
): Promise<AgentAnswer> {
  let result = await agent.handle(request);
  let rejectedAnswers = 0;
  for (;;) {
    if (result.answer === "" || result.cutBy !== null) {
      return { answer: "", result, rejectedAnswers };
    }
    const context = answerContext(request, result.outcomes, names);
    // The check reads the text as it is sent: marks inside a word would hide it.
    const answer = toPlainText(result.answer);
    const problems = answerProblems(answer, context);
    if (problems.length === 0) {
      return { answer, result, rejectedAnswers };
    }
    rejectedAnswers += 1;
    const remainingMs = deadline - Date.now();
    if (rejectedAnswers > maxAnswerRetries || remainingMs <= 0) {
      const cutBy = remainingMs <= 0 ? "time-limit" : null;
      return { answer: "", result: { ...result, cutBy }, rejectedAnswers };
    }
    // Each rewrite needs the answer before it: the calls cannot run together.
    // oxlint-disable-next-line no-await-in-loop
    result = await agent.rewrite({
      ...request,
      text: `Your answer cannot be sent. ${problems.join(" ")}`,
      timeoutMs: remainingMs,
    });
  }
}

// Runs the agent on one stored message, with tools bound to what its verified sender may do. The
// message is classified first: if the classification fails, nothing has been written. The model
// writes the answer, which code checks before it is sent; when no answer passes the check, the
// answer is written by code from what the tools really did.
export async function handleMessage(
  agent: AgentClient,
  db: Database,
  input: TurnInput,
  settings: HandlingSettings,
): Promise<HandledMessage> {
  const classified = await classifyTurn(db, await prepareTurn(db, input), settings);
  const assessed = await assessDuplicate(db, classified, settings.judgeDuplicate);
  // Thanks or an advertisement needs no action: the agent is not run, which saves its calls. A
  // question gets an answer, even when it is not a request.
  if (isNotARequest(assessed) && !asksAQuestion(assessed.messageText)) {
    // The reply of a visitor stays with their request: it may be thanks with the file that it waited for.
    if (input.trust === "UNVERIFIED") {
      await fileVisitorReply(db, assessed);
    }
    return { reply: null, filedBySystem: false };
  }
  const turn = await recognizeSender(db, assessed, input);
  const information = await describeTurn(db, turn, settings.timeZone ?? defaultTimeZone);
  const names = namesIn(information);
  const request: AgentTurnRequest = {
    turn,
    information: `Information computed by the system for the message to handle. It is reliable:\n${JSON.stringify(information, null, 2)}`,
    text: wrapUntrusted(turn.messageText),
    timeoutMs: settings.agentTimeoutMs,
  };
  let run: AgentAnswer;
  try {
    run = await agentAnswer(agent, request, names, Date.now() + settings.agentTimeoutMs);
  } finally {
    // The agent then deletes what it stored about the message, the database keeps it.
    await agent.end(turn.messageId).catch((error: unknown) => {
      settings.onSessionNotEnded?.(turn.messageId, error);
    });
  }
  const { answer, result, rejectedAnswers } = run;
  const context = answerContext(request, result.outcomes, names);
  const outcomes = result.outcomes.map((outcome) => withCheckedQuestion(outcome, turn, context));
  settings.onAgentRun?.({
    messageId: turn.messageId,
    modelCalls: result.modelCalls,
    rejectedAnswers,
    cutBy: result.cutBy ?? undefined,
  });

  if (!(await isMessageFiled(db, turn.messageId))) {
    const kept = await keepFollowUp(db, turn);
    if (kept !== undefined) {
      outcomes.push(kept);
    }
  }
  if (answer === "") {
    await forwardUnanswered(db, turn, outcomes);
  }
  // A message still filed under no request is filed for a person, so none is lost, unless it only
  // asked a question that got its answer.
  const answeredQuestion =
    answer !== "" && (onlyAsks(turn) || answeredFromKnowledge(turn, outcomes));
  const filedBySystem =
    answeredQuestion || (await isMessageFiled(db, turn.messageId))
      ? undefined
      : await fileUnhandledMessage(db, turn);
  await compareWithOthers(db, turn, settings);
  return {
    reply: finalReply(answer, outcomes, filedBySystem),
    filedBySystem: filedBySystem !== undefined,
  };
}
