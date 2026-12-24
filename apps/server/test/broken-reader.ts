import type { ReadingStep } from "../src/email/parse.ts";

// A reading process that gives the email, then stops while it looks for the quoted history. The text
// of the email is the environment of the process, so a test sees what it was given.
const step: ReadingStep = {
  email: {
    messageId: "<broken@acme.example>",
    inReplyTo: null,
    references: [],
    from: "alice.martin@acme.example",
    recipients: [],
    subject: null,
    sentAt: new Date(),
    text: JSON.stringify(process.env),
    headers: [],
    attachments: [],
  },
};
process.once("message", () => {
  process.send?.(step, () => {
    throw new Error("The search failed");
  });
});
