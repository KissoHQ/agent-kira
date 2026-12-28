import type { ReadingStep } from "../src/email/parse.ts";

// A reading process that gives the email, then says that it cannot find the quoted history.
const steps: ReadingStep[] = [
  {
    email: {
      messageId: "<refusing@acme.example>",
      inReplyTo: null,
      references: [],
      from: "alice.martin@acme.example",
      recipients: [],
      subject: null,
      sentAt: new Date(),
      text: "Bonjour",
      headers: [],
      attachments: [],
    },
  },
  { refusedBecause: "Too deep" },
];
process.once("message", () => {
  for (const step of steps) {
    process.send?.(step);
  }
});
