// Measures the classifier on the labeled evaluation messages, with the real model. It is slow on a
// CPU, so it is not part of the tests. Usage: pnpm eval:classification [dev|holdout|hard] [--alone]
// With --alone, the model does not get the requests that the sender already made.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { z } from "zod";

import { createClassifier } from "../src/classification/classifier.ts";
import { requestStatus, requestType } from "../src/db/schema.ts";
import { loadClassifierEnv } from "../src/env.ts";

const sampleSchema = z.array(
  z.object({
    type: z.enum(requestType.enumValues),
    text: z.string(),
    context: z.string().optional(),
    requests: z.array(
      z.object({
        reference: z.string(),
        title: z.string(),
        status: z.enum(requestStatus.enumValues),
      }),
    ),
  }),
);

interface Outcome {
  text: string;
  expected: string;
  predicted: string;
  confidence: number;
  seconds: number;
}

// Probability that a right answer gets a higher confidence than a wrong one: 0.5 is chance.
function auroc(outcomes: Outcome[]): number | undefined {
  const right = outcomes.filter((o) => o.predicted === o.expected).map((o) => o.confidence);
  const wrong = outcomes.filter((o) => o.predicted !== o.expected).map((o) => o.confidence);
  if (right.length === 0 || wrong.length === 0) {
    return undefined;
  }
  let wins = 0;
  for (const r of right) {
    for (const w of wrong) {
      wins += r > w ? 1 : r === w ? 0.5 : 0;
    }
  }
  return wins / (right.length * wrong.length);
}

function macroF1(outcomes: Outcome[]): number {
  const scores = requestType.enumValues.map((label) => {
    const tp = outcomes.filter((o) => o.expected === label && o.predicted === label).length;
    const fp = outcomes.filter((o) => o.expected !== label && o.predicted === label).length;
    const fn = outcomes.filter((o) => o.expected === label && o.predicted !== label).length;
    return tp === 0 ? 0 : (2 * tp) / (2 * tp + fp + fn);
  });
  return scores.reduce((sum, score) => sum + score, 0) / scores.length;
}

// Review thresholds to compare: the one of .env is chosen on the dev set, then checked on holdout.
const comparedThresholds = [0.8, 0.9, 0.95, 0.99, 0.999, 0.9999];

// Enough of a message to recognize it in the report.
const shownCharacters = 70;

const percent = (value: number) => `${Math.round(value * 100)} %`;

function reportThreshold(outcomes: Outcome[], threshold: number, note: string): void {
  const automatic = outcomes.filter((o) => o.confidence >= threshold);
  const automaticRight = automatic.filter((o) => o.predicted === o.expected);
  const mistakes = outcomes.filter((o) => o.predicted !== o.expected);
  const reviewedMistakes = mistakes.filter((o) => o.confidence < threshold);
  console.info(
    `  threshold ${threshold}${note}: ${automatic.length} handled without review, ${automaticRight.length} of them right; ` +
      `${reviewedMistakes.length} of ${mistakes.length} mistakes sent to review`,
  );
}

function report(set: string, outcomes: Outcome[], threshold: number): void {
  const right = outcomes.filter((o) => o.predicted === o.expected);
  const seconds = outcomes.map((o) => o.seconds).toSorted((a, b) => a - b);
  const separation = auroc(outcomes);
  console.info(`\n${set}: ${outcomes.length} messages`);
  console.info(
    `  right type: ${percent(right.length / outcomes.length)}, macro-F1 ${macroF1(outcomes).toFixed(2)}`,
  );
  console.info(
    `  confidence separates right from wrong: AUROC ${separation === undefined ? "n/a" : separation.toFixed(2)}`,
  );
  reportThreshold(outcomes, threshold, " (set)");
  for (const compared of comparedThresholds) {
    reportThreshold(outcomes, compared, "");
  }
  console.info(
    `  time per message: median ${seconds[Math.floor(seconds.length / 2)]?.toFixed(0)} s, max ${seconds.at(-1)?.toFixed(0)} s`,
  );
  for (const o of outcomes.filter((outcome) => outcome.predicted !== outcome.expected)) {
    console.info(
      `  mistake: ${o.expected} -> ${o.predicted} (confidence ${o.confidence.toFixed(4)}): ` +
        o.text.replaceAll(/\s+/g, " ").slice(0, shownCharacters),
    );
  }
}

const env = loadClassifierEnv();
const classify = createClassifier({ ...env.chatModel, timeoutMs: 600_000 });
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { alone: { type: "boolean", default: false } },
});
const sets = positionals.length > 0 ? positionals : ["dev", "holdout"];

for (const set of sets) {
  const samples = sampleSchema.parse(
    JSON.parse(
      readFileSync(new URL(`../eval/classification-${set}.json`, import.meta.url), "utf8"),
    ),
  );
  const outcomes: Outcome[] = [];
  for (const sample of samples) {
    const started = performance.now();
    // Messages are classified one at a time, to measure the latency of one call.
    // oxlint-disable-next-line no-await-in-loop
    const result = await classify({
      text: sample.text,
      context: sample.context ?? "",
      requests: values.alone ? [] : sample.requests,
    });
    outcomes.push({
      text: sample.text,
      expected: sample.type,
      predicted: result.type,
      confidence: result.confidence,
      seconds: (performance.now() - started) / 1000,
    });
  }
  report(set, outcomes, env.CLASSIFICATION_REVIEW_THRESHOLD);
}
