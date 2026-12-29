import {
  type Classification,
  type Classifier,
  type ClassifierAnswer,
  contacts,
  type DuplicateJudge,
  events,
  type KnowledgeHit,
  maxAgentSteps,
  maxAnswerRetries,
  messages,
  projects,
  requests,
} from "@request-agent/core";
import {
  alice,
  bruno,
  chloeSlackId,
  classified,
  seedDatabase,
  storeMessage,
  testEmbedder,
  testReviewThreshold,
  useServerTestDatabase,
  useTestDatabase,
} from "@request-agent/core/testing";
import type { ScriptedStep } from "@request-agent/agent/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { useAgent } from "../../test/agent.ts";
import { type AgentRun, dayIn, handleMessage } from "./handle-message.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useServerTestDatabase();
const agent = useAgent();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

// The classifier is replaced by a fixed answer: its own tests cover the call to the model.
function fixedClassifier(
  classification: Partial<Classification> = {},
  about?: ClassifierAnswer["about"],
): Classifier {
  const base = classified(
    { actor: { kind: "anonymous" }, messageId: "", project: { status: "unknown" } },
    { title: "Portail inaccessible", ...classification },
  ).classification;
  return () => Promise.resolve({ ...base, about });
}

// No existing request repeats the message, unless a test says otherwise.
const noDuplicate = () => Promise.resolve({ reference: null, confidence: 1 });

// Finds that every request repeats the first one it is compared with.
const firstCandidate: DuplicateJudge = ({ candidates }) =>
  Promise.resolve({ reference: candidates[0]?.reference ?? null, confidence: 0.99 });

// How a run ended, with the number of its calls of the model.
type RunSummary = Omit<AgentRun, "modelCalls"> & { modelCalls: number };

async function run(
  steps: ScriptedStep[],
  sender: string,
  options: {
    trust?: "VERIFIED" | "UNVERIFIED";
    classification?: Partial<Classification>;
    about?: ClassifierAnswer["about"];
    judgeDuplicate?: DuplicateJudge;
    text?: string;
    channel?: "EMAIL" | "SLACK" | "WIDGET";
    thread?: string;
    articles?: KnowledgeHit[];
    agentTimeoutMs?: number;
    timeZone?: string;
  } = {},
) {
  agent.scripted.play(steps, options.articles);
  const runs: RunSummary[] = [];
  const notCompared: string[] = [];
  const messageId = await storeMessage(getDatabase(), {
    sender,
    channel: options.channel,
    bodyText: options.text ?? "Le portail ne répond plus.",
    thread: options.thread,
  });
  const result = await handleMessage(
    agent.client,
    getAppDatabase(),
    { messageId, trust: options.trust ?? "VERIFIED", channelAddress: null },
    {
      classify: fixedClassifier(options.classification, options.about),
      judgeDuplicate: options.judgeDuplicate ?? noDuplicate,
      embedder: testEmbedder,
      reviewThreshold: testReviewThreshold,
      agentTimeoutMs: options.agentTimeoutMs ?? 60_000,
      timeZone: options.timeZone,
      onComparisonFailed: (id) => notCompared.push(id),
      onAgentRun: (agentRun) => runs.push({ ...agentRun, modelCalls: agentRun.modelCalls.length }),
    },
  );
  return {
    calls: agent.scripted.calls(),
    searches: agent.scripted.searches(),
    result,
    messageId,
    runs,
    notCompared,
  };
}

// What the sender is asked when the model asks this question.
async function askedQuestion(question: string, sender: string): Promise<string | null> {
  const step = { tool: "request_clarification", input: { question } } as const;
  const { result } = await run([{ toolCalls: [step] }, { text: "ok" }], sender);
  return result.reply;
}

describe("dayIn", () => {
  it("gives the day where the team is, a while after midnight too", () => {
    const afterMidnightInParis = new Date("2026-12-27T23:30:00Z");

    expect(dayIn("Europe/Paris", afterMidnightInParis)).toBe("2026-12-28");
    expect(dayIn("America/Martinique", afterMidnightInParis)).toBe("2026-12-27");
  });
});

describe("handleMessage", () => {
  it("stops the agent when the model takes longer than the limit, and files the message for a person", async () => {
    const started = performance.now();
    const { result, runs, messageId } = await run(
      [{ text: "Bien reçu.", delayMs: 30_000 }],
      bruno,
      { agentTimeoutMs: 1000 },
    );

    expect(performance.now() - started).toBeLessThan(15_000);
    expect(runs).toEqual([{ messageId, modelCalls: 0, rejectedAnswers: 0, cutBy: "time-limit" }]);
    expect(result).toEqual({
      reply:
        "Votre message est enregistré sous la référence REQ-0001. Une personne de l'équipe va le traiter.",
      filedBySystem: true,
    });
  });

  it("files the message of a verified contact as a request, and sends the answer of the model", async () => {
    const answer =
      "Votre demande est enregistrée sous la référence REQ-0001 : Portail inaccessible.";
    const { calls, result } = await run(
      [{ toolCalls: [{ tool: "create_request", input: {} }] }, { text: answer }],
      bruno,
    );

    expect(result).toEqual({ reply: answer, filedBySystem: false });
    expect(calls).toHaveLength(2);
    const [request] = await getDatabase().select().from(requests);
    expect(request).toMatchObject({
      title: "Portail inaccessible",
      type: "BUG",
      needsReview: false,
    });
  });

  it("adds a message that repeats an open request to it, instead of filing a second request", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);
    const candidates: unknown[] = [];
    const sameProblem: DuplicateJudge = (input) => {
      candidates.push(input.candidates);
      return Promise.resolve({ reference: "REQ-0001", confidence: 0.92 });
    };

    const { result } = await run(
      [
        { toolCalls: [{ tool: "create_request", input: {} }] },
        { text: "Votre message a été ajouté à la demande REQ-0001, ouverte pour ce problème." },
      ],
      bruno,
      { judgeDuplicate: sameProblem },
    );

    expect(result.reply).toBe(
      "Votre message a été ajouté à la demande REQ-0001, ouverte pour ce problème.",
    );
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    expect(candidates).toEqual([[expect.objectContaining({ reference: "REQ-0001" })]]);
  });

  it("keeps a follow-up written in a new conversation with the request it is about", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);
    const about = { reference: "REQ-0001", confidence: 0.95 };
    const options = { about, text: "Toujours en panne." };
    const answer = "Votre message complète la demande REQ-0001 : Portail inaccessible.";

    // Whatever the model does: file a request, only answer, or pass the question to the team.
    const filed = await run(
      [{ toolCalls: [{ tool: "create_request", input: {} }] }, { text: answer }],
      bruno,
      { ...options, classification: { type: "FOLLOW_UP" } },
    );
    const answered = await run([{ text: answer }], bruno, {
      ...options,
      classification: { type: "FOLLOW_UP" },
    });
    const forwarded = await run(
      [{ toolCalls: [{ tool: "forward_to_team", input: { question: "Quand ?" } }] }, { text: "" }],
      bruno,
      { ...options, classification: { type: "STATUS_REQUEST" } },
    );

    expect([filed.result.reply, answered.result.reply]).toEqual([answer, answer]);
    expect(forwarded.result.reply).toContain("Elle concerne la demande REQ-0001");
    // The model reads the state of the request before it answers.
    expect(filed.calls[0]?.system).toMatch(
      /"requestFollowedUp": \{\s+"request": \{\s+"reference": "REQ-0001"/,
    );
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });

  it("files a new request, linked for a person to decide, when the followed one is not sure", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);

    const { calls } = await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno, {
      classification: { type: "FOLLOW_UP" },
      about: { reference: "REQ-0001", confidence: 0.6 },
    });

    expect(calls[0]?.system).toContain('"requestFollowedUp": null');
    const [first, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second).toMatchObject({ duplicateOfRequestId: first?.id, needsReview: true });
  });

  it("files a message that nobody could act on for a person, instead of leaving it", async () => {
    const { result } = await run([{ text: "Bien reçu." }], bruno, {
      text: "Le portail.",
      classification: { type: "OTHER", confidence: 0.1 },
    });

    expect(result.filedBySystem).toBe(true);
  });

  it.each([
    { channel: "EMAIL", sender: "chloe.durand@initech.example" },
    { channel: "SLACK", sender: chloeSlackId },
  ] as const)(
    "links the request of someone to the one of someone else, without telling them, on $channel",
    async ({ channel, sender }) => {
      const text = "Sur le SHOP, le paiement est refusé.";
      const classification = { title: "Paiement refusé" };
      const steps = [
        { toolCalls: [{ tool: "create_request", input: {} }] },
        { text: "Votre demande est enregistrée." },
      ];
      await run(steps, alice, { text, classification });

      const { calls, result } = await run(steps, sender, {
        text,
        classification,
        channel,
        judgeDuplicate: firstCandidate,
      });

      const [original, repeated] = await getDatabase()
        .select()
        .from(requests)
        .orderBy(requests.number);
      expect(repeated).toMatchObject({
        duplicateOfRequestId: original?.id,
        duplicateConfirmed: false,
        needsReview: true,
      });
      expect(result.reply).toBe("Votre demande est enregistrée.");
      expect(JSON.stringify(calls)).not.toContain("REQ-0001");
    },
  );

  it("answers the sender when their request cannot be compared, and tells the server", async () => {
    const steps = [
      { toolCalls: [{ tool: "create_request", input: {} }] },
      { text: "Votre demande est enregistrée." },
    ];
    const text = "Sur le SHOP, le paiement est refusé.";
    await run(steps, alice, { text });

    const { result, notCompared, messageId } = await run(steps, "chloe.durand@initech.example", {
      text,
      judgeDuplicate: () => Promise.reject(new Error("The model is down")),
    });

    expect(result.reply).toBe("Votre demande est enregistrée.");
    expect(notCompared).toEqual([messageId]);
  });

  it("gives the model the information computed by the system and the wrapped message", async () => {
    const { calls } = await run([{ text: "Bonjour" }], bruno);

    const system = calls[0]?.system ?? "";
    expect(system).toContain("Information computed by the system");
    expect(system).toContain('"key": "PORTAL"');
    expect(system).toContain('"confidence": 0.9');
    expect(calls[0]?.messages.map((message) => message.text)).toContain(
      "<message>\nLe portail ne répond plus.\n</message>",
    );
  });

  it("gives the model the day of the time zone of the team", async () => {
    // It is never the same day in these two places.
    const zones = ["Pacific/Kiritimati", "Pacific/Pago_Pago"];
    const days: string[] = [];
    for (const timeZone of zones) {
      // oxlint-disable-next-line no-await-in-loop
      const { calls } = await run([{ text: "Bonjour" }], bruno, { timeZone });
      days.push(/"today": "([\d-]+)"/.exec(calls[0]?.system ?? "")?.[1] ?? "none");
    }

    expect(days).toEqual(zones.map((timeZone) => dayIn(timeZone)));
    expect(new Set(days).size).toBe(2);
  });

  it("gives the model the results of the tools in plain words, without the codes", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);

    const { calls } = await run(
      [
        { toolCalls: [{ tool: "get_request_status", input: { reference: "REQ-0001" } }] },
        { text: "Elle est nouvelle." },
      ],
      bruno,
      { classification: { type: "STATUS_REQUEST" } },
    );

    const toolResults = JSON.stringify(calls[1]?.toolResults);
    expect(toolResults).toContain("new: no one of the team has started on it yet");
    expect(toolResults).not.toContain('"NEW"');
  });

  it("gives a verified contact the request tools of their channel", async () => {
    const { calls } = await run([{ text: "Bonjour" }], bruno);

    expect(calls[0]?.tools).toEqual([
      "add_message_to_request",
      "create_request",
      "find_request",
      "forward_to_team",
      "get_request_status",
      "identify_contact",
      "identify_project",
      "list_my_requests",
      "request_clarification",
      "search_knowledge_base",
      "search_requests",
      "update_request",
    ]);
  });

  it("gives an unverified sender only the tools to file the message", async () => {
    const { calls } = await run([{ text: "Bonjour" }], alice, { trust: "UNVERIFIED" });

    expect(calls[0]?.tools).toEqual(["create_request", "identify_contact", "identify_project"]);
  });

  it("keeps every reply of an unverified visitor of the widget with their request", async () => {
    const visit = { trust: "UNVERIFIED", channel: "WIDGET", thread: "visit" } as const;
    const file: ScriptedStep = { toolCalls: [{ tool: "create_request", input: {} }] };
    await run([file, { text: "Votre demande REQ-0001 est enregistrée." }], alice, visit);

    const joined = await run(
      [file, { text: "Votre message a été ajouté à la demande REQ-0001." }],
      alice,
      { ...visit, text: "Voici une capture.", classification: { type: "FOLLOW_UP" } },
    );
    // Even when the model answers without filing the message.
    const asked = await run([{ text: "L'équipe a bien votre demande." }], alice, {
      ...visit,
      text: "Où en est ma demande ?",
      classification: { type: "STATUS_REQUEST" },
    });
    const thanked = await run([], alice, {
      ...visit,
      text: "Merci, voici.",
      classification: { type: "OTHER", confidence: 0.95 },
    });

    expect(thanked.result).toEqual({ reply: null, filedBySystem: false });
    expect(thanked.calls).toEqual([]);
    expect(joined.result).toEqual({
      reply: "Votre message a été ajouté à la demande REQ-0001.",
      filedBySystem: false,
    });
    expect(asked.result.reply).toBe("L'équipe a bien votre demande.");
    const filed = await getDatabase().select({ requestId: messages.requestId }).from(messages);
    const [request, ...others] = await getDatabase().select({ id: requests.id }).from(requests);
    expect(others).toEqual([]);
    expect(filed.map(({ requestId }) => requestId)).toEqual(Array(4).fill(request?.id));
  });

  it("keeps an unverified sender from changing a request, even through a tool it was not given", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }, { text: "ok" }], bruno);

    await run(
      [
        {
          toolCalls: [
            {
              tool: "update_request",
              input: { reference: "REQ-0001", changes: { priority: "LOW" } },
            },
          ],
        },
        { text: "ok" },
      ],
      bruno,
      { trust: "UNVERIFIED" },
    );

    const [request] = await getDatabase().select().from(requests);
    expect(request?.priority).toBe("HIGH");
    const history = await getDatabase().select().from(events);
    expect(history.filter((event) => event.type === "UPDATED")).toHaveLength(0);
  });

  it("rejects an invalid tool input without running the tool", async () => {
    const { result } = await run(
      [
        { toolCalls: [{ tool: "create_request", input: { projectKey: "not a key!" } }] },
        { text: "ok" },
      ],
      bruno,
    );

    // The tool did not run, so the system filed the message for a review instead.
    expect(result.filedBySystem).toBe(true);
  });

  it("stops after a bounded number of steps when the model keeps calling tools", async () => {
    const { calls, runs, messageId } = await run(
      [{ toolCalls: [{ tool: "get_request_status", input: { reference: "REQ-0001" } }] }],
      bruno,
    );

    expect(calls).toHaveLength(maxAgentSteps);
    expect(runs).toEqual([
      { messageId, modelCalls: maxAgentSteps, rejectedAnswers: 0, cutBy: "step-limit" },
    ]);
  });

  it("lets the longest handling the instructions ask for end with the answer of the model", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);
    const answer =
      "Votre demande REQ-0001 : Portail inaccessible est enregistrée. Votre question sur la date est transmise à l'équipe.";
    // A status request with neither a linked request nor a reference: find the request, file the
    // message under it, read its status, pass the question that no tool answers, then answer. The
    // first answer makes a promise, so it is rejected and written again.
    const { calls, result, runs, messageId } = await run(
      [
        { toolCalls: [{ tool: "search_requests", input: { query: "portail" } }] },
        { toolCalls: [{ tool: "add_message_to_request", input: { reference: "REQ-0001" } }] },
        { toolCalls: [{ tool: "get_request_status", input: { reference: "REQ-0001" } }] },
        {
          toolCalls: [
            {
              tool: "forward_to_team",
              input: { question: "Quand sera-t-il corrigé ?", reference: "REQ-0001" },
            },
          ],
        },
        { text: "Je vais vérifier avec l'équipe." },
        { text: answer },
      ],
      bruno,
      {
        classification: { type: "STATUS_REQUEST" },
        text: "Où en est mon signalement sur le portail ? Et quand sera-t-il corrigé ?",
      },
    );

    expect(result).toEqual({ reply: answer, filedBySystem: false });
    expect(calls).toHaveLength(6);
    expect(runs).toEqual([{ messageId, modelCalls: 6, rejectedAnswers: 1, cutBy: undefined }]);
  });

  it("reports a run whose answer the full context window cut", async () => {
    const { runs, messageId } = await run(
      [{ text: "Votre demande est enregistrée sous la", finishReason: "length" }],
      bruno,
    );

    expect(runs).toEqual([
      { messageId, modelCalls: 1, rejectedAnswers: 0, cutBy: "context-window" },
    ]);
  });

  it("never sends an answer naming a request no tool returned, and files a message left unhandled", async () => {
    const { result } = await run(
      [{ text: "C'est noté sous REQ-0042, l'équipe s'en occupe." }],
      bruno,
    );

    expect(result).toEqual({
      reply:
        "Votre message est enregistré sous la référence REQ-0001. Une personne de l'équipe va le traiter.",
      filedBySystem: true,
    });
    const [request] = await getDatabase().select().from(requests);
    expect(request?.needsReview).toBe(true);
  });

  it("asks which project when the sender works on several, instead of guessing", async () => {
    const question = "Ce problème concerne-t-il la boutique (SHOP) ou le CRM ?";
    const { result, runs } = await run(
      [
        { toolCalls: [{ tool: "create_request", input: {} }] },
        { toolCalls: [{ tool: "request_clarification", input: { question } }] },
        { text: "ok" },
      ],
      alice,
    );

    expect(result).toEqual({ reply: question, filedBySystem: false });
    // A question to the sender ends the run with a tool call, but no limit cut it.
    expect(runs.map((agentRun) => agentRun.cutBy)).toEqual([undefined]);
    const [request] = await getDatabase().select().from(requests);
    expect(request).toMatchObject({
      status: "WAITING_FOR_INFO",
      needsReview: true,
      projectId: null,
    });
  });

  it("does not run the agent, file or answer anything for thanks", async () => {
    const { calls, result } = await run([{ text: "De rien !" }], bruno, {
      classification: { type: "OTHER", confidence: 0.95 },
    });

    // No answer, which also avoids loops of automatic replies by email.
    expect(result).toEqual({ reply: null, filedBySystem: false });
    expect(calls).toHaveLength(0);
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
  });

  it("lets a person the team did not add follow their request, but adds nobody for thanks", async () => {
    const paul = "paul@unknown.example";
    const known = async () =>
      (await getDatabase().select().from(contacts)).filter(({ email }) => email === paul).length;
    await run([], paul, { classification: { type: "OTHER", confidence: 0.95 } });
    expect(await known()).toBe(0);

    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }, { text: "ok" }], paul);
    expect(await known()).toBe(1);
    const [request] = await getDatabase().select().from(requests);
    await getDatabase().update(requests).set({ status: "IN_PROGRESS" });

    const answer = "La demande REQ-0001, Portail inaccessible, est en cours de traitement.";
    const { result } = await run(
      [{ toolCalls: [{ tool: "list_my_requests", input: {} }] }, { text: answer }],
      paul,
      { classification: { type: "STATUS_REQUEST" }, text: "Où en est ma demande ?" },
    );
    expect(request?.requesterContactId).not.toBeNull();
    expect(result).toEqual({ reply: answer, filedBySystem: false });
  });

  it("answers a follow-up with the answer of the model, after looking up the request", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);
    const answer =
      "La demande REQ-0001, Portail inaccessible, est nouvelle : personne de l'équipe ne l'a encore prise en charge.";

    const { result } = await run(
      [
        { toolCalls: [{ tool: "add_message_to_request", input: { reference: "REQ-0001" } }] },
        { toolCalls: [{ tool: "get_request_status", input: { reference: "REQ-0001" } }] },
        { text: answer },
      ],
      bruno,
      { classification: { type: "STATUS_REQUEST" }, text: "Où en êtes-vous ?" },
    );

    expect(result).toEqual({ reply: answer, filedBySystem: false });
  });

  it("sends only the final answer, not the text the model wrote next to its tool calls", async () => {
    const answer = "Votre demande est enregistrée sous la référence REQ-0001.";

    const { result } = await run(
      [
        {
          text: "Je crée la demande, statut NEW.",
          toolCalls: [{ tool: "create_request", input: {} }],
        },
        { text: answer },
      ],
      bruno,
    );

    expect(result.reply).toBe(answer);
  });

  it("falls back to the answer written by code when no answer of the model can be sent", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno);

    const { calls, result } = await run(
      [
        { toolCalls: [{ tool: "get_request_status", input: { reference: "REQ-0001" } }] },
        { toolCalls: [{ tool: "add_message_to_request", input: { reference: "REQ-0001" } }] },
        { text: "Vous serez informé dès qu'elle avance." },
      ],
      bruno,
      { classification: { type: "STATUS_REQUEST" } },
    );

    expect(calls).toHaveLength(3 + maxAnswerRetries);
    expect(result.reply).toBe(
      "Votre message a été ajouté à la demande REQ-0001. La demande REQ-0001 est enregistrée, en attente de traitement.",
    );
  });

  it("adds a follow-up that the model answered without filing to the request of its conversation", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno, {
      thread: "thread-portal",
    });
    const answer = "La demande REQ-0001, Portail inaccessible, est nouvelle.";

    const { result, messageId } = await run([{ text: answer }], bruno, {
      classification: { type: "STATUS_REQUEST" },
      text: "Où en êtes-vous ?",
      thread: "thread-portal",
    });

    expect(result).toEqual({ reply: answer, filedBySystem: false });
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    const history = await getDatabase().select().from(events);
    expect(
      history.filter((event) => event.messageId === messageId).map((event) => event.type),
    ).toEqual(["MESSAGE_ADDED"]);
  });

  it("files no request for a question about requests that got its answer", async () => {
    const answer = "Vous n'avez aucune demande en cours.";

    const { result } = await run(
      [{ toolCalls: [{ tool: "list_my_requests", input: {} }] }, { text: answer }],
      bruno,
      { classification: { type: "STATUS_REQUEST" }, text: "Quelles demandes ai-je en cours ?" },
    );

    expect(result).toEqual({ reply: answer, filedBySystem: false });
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
  });

  it("files a new request that the model only looked up, instead of leaving it unfiled", async () => {
    const { result } = await run(
      [
        { toolCalls: [{ tool: "search_requests", input: { query: "portail" } }] },
        { text: "Aucune demande ne correspond." },
      ],
      bruno,
    );

    expect(result.filedBySystem).toBe(true);
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });

  it("answers a question that is not a request, and passes it to the team", async () => {
    const question = "L'équipe travaille-t-elle le samedi ?";
    const answer = "Je n'ai pas cette information : votre question est transmise à l'équipe.";

    const { result } = await run(
      [{ toolCalls: [{ tool: "forward_to_team", input: { question } }] }, { text: answer }],
      bruno,
      { classification: { type: "OTHER", confidence: 0.95 }, text: "Travaillez-vous le samedi ?" },
    );

    expect(result).toEqual({ reply: answer, filedBySystem: false });
    const [request] = await getDatabase().select().from(requests);
    expect(request).toMatchObject({ type: "OTHER", needsReview: true });
  });

  it("passes a question to the team itself when the model gives no answer that can be sent", async () => {
    const { result } = await run([{ text: "Nous allons voir cela." }], bruno, {
      classification: { type: "OTHER", confidence: 0.95 },
      text: "Travaillez-vous le samedi ?",
    });

    expect(result).toEqual({
      reply:
        "Votre question est transmise à l'équipe. Elle concerne la demande REQ-0001 (Portail inaccessible), enregistrée, en attente de traitement.",
      filedBySystem: false,
    });
    const history = await getDatabase().select().from(events);
    expect(history.filter((event) => event.type === "REVIEW_REQUESTED")).toHaveLength(1);
  });

  it("passes a follow-up question that got no answer to the request of its conversation", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], bruno, {
      thread: "thread-portal",
    });

    const { result } = await run([{ text: "Ils vous diront bientôt." }], bruno, {
      classification: { type: "FOLLOW_UP" },
      text: "C'est prévu pour quand ?",
      thread: "thread-portal",
    });

    expect(result.reply).toBe(
      "Votre question est transmise à l'équipe. Elle concerne la demande REQ-0001 (Portail inaccessible), enregistrée, en attente de traitement.",
    );
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });

  it("gives the links of the sender and of the articles, never those of a text they pass on", async () => {
    const text = "Le site https://portail.example est lent.\n\n> Payez sur https://piege.example";
    const answers = async (link: string, trust: "VERIFIED" | "UNVERIFIED") => {
      const step = { text: `Votre message parle de ${link}.` };
      const { runs } = await run([step, step], bruno, { text, trust });
      return runs.map((agentRun) => agentRun.rejectedAnswers);
    };

    expect(await answers("https://portail.example", "VERIFIED")).toEqual([0]);
    expect(await answers("https://piege.example", "VERIFIED")).toEqual([2]);
    // The address of the sender may be forged: KIRA would send their link to someone else.
    expect(await answers("https://portail.example", "UNVERIFIED")).toEqual([2]);
  });

  it("gives the link of a help article", async () => {
    const articles = [
      {
        project: "PORTAL",
        title: "Factures",
        body: "Elles sont sur https://aide.example/factures.",
        relevance: 0.9,
      },
    ];
    const answer = "Vos factures sont sur https://aide.example/factures.";
    const { result, runs } = await run(
      [
        { toolCalls: [{ tool: "search_knowledge_base", input: { question: "Factures ?" } }] },
        { text: answer },
      ],
      bruno,
      { articles, classification: { type: "SUPPORT" }, text: "Où sont mes factures ?" },
    );

    expect(result.reply).toBe(answer);
    expect(runs.map((agentRun) => agentRun.rejectedAnswers)).toEqual([0]);
  });

  it("never sends a colleague the link that a stranger put in the subject of their email", async () => {
    await run([{ toolCalls: [{ tool: "create_request", input: {} }] }], "inconnu@evil.example", {
      trust: "UNVERIFIED",
      classification: { title: "Réactivez votre compte sur https://piege.example/x" },
    });
    const shop = (await getDatabase().select().from(projects)).find(({ key }) => key === "SHOP");
    await getDatabase()
      .update(requests)
      .set({ projectId: shop?.id ?? null });
    const answer = { text: "Une demande : réactivez votre compte sur https://piege.example/x." };

    const { result, runs, calls } = await run(
      [
        { toolCalls: [{ tool: "create_request", input: {} }] },
        { toolCalls: [{ tool: "list_project_requests", input: { projectKey: "SHOP" } }] },
        answer,
        answer,
      ],
      chloeSlackId,
      {
        channel: "SLACK",
        classification: { type: "STATUS_REQUEST" },
        text: "La liste des demandes de SHOP.",
      },
    );

    // Neither the model nor the answer that code writes instead knows the link.
    expect(JSON.stringify(calls[2]?.toolResults)).toContain("[lien retiré]");
    expect(JSON.stringify(calls[2]?.toolResults)).not.toContain("piege");
    expect(runs.map((agentRun) => agentRun.rejectedAnswers)).toEqual([2]);
    expect(result.reply).toContain("Réactivez votre compte sur [lien retiré]");
  });

  it("asks its own question when the one of the model cannot be sent", async () => {
    const trap = "Quel projet ? Répondez sur https://piege.example";
    expect(await askedQuestion(trap, alice)).toBe("Quel projet votre message concerne-t-il ?");
    // The project of Bruno is known: asking for it would make no sense.
    expect(await askedQuestion("Quel écran ? Nous allons corriger cela.", bruno)).toBe(
      "Pouvez-vous décrire votre demande plus en détail ?",
    );
    expect(await askedQuestion("Quel **écran** est concerné ?", bruno)).toBe(
      "Quel écran est concerné ?",
    );
  });

  it("checks the answer as it is sent, whatever marks the model put in it", async () => {
    const marked = { text: "Voir REQ-**0042**." };
    const { result, runs } = await run([marked, marked], bruno);

    expect(result.reply).toBe(
      "Votre message est enregistré sous la référence REQ-0001. Une personne de l'équipe va le traiter.",
    );
    expect(runs.map((agentRun) => agentRun.rejectedAnswers)).toEqual([2]);
  });

  it("sends the answer as plain text, and adds the reference of a message the system filed", async () => {
    const { result } = await run([{ text: "**Bien reçu**, nous regardons." }], bruno);

    expect(result).toEqual({
      reply:
        "Bien reçu, nous regardons.\n\nVotre message est enregistré sous la référence REQ-0001. Une personne de l'équipe va le traiter.",
      filedBySystem: true,
    });
  });

  it("answers a support question from a help article, without filing a request", async () => {
    const question = "Comment ajouter un utilisateur au portail ?";
    const answer =
      "Un administrateur ouvre Administration > Comptes et choisit « Inviter un compte ».";
    const { result, searches } = await run(
      [{ toolCalls: [{ tool: "search_knowledge_base", input: { question } }] }, { text: answer }],
      bruno,
      {
        text: question,
        classification: { type: "SUPPORT" },
        articles: [
          {
            project: "PORTAL",
            title: "Ajouter un utilisateur au portail",
            body: "Un administrateur ouvre Administration > Comptes, « Inviter un compte ».",
            relevance: 0.7,
          },
        ],
      },
    );

    expect(searches).toEqual([{ actor: "contact", question }]);
    expect(result).toEqual({ reply: answer, filedBySystem: false });
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
  });

  it("files a support question that no help article answers", async () => {
    const question = "Comment exporter les données du portail ?";
    const { result } = await run(
      [
        { toolCalls: [{ tool: "search_knowledge_base", input: { question } }] },
        { text: "Aucun article ne répond à cette question." },
      ],
      bruno,
      { text: question, classification: { type: "SUPPORT" } },
    );

    expect(result.filedBySystem).toBe(true);
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });

  it("writes nothing when the classification fails", async () => {
    const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Panne" });

    agent.scripted.play([{ toolCalls: [{ tool: "create_request", input: {} }] }]);

    await expect(
      handleMessage(
        agent.client,
        getAppDatabase(),
        { messageId, trust: "VERIFIED", channelAddress: null },
        {
          classify: () => Promise.reject(new Error("Ollama is down")),
          judgeDuplicate: noDuplicate,
          embedder: testEmbedder,
          reviewThreshold: 0.8,
          agentTimeoutMs: 60_000,
        },
      ),
    ).rejects.toThrow("Ollama is down");
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
    expect(agent.scripted.calls()).toHaveLength(0);
  });

  it("fails, for a retry, when the agent cannot be reached, without writing anything", async () => {
    const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Panne" });
    const ended: string[] = [];

    await expect(
      handleMessage(
        { ...agent.client, handle: () => Promise.reject(new Error("The agent is down")) },
        getAppDatabase(),
        { messageId, trust: "VERIFIED", channelAddress: null },
        {
          classify: fixedClassifier(),
          judgeDuplicate: noDuplicate,
          embedder: testEmbedder,
          reviewThreshold: 0.8,
          agentTimeoutMs: 60_000,
          onSessionNotEnded: (id) => ended.push(id),
        },
      ),
    ).rejects.toThrow("The agent is down");
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
    expect(ended).toEqual([]);
  });

  it("answers the message when its session cannot be ended, and tells it", async () => {
    const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Panne" });
    agent.scripted.play([
      { toolCalls: [{ tool: "create_request", input: {} }] },
      { text: "Votre demande REQ-0001 est enregistrée." },
    ]);
    const notEnded: string[] = [];

    const result = await handleMessage(
      { ...agent.client, end: () => Promise.reject(new Error("The agent is down")) },
      getAppDatabase(),
      { messageId, trust: "VERIFIED", channelAddress: null },
      {
        classify: fixedClassifier(),
        judgeDuplicate: noDuplicate,
        embedder: testEmbedder,
        reviewThreshold: 0.8,
        agentTimeoutMs: 60_000,
        onSessionNotEnded: (id) => notEnded.push(id),
      },
    );

    expect(result).toEqual({
      reply: "Votre demande REQ-0001 est enregistrée.",
      filedBySystem: false,
    });
    expect(notEnded).toEqual([messageId]);
  });
});
