import { cachedCheck } from "@request-agent/core";

import { isAddressRefused, isEmailRefused, type Mailer } from "./mailer.ts";

// The mail server is asked at most once per period, however many people ask for a link.
const checkPeriodMs = 60_000;

export interface MailWatch {
  send: Mailer["send"];
  // Whether the mail server signs KIRA in. Known without sending anything to anyone, so it can be told
  // to everybody: a failed send cannot, or it would reveal that the person has an account.
  answers: () => Promise<boolean>;
  // Since when no email could leave, for the administrators.
  failingSince: () => string | undefined;
}

// Follows whether the emails leave. Kept in memory: a restart checks the mail server again.
export function watchMail(
  mail: Pick<Mailer, "send"> & Partial<Pick<Mailer, "check">>,
  onError: (error: unknown) => void,
  now: () => number = Date.now,
): MailWatch {
  // The mail server could not be reached or did not sign KIRA in: over as soon as it does.
  let unreachableSince: string | undefined;
  // It signs KIRA in and refuses the emails, such as for the address they come from: only an email that
  // leaves shows that it is over.
  let refusedSince: string | undefined;
  const time = () => new Date(now()).toISOString();
  const answers = cachedCheck(
    async () => {
      try {
        await mail.check?.();
        unreachableSince = undefined;
        return true;
      } catch (error) {
        onError(error);
        unreachableSince ??= time();
        return false;
      }
    },
    checkPeriodMs,
    now,
  );
  return {
    send: async (email) => {
      try {
        await mail.send(email);
        unreachableSince = undefined;
        refusedSince = undefined;
      } catch (error) {
        if (isEmailRefused(error)) {
          refusedSince ??= isAddressRefused(error) ? undefined : time();
        } else {
          unreachableSince ??= time();
        }
        throw error;
      }
    },
    answers,
    failingSince: () => {
      if (unreachableSince !== undefined) {
        // For the next page: a failure of a few seconds does not stay on every page.
        void answers();
      }
      return refusedSince ?? unreachableSince;
    },
  };
}
