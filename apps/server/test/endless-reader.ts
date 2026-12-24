import type { ReadingStep } from "../src/email/parse.ts";

// A reading process that gives the email, then never ends. The text of the email is the number of
// the process, so a test can see whether it still runs.
const step: ReadingStep = {
  email: {
    messageId: "<endless@acme.example>",
    inReplyTo: null,
    references: [],
    from: "alice.martin@acme.example",
    recipients: [],
    subject: null,
    sentAt: new Date(),
    text: String(process.pid),
    headers: [],
    attachments: [],
  },
};
process.once("message", () => {
  process.send?.(step, () => {
    for (;;) {
      // Busy, as with a text made to be slow.
    }
  });
});
